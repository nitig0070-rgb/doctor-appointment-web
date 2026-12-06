import {
  buildSafeUpdateExpression,
  decodeCursor,
  encodeCursor,
  queryWithFilterPagination,
  type DynamoDbAdapter,
  type DynamoItem,
  type TransactOperation,
} from "../repositories/dynamoAdapter.js";
import {
  buildNotificationOutboxPutOp,
  type NotificationOutboxEventInput,
} from "../repositories/notificationRepository.js";
import type { AllowedReportMimeType } from "../security/sanitize.js";
import { AppError } from "../types/common.js";

export type ReportStatus =
  | "PENDING_UPLOAD"
  | "CONFIRMING"
  | "CONFIRMED"
  | "EXPIRED"
  | "REJECTED_CONTENT";

export type CleanupTaskType = "EXPIRED_UPLOAD" | "ORPHAN_STAGING_DELETE";

export interface ReportRecord extends DynamoItem {
  entityType: "REPORT";
  reportId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  fileName: string;
  contentType: AllowedReportMimeType;
  declaredSizeBytes: number;
  actualSizeBytes?: number;
  status: ReportStatus;
  stagingKey: string;
  validatedKey?: string;
  validatedETag?: string;
  validatedVersionId?: string;
  checksumSha256?: string;
  expiresAt: number;
  confirmLeaseExpiresAt?: number;
  confirmAttemptCount: number;
  cleanupTaskSk: string;
  rejectionReason?: string;
  stagingDeletedAt?: string;
  confirmedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReportCleanupTaskRecord extends DynamoItem {
  entityType: "REPORT_CLEANUP_TASK";
  taskType: CleanupTaskType;
  taskStatus: "PENDING" | "EXHAUSTED";
  reportId: string;
  appointmentId: string;
  stagingKey: string;
  validatedKey: string;
  attemptCount: number;
  maxAttempts: number;
  nextRunAtEpoch: number;
  lastError?: string;
  exhaustedAt?: string;
  createdAt: string;
  updatedAt: string;
}

const CLEANUP_PENDING_PK = "REPORT_CLEANUP#PENDING";
const CLEANUP_EXHAUSTED_PK = "REPORT_CLEANUP#EXHAUSTED";

function padEpoch(epochSeconds: number): string {
  return String(Math.max(0, Math.floor(epochSeconds))).padStart(12, "0");
}

function buildCleanupTaskSk(expiresAt: number, reportId: string): string {
  return `TASK#${padEpoch(expiresAt)}#${reportId}`;
}

function isConditionalCancelError(err: unknown): boolean {
  if (err instanceof AppError && err.code === "CONFLICT") {
    return true;
  }
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = (err as { name?: string }).name;
  return (
    name === "ConditionalCheckFailedException" ||
    name === "TransactionCanceledException"
  );
}

export type AcquireLeaseResult =
  | { outcome: "ACQUIRED"; record: ReportRecord; attemptCount: number }
  | { outcome: "ALREADY_CONFIRMED"; record: ReportRecord }
  | { outcome: "LEASE_HELD"; record: ReportRecord }
  | { outcome: "EXPIRED_WINDOW"; record: ReportRecord }
  | { outcome: "TERMINAL"; record: ReportRecord };

export class ReportRepository {
  constructor(private readonly db: DynamoDbAdapter) {}

  async createPendingUploadWithCleanupTask(params: {
    reportId: string;
    appointmentId: string;
    patientId: string;
    doctorId: string;
    fileName: string;
    contentType: AllowedReportMimeType;
    declaredSizeBytes: number;
    stagingKey: string;
    validatedKey: string;
    expiresAt: number;
    maxCleanupAttempts: number;
    nowIso: string;
  }): Promise<ReportRecord> {
    const cleanupTaskSk = buildCleanupTaskSk(params.expiresAt, params.reportId);

    const reportItem: ReportRecord = {
      PK: `APPT#${params.appointmentId}`,
      SK: `REPORT#${params.reportId}`,
      entityType: "REPORT",
      reportId: params.reportId,
      appointmentId: params.appointmentId,
      patientId: params.patientId,
      doctorId: params.doctorId,
      fileName: params.fileName,
      contentType: params.contentType,
      declaredSizeBytes: params.declaredSizeBytes,
      status: "PENDING_UPLOAD",
      stagingKey: params.stagingKey,
      validatedKey: params.validatedKey,
      expiresAt: params.expiresAt,
      confirmAttemptCount: 0,
      cleanupTaskSk,
      createdAt: params.nowIso,
      updatedAt: params.nowIso,
    };

    const cleanupTaskItem: ReportCleanupTaskRecord = {
      PK: CLEANUP_PENDING_PK,
      SK: cleanupTaskSk,
      entityType: "REPORT_CLEANUP_TASK",
      taskType: "EXPIRED_UPLOAD",
      taskStatus: "PENDING",
      reportId: params.reportId,
      appointmentId: params.appointmentId,
      stagingKey: params.stagingKey,
      validatedKey: params.validatedKey,
      attemptCount: 0,
      maxAttempts: params.maxCleanupAttempts,
      nextRunAtEpoch: params.expiresAt,
      createdAt: params.nowIso,
      updatedAt: params.nowIso,
    };

    await this.db.transactWrite([
      {
        put: {
          item: reportItem,
          conditionExpression: "attribute_not_exists(PK)",
        },
      },
      {
        put: {
          item: cleanupTaskItem,
          conditionExpression: "attribute_not_exists(PK)",
        },
      },
    ]);

    return reportItem;
  }

  async getById(appointmentId: string, reportId: string): Promise<ReportRecord | null> {
    return this.db.get<ReportRecord>({
      PK: `APPT#${appointmentId}`,
      SK: `REPORT#${reportId}`,
    });
  }

  async listByAppointment(params: {
    appointmentId: string;
    status?: ReportStatus;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: ReportRecord[]; nextCursor?: string }> {
    const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const result = await queryWithFilterPagination<ReportRecord>(this.db, {
      keyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      filterExpression: params.status ? "#status = :status" : undefined,
      expressionAttributeNames: params.status ? { "#status": "status" } : undefined,
      expressionAttributeValues: {
        ":pk": `APPT#${params.appointmentId}`,
        ":prefix": "REPORT#",
        ...(params.status ? { ":status": params.status } : {}),
      },
      scanIndexForward: false,
      limit,
      cursor: params.cursor,
    });

    return {
      items: result.items,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  async acquireConfirmationLease(params: {
    appointmentId: string;
    reportId: string;
    nowEpoch: number;
    leaseSeconds: number;
    nowIso: string;
  }): Promise<AcquireLeaseResult | null> {
    const existing = await this.getById(params.appointmentId, params.reportId);
    if (!existing) {
      return null;
    }

    if (existing.status === "CONFIRMED") {
      return { outcome: "ALREADY_CONFIRMED", record: existing };
    }

    if (existing.status === "EXPIRED" || existing.status === "REJECTED_CONTENT") {
      return { outcome: "TERMINAL", record: existing };
    }

    const leaseExpiresAt = params.nowEpoch + params.leaseSeconds;
    const expectedAttempt = Number(existing.confirmAttemptCount ?? 0);

    if (existing.status === "PENDING_UPLOAD") {
      if (existing.expiresAt < params.nowEpoch) {
        return { outcome: "EXPIRED_WINDOW", record: existing };
      }

      try {
        const expr = buildSafeUpdateExpression(
          {
            status: "CONFIRMING",
            confirmLeaseExpiresAt: leaseExpiresAt,
            updatedAt: params.nowIso,
          },
          { confirmAttemptCount: 1 }
        );
        const updated = await this.db.update<ReportRecord>({
          key: {
            PK: existing.PK,
            SK: existing.SK,
          },
          updateExpression: expr.updateExpression,
          conditionExpression:
            "#condStatus = :condPending AND #condExp >= :condNow AND #condAttempt = :condAttempt",
          expressionAttributeNames: {
            ...expr.expressionAttributeNames,
            "#condStatus": "status",
            "#condExp": "expiresAt",
            "#condAttempt": "confirmAttemptCount",
          },
          expressionAttributeValues: {
            ...expr.expressionAttributeValues,
            ":condPending": "PENDING_UPLOAD",
            ":condNow": params.nowEpoch,
            ":condAttempt": expectedAttempt,
          },
        });
        const record = updated ?? {
          ...existing,
          status: "CONFIRMING",
          confirmLeaseExpiresAt: leaseExpiresAt,
          confirmAttemptCount: expectedAttempt + 1,
          updatedAt: params.nowIso,
        };
        return {
          outcome: "ACQUIRED",
          record,
          attemptCount: record.confirmAttemptCount,
        };
      } catch (err) {
        if (isConditionalCancelError(err)) {
          throw new AppError(
            409,
            "CONFLICT",
            "Report confirmation state changed concurrently; retry confirmation"
          );
        }
        throw err;
      }
    }

    // status === "CONFIRMING"
    const currentLease = Number(existing.confirmLeaseExpiresAt ?? 0);
    if (currentLease > params.nowEpoch) {
      return { outcome: "LEASE_HELD", record: existing };
    }

    try {
      const expr = buildSafeUpdateExpression(
        {
          confirmLeaseExpiresAt: leaseExpiresAt,
          updatedAt: params.nowIso,
        },
        { confirmAttemptCount: 1 }
      );
      const updated = await this.db.update<ReportRecord>({
        key: {
          PK: existing.PK,
          SK: existing.SK,
        },
        updateExpression: expr.updateExpression,
        conditionExpression:
          "#condStatus = :condConfirming AND #condLease <= :condNow AND #condAttempt = :condAttempt",
        expressionAttributeNames: {
          ...expr.expressionAttributeNames,
          "#condStatus": "status",
          "#condLease": "confirmLeaseExpiresAt",
          "#condAttempt": "confirmAttemptCount",
        },
        expressionAttributeValues: {
          ...expr.expressionAttributeValues,
          ":condConfirming": "CONFIRMING",
          ":condNow": params.nowEpoch,
          ":condAttempt": expectedAttempt,
        },
      });
      const record = updated ?? {
        ...existing,
        confirmLeaseExpiresAt: leaseExpiresAt,
        confirmAttemptCount: expectedAttempt + 1,
        updatedAt: params.nowIso,
      };
      return {
        outcome: "ACQUIRED",
        record,
        attemptCount: record.confirmAttemptCount,
      };
    } catch (err) {
      if (isConditionalCancelError(err)) {
        throw new AppError(
          409,
          "CONFLICT",
          "Report confirmation lease was acquired by another request"
        );
      }
      throw err;
    }
  }

  async releaseConfirmationLeaseToPending(params: {
    appointmentId: string;
    reportId: string;
    expectedAttemptCount: number;
    nowIso: string;
  }): Promise<void> {
    const expr = buildSafeUpdateExpression(
      {
        status: "PENDING_UPLOAD",
        updatedAt: params.nowIso,
      },
      undefined,
      ["confirmLeaseExpiresAt"]
    );

    try {
      await this.db.update({
        key: {
          PK: `APPT#${params.appointmentId}`,
          SK: `REPORT#${params.reportId}`,
        },
        updateExpression: expr.updateExpression,
        conditionExpression: "#condStatus = :condConfirming AND #condAttempt = :condAttempt",
        expressionAttributeNames: {
          ...expr.expressionAttributeNames,
          "#condStatus": "status",
          "#condAttempt": "confirmAttemptCount",
        },
        expressionAttributeValues: {
          ...expr.expressionAttributeValues,
          ":condConfirming": "CONFIRMING",
          ":condAttempt": params.expectedAttemptCount,
        },
      });
    } catch (err) {
      if (!isConditionalCancelError(err)) {
        throw err;
      }
    }
  }

  async markRejectedContent(params: {
    appointmentId: string;
    reportId: string;
    expectedAttemptCount: number;
    reason: string;
    actualSizeBytes: number;
    nowIso: string;
  }): Promise<void> {
    const expr = buildSafeUpdateExpression(
      {
        status: "REJECTED_CONTENT",
        rejectionReason: params.reason,
        actualSizeBytes: params.actualSizeBytes,
        updatedAt: params.nowIso,
      },
      undefined,
      ["confirmLeaseExpiresAt"]
    );

    await this.db.update({
      key: {
        PK: `APPT#${params.appointmentId}`,
        SK: `REPORT#${params.reportId}`,
      },
      updateExpression: expr.updateExpression,
      conditionExpression: "#condStatus = :condConfirming AND #condAttempt = :condAttempt",
      expressionAttributeNames: {
        ...expr.expressionAttributeNames,
        "#condStatus": "status",
        "#condAttempt": "confirmAttemptCount",
      },
      expressionAttributeValues: {
        ...expr.expressionAttributeValues,
        ":condConfirming": "CONFIRMING",
        ":condAttempt": params.expectedAttemptCount,
      },
    });
  }

  async finalizeConfirmedWithOrphanGuard(params: {
    report: ReportRecord;
    expectedAttemptCount: number;
    validatedKey: string;
    validatedETag?: string;
    validatedVersionId?: string;
    checksumSha256?: string;
    actualSizeBytes: number;
    nowEpoch: number;
    nowIso: string;
    outboxEvent?: NotificationOutboxEventInput;
  }): Promise<{ report: ReportRecord; orphanTaskAttempt: number }> {
    const reportUpdateExpr = buildSafeUpdateExpression(
      {
        status: "CONFIRMED",
        validatedKey: params.validatedKey,
        actualSizeBytes: params.actualSizeBytes,
        confirmedAt: params.nowIso,
        updatedAt: params.nowIso,
        ...(params.validatedETag ? { validatedETag: params.validatedETag } : {}),
        ...(params.validatedVersionId
          ? { validatedVersionId: params.validatedVersionId }
          : {}),
        ...(params.checksumSha256 ? { checksumSha256: params.checksumSha256 } : {}),
      },
      undefined,
      ["confirmLeaseExpiresAt"]
    );

    const existingTask = await this.getCleanupTask(params.report.cleanupTaskSk);
    const reportOp = {
      update: {
        key: {
          PK: params.report.PK,
          SK: params.report.SK,
        },
        updateExpression: reportUpdateExpr.updateExpression,
        conditionExpression:
          "#condStatus = :condConfirming AND #condAttempt = :condAttempt",
        expressionAttributeNames: {
          ...reportUpdateExpr.expressionAttributeNames,
          "#condStatus": "status",
          "#condAttempt": "confirmAttemptCount",
        },
        expressionAttributeValues: {
          ...reportUpdateExpr.expressionAttributeValues,
          ":condConfirming": "CONFIRMING",
          ":condAttempt": params.expectedAttemptCount,
        },
      },
    };

    if (existingTask && existingTask.taskStatus === "PENDING") {
      const taskUpdateExpr = buildSafeUpdateExpression({
        taskType: "ORPHAN_STAGING_DELETE",
        nextRunAtEpoch: params.nowEpoch + 60,
        attemptCount: 0,
        updatedAt: params.nowIso,
      });

      const ops: TransactOperation[] = [
        reportOp,
        {
          update: {
            key: {
              PK: CLEANUP_PENDING_PK,
              SK: params.report.cleanupTaskSk,
            },
            updateExpression: taskUpdateExpr.updateExpression,
            conditionExpression:
              "#condTaskStatus = :condPending AND #condTaskAttempt = :condTaskAttempt",
            expressionAttributeNames: {
              ...taskUpdateExpr.expressionAttributeNames,
              "#condTaskStatus": "taskStatus",
              "#condTaskAttempt": "attemptCount",
            },
            expressionAttributeValues: {
              ...taskUpdateExpr.expressionAttributeValues,
              ":condPending": "PENDING",
              ":condTaskAttempt": existingTask.attemptCount,
            },
          },
        },
      ];
      if (params.outboxEvent) {
        ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
      }
      await this.db.transactWrite(ops);
    } else {
      const orphanItem: ReportCleanupTaskRecord = {
        PK: CLEANUP_PENDING_PK,
        SK: params.report.cleanupTaskSk,
        entityType: "REPORT_CLEANUP_TASK",
        taskType: "ORPHAN_STAGING_DELETE",
        taskStatus: "PENDING",
        reportId: params.report.reportId,
        appointmentId: params.report.appointmentId,
        stagingKey: params.report.stagingKey,
        validatedKey: params.validatedKey,
        attemptCount: 0,
        maxAttempts: 5,
        nextRunAtEpoch: params.nowEpoch + 60,
        createdAt: params.nowIso,
        updatedAt: params.nowIso,
      };

      const ops: TransactOperation[] = [
        reportOp,
        {
          put: {
            item: orphanItem,
            conditionExpression: "attribute_not_exists(PK)",
          },
        },
      ];
      if (params.outboxEvent) {
        ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
      }
      await this.db.transactWrite(ops);
    }

    const confirmedRecord: ReportRecord = {
      ...params.report,
      status: "CONFIRMED",
      validatedKey: params.validatedKey,
      validatedETag: params.validatedETag,
      validatedVersionId: params.validatedVersionId,
      checksumSha256: params.checksumSha256,
      actualSizeBytes: params.actualSizeBytes,
      confirmedAt: params.nowIso,
      updatedAt: params.nowIso,
      confirmAttemptCount: params.expectedAttemptCount,
    };
    delete confirmedRecord.confirmLeaseExpiresAt;

    return {
      report: confirmedRecord,
      orphanTaskAttempt: 0,
    };
  }

  async deleteCleanupTaskConditionally(task: ReportCleanupTaskRecord): Promise<void> {
    await this.db.transactWrite([
      {
        delete: {
          key: {
            PK: CLEANUP_PENDING_PK,
            SK: task.SK,
          },
          conditionExpression:
            "#condTaskStatus = :condPending AND #condType = :condType AND #condAttempt = :condAttempt",
          expressionAttributeNames: {
            "#condTaskStatus": "taskStatus",
            "#condType": "taskType",
            "#condAttempt": "attemptCount",
          },
          expressionAttributeValues: {
            ":condPending": "PENDING",
            ":condType": task.taskType,
            ":condAttempt": task.attemptCount,
          },
        },
      },
    ]);
  }

  async completeOrphanStagingCleanup(params: {
    appointmentId: string;
    reportId: string;
    cleanupTaskSk: string;
    expectedTaskAttempt: number;
    nowIso: string;
  }): Promise<void> {
    const reportExpr = buildSafeUpdateExpression({
      stagingDeletedAt: params.nowIso,
      updatedAt: params.nowIso,
    });

    await this.db.transactWrite([
      {
        update: {
          key: {
            PK: `APPT#${params.appointmentId}`,
            SK: `REPORT#${params.reportId}`,
          },
          updateExpression: reportExpr.updateExpression,
          conditionExpression: "#condStatus = :condConfirmed",
          expressionAttributeNames: {
            ...reportExpr.expressionAttributeNames,
            "#condStatus": "status",
          },
          expressionAttributeValues: {
            ...reportExpr.expressionAttributeValues,
            ":condConfirmed": "CONFIRMED",
          },
        },
      },
      {
        delete: {
          key: {
            PK: CLEANUP_PENDING_PK,
            SK: params.cleanupTaskSk,
          },
          conditionExpression:
            "#condTaskStatus = :condPending AND #condType = :condOrphan AND #condAttempt = :condAttempt",
          expressionAttributeNames: {
            "#condTaskStatus": "taskStatus",
            "#condType": "taskType",
            "#condAttempt": "attemptCount",
          },
          expressionAttributeValues: {
            ":condPending": "PENDING",
            ":condOrphan": "ORPHAN_STAGING_DELETE",
            ":condAttempt": params.expectedTaskAttempt,
          },
        },
      },
    ]);
  }

  async markOrphanTaskRetryReady(params: {
    cleanupTaskSk: string;
    expectedTaskAttempt: number;
    nextRunAtEpoch: number;
    lastError: string;
    nowIso: string;
  }): Promise<void> {
    const expr = buildSafeUpdateExpression({
      taskType: "ORPHAN_STAGING_DELETE",
      nextRunAtEpoch: params.nextRunAtEpoch,
      lastError: params.lastError,
      updatedAt: params.nowIso,
    });

    try {
      await this.db.update({
        key: {
          PK: CLEANUP_PENDING_PK,
          SK: params.cleanupTaskSk,
        },
        updateExpression: expr.updateExpression,
        conditionExpression:
          "#condTaskStatus = :condPending AND #condAttempt = :condAttempt",
        expressionAttributeNames: {
          ...expr.expressionAttributeNames,
          "#condTaskStatus": "taskStatus",
          "#condAttempt": "attemptCount",
        },
        expressionAttributeValues: {
          ...expr.expressionAttributeValues,
          ":condPending": "PENDING",
          ":condAttempt": params.expectedTaskAttempt,
        },
      });
    } catch (err) {
      if (!isConditionalCancelError(err)) {
        throw err;
      }
    }
  }

  async promoteTaskToOrphanStagingDelete(params: {
    task: ReportCleanupTaskRecord;
    nextRunAtEpoch: number;
    nowIso: string;
  }): Promise<void> {
    const expr = buildSafeUpdateExpression({
      taskType: "ORPHAN_STAGING_DELETE",
      nextRunAtEpoch: params.nextRunAtEpoch,
      attemptCount: 0,
      updatedAt: params.nowIso,
    });

    await this.db.update({
      key: {
        PK: CLEANUP_PENDING_PK,
        SK: params.task.SK,
      },
      updateExpression: expr.updateExpression,
      conditionExpression:
        "#condTaskStatus = :condPending AND #condType = :condExpectedType AND #condAttempt = :condAttempt",
      expressionAttributeNames: {
        ...expr.expressionAttributeNames,
        "#condTaskStatus": "taskStatus",
        "#condType": "taskType",
        "#condAttempt": "attemptCount",
      },
      expressionAttributeValues: {
        ...expr.expressionAttributeValues,
        ":condPending": "PENDING",
        ":condExpectedType": params.task.taskType,
        ":condAttempt": params.task.attemptCount,
      },
    });
  }

  async completeExpiredOrRejectedCleanup(params: {
    report: ReportRecord;
    task: ReportCleanupTaskRecord;
    targetStatus?: "EXPIRED";
    nowEpoch: number;
    nowIso: string;
  }): Promise<void> {
    const ops = [];

    if (params.targetStatus === "EXPIRED" && params.report.status === "PENDING_UPLOAD") {
      const reportExpr = buildSafeUpdateExpression({
        status: "EXPIRED",
        stagingDeletedAt: params.nowIso,
        updatedAt: params.nowIso,
      });
      ops.push({
        update: {
          key: { PK: params.report.PK, SK: params.report.SK },
          updateExpression: reportExpr.updateExpression,
          conditionExpression: "#condStatus = :condPending AND #condExp <= :condNow",
          expressionAttributeNames: {
            ...reportExpr.expressionAttributeNames,
            "#condStatus": "status",
            "#condExp": "expiresAt",
          },
          expressionAttributeValues: {
            ...reportExpr.expressionAttributeValues,
            ":condPending": "PENDING_UPLOAD",
            ":condNow": params.nowEpoch,
          },
        },
      });
    } else if (
      params.targetStatus === "EXPIRED" &&
      params.report.status === "CONFIRMING"
    ) {
      const reportExpr = buildSafeUpdateExpression(
        {
          status: "EXPIRED",
          stagingDeletedAt: params.nowIso,
          updatedAt: params.nowIso,
        },
        undefined,
        ["confirmLeaseExpiresAt"]
      );
      ops.push({
        update: {
          key: { PK: params.report.PK, SK: params.report.SK },
          updateExpression: reportExpr.updateExpression,
          conditionExpression:
            "#condStatus = :condConfirming AND #condLease <= :condNow AND #condAttempt = :condAttempt",
          expressionAttributeNames: {
            ...reportExpr.expressionAttributeNames,
            "#condStatus": "status",
            "#condLease": "confirmLeaseExpiresAt",
            "#condAttempt": "confirmAttemptCount",
          },
          expressionAttributeValues: {
            ...reportExpr.expressionAttributeValues,
            ":condConfirming": "CONFIRMING",
            ":condNow": params.nowEpoch,
            ":condAttempt": params.report.confirmAttemptCount,
          },
        },
      });
    } else {
      const reportExpr = buildSafeUpdateExpression({
        stagingDeletedAt: params.nowIso,
        updatedAt: params.nowIso,
      });
      ops.push({
        update: {
          key: { PK: params.report.PK, SK: params.report.SK },
          updateExpression: reportExpr.updateExpression,
          conditionExpression: "#condStatus = :condExpected",
          expressionAttributeNames: {
            ...reportExpr.expressionAttributeNames,
            "#condStatus": "status",
          },
          expressionAttributeValues: {
            ...reportExpr.expressionAttributeValues,
            ":condExpected": params.report.status,
          },
        },
      });
    }

    ops.push({
      delete: {
        key: {
          PK: CLEANUP_PENDING_PK,
          SK: params.task.SK,
        },
        conditionExpression:
          "#condTaskStatus = :condPending AND #condType = :condType AND #condAttempt = :condAttempt",
        expressionAttributeNames: {
          "#condTaskStatus": "taskStatus",
          "#condType": "taskType",
          "#condAttempt": "attemptCount",
        },
        expressionAttributeValues: {
          ":condPending": "PENDING",
          ":condType": params.task.taskType,
          ":condAttempt": params.task.attemptCount,
        },
      },
    });

    await this.db.transactWrite(ops);
  }

  async rescheduleCleanupRetry(params: {
    task: ReportCleanupTaskRecord;
    nextRunAtEpoch: number;
    lastError: string;
    nowIso: string;
  }): Promise<void> {
    const expr = buildSafeUpdateExpression(
      {
        nextRunAtEpoch: params.nextRunAtEpoch,
        lastError: params.lastError,
        updatedAt: params.nowIso,
      },
      { attemptCount: 1 }
    );

    await this.db.update({
      key: {
        PK: CLEANUP_PENDING_PK,
        SK: params.task.SK,
      },
      updateExpression: expr.updateExpression,
      conditionExpression:
        "#condTaskStatus = :condPending AND #condType = :condType AND #condAttempt = :condAttempt",
      expressionAttributeNames: {
        ...expr.expressionAttributeNames,
        "#condTaskStatus": "taskStatus",
        "#condType": "taskType",
        "#condAttempt": "attemptCount",
      },
      expressionAttributeValues: {
        ...expr.expressionAttributeValues,
        ":condPending": "PENDING",
        ":condType": params.task.taskType,
        ":condAttempt": params.task.attemptCount,
      },
    });
  }

  async moveCleanupTaskToExhausted(params: {
    task: ReportCleanupTaskRecord;
    lastError: string;
    nowIso: string;
  }): Promise<void> {
    const exhaustedItem: ReportCleanupTaskRecord = {
      ...params.task,
      PK: CLEANUP_EXHAUSTED_PK,
      SK: params.task.SK,
      taskStatus: "EXHAUSTED",
      attemptCount: params.task.attemptCount + 1,
      lastError: params.lastError,
      exhaustedAt: params.nowIso,
      updatedAt: params.nowIso,
    };

    await this.db.transactWrite([
      {
        put: {
          item: exhaustedItem,
        },
      },
      {
        delete: {
          key: {
            PK: CLEANUP_PENDING_PK,
            SK: params.task.SK,
          },
          conditionExpression:
            "#condTaskStatus = :condPending AND #condType = :condType AND #condAttempt = :condAttempt",
          expressionAttributeNames: {
            "#condTaskStatus": "taskStatus",
            "#condType": "taskType",
            "#condAttempt": "attemptCount",
          },
          expressionAttributeValues: {
            ":condPending": "PENDING",
            ":condType": params.task.taskType,
            ":condAttempt": params.task.attemptCount,
          },
        },
      },
    ]);
  }

  async getCleanupTask(sk: string): Promise<ReportCleanupTaskRecord | null> {
    return this.db.get<ReportCleanupTaskRecord>({
      PK: CLEANUP_PENDING_PK,
      SK: sk,
    });
  }

  async listDuePendingCleanupTasks(params: {
    nowEpoch: number;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: ReportCleanupTaskRecord[]; nextCursor?: string }> {
    const limit = Math.max(1, Math.min(params.limit ?? 25, 100));
    const result = await queryWithFilterPagination<ReportCleanupTaskRecord>(this.db, {
      keyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      filterExpression: "#taskStatus = :pending AND #nextRun <= :now",
      expressionAttributeNames: {
        "#taskStatus": "taskStatus",
        "#nextRun": "nextRunAtEpoch",
      },
      expressionAttributeValues: {
        ":pk": CLEANUP_PENDING_PK,
        ":prefix": "TASK#",
        ":pending": "PENDING",
        ":now": params.nowEpoch,
      },
      scanIndexForward: true,
      limit,
      cursor: params.cursor,
    });

    return {
      items: result.items,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  async listExhaustedTasks(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ items: ReportCleanupTaskRecord[]; nextCursor?: string }> {
    const limit = Math.max(1, Math.min(params?.limit ?? 25, 100));
    const exclusiveStartKey = decodeCursor(params?.cursor);
    const result = await this.db.query<ReportCleanupTaskRecord>({
      keyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      expressionAttributeValues: {
        ":pk": CLEANUP_EXHAUSTED_PK,
        ":prefix": "TASK#",
      },
      scanIndexForward: false,
      limit,
      exclusiveStartKey,
    });
    const nextCursor = encodeCursor(result.lastEvaluatedKey);

    return {
      items: result.items,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }
}
