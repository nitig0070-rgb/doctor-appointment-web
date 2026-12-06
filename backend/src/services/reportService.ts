import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { RateLimiter } from "../middleware/rateLimit.js";
import { requireRole } from "../middleware/auth.js";
import type { S3ObjectMetadata, StorageProvider } from "../providers/s3StorageProvider.js";
import { S3PreconditionError } from "../providers/s3StorageProvider.js";
import type { AppointmentRecord, AppointmentRepository } from "../repositories/appointmentRepository.js";
import type { AuditRepository } from "../repositories/auditRepository.js";
import type { NotificationOutboxEventInput } from "../repositories/notificationRepository.js";
import type {
  ReportCleanupTaskRecord,
  ReportRecord,
  ReportRepository,
  ReportStatus,
} from "../repositories/reportRepository.js";
import {
  MAX_REPORT_FILE_BYTES,
  type AllowedReportMimeType,
  validateReportUploadMetadata,
  verifyReportContentMatchesDeclared,
} from "../security/sanitize.js";
import type { DoctorService } from "../services/doctorService.js";
import { AppError, type AuthenticatedUser } from "../types/common.js";

const MIME_TO_EXTENSION: Record<AllowedReportMimeType, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
};

const PRESIGN_UPLOAD_TTL_SECONDS = 300;
const PRESIGN_DOWNLOAD_TTL_SECONDS = 120;
const CONFIRM_LEASE_SECONDS = 30;
const MAX_CLEANUP_ATTEMPTS = 5;

const requestUploadSchema = z.object({
  fileName: z.string().min(1).max(200),
  contentType: z.string().min(1).max(100),
  sizeBytes: z.number().int().positive().max(MAX_REPORT_FILE_BYTES),
});

const listReportsQuerySchema = z.object({
  status: z
    .enum(["PENDING_UPLOAD", "CONFIRMING", "CONFIRMED", "EXPIRED", "REJECTED_CONTENT"])
    .optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).optional(),
});

export interface SanitizedReportView {
  reportId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  fileName: string;
  contentType: AllowedReportMimeType;
  declaredSizeBytes: number;
  actualSizeBytes?: number;
  status: ReportStatus;
  expiresAt: number;
  confirmedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CleanupSweepResult {
  pagesScanned: number;
  tasksInspected: number;
  completed: number;
  rescheduled: number;
  exhausted: number;
  skipped: number;
  hasMore: boolean;
}

function toSanitizedReportView(record: ReportRecord): SanitizedReportView {
  return {
    reportId: record.reportId,
    appointmentId: record.appointmentId,
    patientId: record.patientId,
    doctorId: record.doctorId,
    fileName: record.fileName,
    contentType: record.contentType,
    declaredSizeBytes: record.declaredSizeBytes,
    actualSizeBytes: record.actualSizeBytes,
    status: record.status,
    expiresAt: record.expiresAt,
    confirmedAt: record.confirmedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function isConditionalConflict(err: unknown): boolean {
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

export class ReportService {
  private readonly nowSeconds: () => number;

  constructor(
    private readonly deps: {
      reports: ReportRepository;
      appointments: AppointmentRepository;
      doctorService: DoctorService;
      storage: StorageProvider;
      audits: AuditRepository;
      rateLimiter?: RateLimiter;
      nowSeconds?: () => number;
      onNotificationOutboxCreated?: (outboxId: string) => Promise<void>;
    }
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  private async emitOutboxSafely(outboxId: string): Promise<void> {
    if (!this.deps.onNotificationOutboxCreated) return;
    try {
      await this.deps.onNotificationOutboxCreated(outboxId);
    } catch {
      // Outbox event is durably persisted; recovery worker handles retry
    }
  }

  private nowIso(epochSeconds: number): string {
    return new Date(epochSeconds * 1000).toISOString();
  }

  private async requireAppointmentForView(
    caller: AuthenticatedUser,
    appointmentId: string
  ): Promise<AppointmentRecord> {
    const appointment = await this.deps.appointments.getById(appointmentId);
    if (!appointment) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }

    if (caller.role === "ADMIN") {
      return appointment;
    }

    if (caller.role === "PATIENT") {
      if (appointment.patientId !== caller.userId) {
        throw new AppError(403, "FORBIDDEN", "Cannot access reports for another patient");
      }
      return appointment;
    }

    if (caller.role === "DOCTOR") {
      const doctor = await this.deps.doctorService.requireApprovedDoctor(caller);
      if (appointment.doctorId !== doctor.doctorId) {
        throw new AppError(403, "FORBIDDEN", "Cannot access reports for another doctor");
      }
      return appointment;
    }

    throw new AppError(403, "FORBIDDEN", "Access denied");
  }

  private async requireAppointmentForPatientMutation(
    caller: AuthenticatedUser,
    appointmentId: string
  ): Promise<AppointmentRecord> {
    requireRole(caller, ["PATIENT"]);
    const appointment = await this.deps.appointments.getById(appointmentId);
    if (!appointment) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }
    if (appointment.patientId !== caller.userId) {
      throw new AppError(403, "FORBIDDEN", "Cannot manage reports for another patient");
    }
    if (appointment.status === "REJECTED" || appointment.status === "CANCELLED") {
      throw new AppError(
        409,
        "CONFLICT",
        `Cannot upload medical reports for ${appointment.status} appointment`
      );
    }
    return appointment;
  }

  async requestUploadUrl(
    caller: AuthenticatedUser,
    appointmentId: string,
    rawBody: unknown,
    meta?: { ipAddress?: string; requestId?: string }
  ): Promise<{
    report: SanitizedReportView;
    uploadUrl: string;
    expiresInSeconds: number;
    requiredHeaders: Record<string, string>;
  }> {
    const appointment = await this.requireAppointmentForPatientMutation(
      caller,
      appointmentId
    );

    const parsed = requestUploadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new AppError(400, "BAD_REQUEST", "Invalid report upload request", {
        issues: parsed.error.issues,
      });
    }

    const validatedMeta = validateReportUploadMetadata(parsed.data);
    const nowEpoch = this.nowSeconds();

    if (this.deps.rateLimiter) {
      await this.deps.rateLimiter.enforce({
        policy: { scope: "report_presign", maxRequests: 20, windowSeconds: 60 },
        identifier: caller.userId,
        nowSeconds: nowEpoch,
      });
    }

    const reportId = `rpt_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const ext = MIME_TO_EXTENSION[validatedMeta.contentType];
    const stagingKey = `staging/reports/${appointmentId}/${reportId}.${ext}`;
    const validatedKey = `validated/reports/${appointmentId}/${reportId}.${ext}`;
    const expiresAt = nowEpoch + PRESIGN_UPLOAD_TTL_SECONDS;
    const nowIso = this.nowIso(nowEpoch);

    const reportRecord = await this.deps.reports.createPendingUploadWithCleanupTask({
      reportId,
      appointmentId,
      patientId: appointment.patientId,
      doctorId: appointment.doctorId,
      fileName: validatedMeta.safeFileName,
      contentType: validatedMeta.contentType,
      declaredSizeBytes: validatedMeta.sizeBytes,
      stagingKey,
      validatedKey,
      expiresAt,
      maxCleanupAttempts: MAX_CLEANUP_ATTEMPTS,
      nowIso,
    });

    const presigned = await this.deps.storage.createPresignedUploadUrl({
      key: stagingKey,
      contentType: validatedMeta.contentType,
      expiresInSeconds: PRESIGN_UPLOAD_TTL_SECONDS,
    });

    await this.deps.audits.record({
      actorId: caller.userId,
      actorRole: caller.role,
      action: "REPORT_UPLOAD_PRESIGNED",
      entityType: "REPORT",
      entityId: reportId,
      after: {
        appointmentId,
        fileName: validatedMeta.safeFileName,
        contentType: validatedMeta.contentType,
        declaredSizeBytes: validatedMeta.sizeBytes,
        status: reportRecord.status,
      },
      ipAddress: meta?.ipAddress ?? "unknown",
      requestId: meta?.requestId ?? "internal",
    });

    return {
      report: toSanitizedReportView(reportRecord),
      uploadUrl: presigned.uploadUrl,
      expiresInSeconds: presigned.expiresInSeconds,
      requiredHeaders: presigned.requiredHeaders,
    };
  }

  private async verifyObjectSignatureAndSize(params: {
    key: string;
    declaredMime: AllowedReportMimeType;
    actualSizeBytes: number;
  }): Promise<void> {
    if (params.actualSizeBytes > MAX_REPORT_FILE_BYTES) {
      throw new AppError(
        413,
        "PAYLOAD_TOO_LARGE",
        "Uploaded report exceeds maximum size of 5 MiB"
      );
    }
    if (params.actualSizeBytes <= 0) {
      throw new AppError(400, "BAD_REQUEST", "Uploaded file cannot be empty");
    }

    const headerBytes = await this.deps.storage.getObjectHeaderBytes(params.key, 16);
    if (!headerBytes) {
      throw new AppError(400, "BAD_REQUEST", "Uploaded report object was not found");
    }

    verifyReportContentMatchesDeclared({
      declaredMime: params.declaredMime,
      actualSizeBytes: params.actualSizeBytes,
      headerBytes,
    });
  }

  private async verifyValidatedObjectIdentity(params: {
    report: ReportRecord;
    validatedKey: string;
    head: S3ObjectMetadata;
  }): Promise<void> {
    if (
      params.report.validatedETag &&
      params.head.eTag &&
      params.report.validatedETag !== params.head.eTag
    ) {
      throw new AppError(409, "CONFLICT", "Validated report entity tag mismatch");
    }
    if (
      params.report.validatedVersionId &&
      params.head.versionId &&
      params.report.validatedVersionId !== params.head.versionId
    ) {
      throw new AppError(409, "CONFLICT", "Validated report version mismatch");
    }
    await this.verifyObjectSignatureAndSize({
      key: params.validatedKey,
      declaredMime: params.report.contentType,
      actualSizeBytes: params.head.contentLength,
    });
  }

  private async finalizeAndCleanStaging(params: {
    actorId: string;
    actorRole: AuthenticatedUser["role"] | "SYSTEM";
    report: ReportRecord;
    expectedAttemptCount: number;
    validatedKey: string;
    validatedETag?: string;
    validatedVersionId?: string;
    checksumSha256?: string;
    actualSizeBytes: number;
    nowEpoch: number;
    reconciledBy?: "CLEANUP_SWEEP";
    meta?: { ipAddress?: string; requestId?: string };
  }): Promise<{ report: SanitizedReportView; idempotent: boolean }> {
    const nowIso = this.nowIso(params.nowEpoch);
    const outboxEvent: NotificationOutboxEventInput = {
      outboxId: `obx_rpt_conf_${params.report.reportId}`,
      eventType: "REPORT_CONFIRMED",
      sourceEventKey: `REPORT_CONFIRMED:${params.report.reportId}`,
      appointmentId: params.report.appointmentId,
      patientId: params.report.patientId,
      doctorId: params.report.doctorId,
      reportId: params.report.reportId,
      occurredAt: nowIso,
      nowEpoch: params.nowEpoch,
    };

    let finalized: { report: ReportRecord; orphanTaskAttempt: number };
    try {
      finalized = await this.deps.reports.finalizeConfirmedWithOrphanGuard({
        report: params.report,
        expectedAttemptCount: params.expectedAttemptCount,
        validatedKey: params.validatedKey,
        validatedETag: params.validatedETag,
        validatedVersionId: params.validatedVersionId,
        checksumSha256: params.checksumSha256,
        actualSizeBytes: params.actualSizeBytes,
        nowEpoch: params.nowEpoch,
        nowIso,
        outboxEvent,
      });
    } catch (err) {
      if (isConditionalConflict(err)) {
        const latest = await this.deps.reports.getById(
          params.report.appointmentId,
          params.report.reportId
        );
        if (latest?.status === "CONFIRMED") {
          return {
            report: toSanitizedReportView(latest),
            idempotent: true,
          };
        }
        throw new AppError(
          409,
          "CONFLICT",
          "Report confirmation state changed concurrently"
        );
      }
      throw err;
    }

    await this.deps.audits.record({
      actorId: params.actorId,
      actorRole: params.actorRole,
      action: "REPORT_UPLOADED",
      entityType: "REPORT",
      entityId: params.report.reportId,
      before: { status: "CONFIRMING" },
      after: {
        appointmentId: params.report.appointmentId,
        status: "CONFIRMED",
        contentType: params.report.contentType,
        actualSizeBytes: params.actualSizeBytes,
        fileName: params.report.fileName,
        ...(params.reconciledBy ? { reconciledBy: params.reconciledBy } : {}),
      },
      ipAddress: params.meta?.ipAddress ?? "unknown",
      requestId: params.meta?.requestId ?? "internal",
    });

    await this.emitOutboxSafely(outboxEvent.outboxId);

    try {
      await this.deps.storage.deleteObject(params.report.stagingKey);
      await this.deps.reports.completeOrphanStagingCleanup({
        appointmentId: params.report.appointmentId,
        reportId: params.report.reportId,
        cleanupTaskSk: params.report.cleanupTaskSk,
        expectedTaskAttempt: finalized.orphanTaskAttempt,
        nowIso,
      });
    } catch {
      // Confirmation must stay CONFIRMED even if staging cleanup temporarily fails;
      // preserve only the ORPHAN_STAGING_DELETE task for scheduled retry.
      await this.deps.reports.markOrphanTaskRetryReady({
        cleanupTaskSk: params.report.cleanupTaskSk,
        expectedTaskAttempt: finalized.orphanTaskAttempt,
        nextRunAtEpoch: params.nowEpoch,
        lastError: "STAGING_DELETE_FAILED",
        nowIso,
      });
    }

    return {
      report: toSanitizedReportView(finalized.report),
      idempotent: false,
    };
  }

  async confirmUpload(
    caller: AuthenticatedUser,
    appointmentId: string,
    reportId: string,
    meta?: { ipAddress?: string; requestId?: string }
  ): Promise<{ report: SanitizedReportView; idempotent: boolean }> {
    const appointment = await this.requireAppointmentForPatientMutation(
      caller,
      appointmentId
    );
    const nowEpoch = this.nowSeconds();
    const nowIso = this.nowIso(nowEpoch);

    const lease = await this.deps.reports.acquireConfirmationLease({
      appointmentId,
      reportId,
      nowEpoch,
      leaseSeconds: CONFIRM_LEASE_SECONDS,
      nowIso,
    });

    if (!lease) {
      throw new AppError(404, "NOT_FOUND", "Medical report not found");
    }

    if (lease.record.patientId !== appointment.patientId) {
      throw new AppError(403, "FORBIDDEN", "Cannot confirm report for another patient");
    }

    if (lease.outcome === "ALREADY_CONFIRMED") {
      return {
        report: toSanitizedReportView(lease.record),
        idempotent: true,
      };
    }

    if (lease.outcome === "LEASE_HELD") {
      throw new AppError(
        409,
        "CONFLICT",
        "Report confirmation is already in progress"
      );
    }

    if (lease.outcome === "EXPIRED_WINDOW") {
      throw new AppError(
        400,
        "BAD_REQUEST",
        "Upload window expired before confirmation"
      );
    }

    if (lease.outcome === "TERMINAL") {
      throw new AppError(
        409,
        "CONFLICT",
        `Report cannot be confirmed from ${lease.record.status} state`
      );
    }

    const report = lease.record;
    const expectedAttemptCount = lease.attemptCount;
    const ext = MIME_TO_EXTENSION[report.contentType];
    const validatedKey =
      report.validatedKey ?? `validated/reports/${appointmentId}/${reportId}.${ext}`;

    // Before reading staging or retrying promotion, inspect validated destination first.
    // Never overwrite or release a lease in a way that could invalidate a promoted object.
    const existingValidated = await this.deps.storage.headObject(validatedKey);
    if (existingValidated) {
      await this.verifyValidatedObjectIdentity({
        report,
        validatedKey,
        head: existingValidated,
      });

      return this.finalizeAndCleanStaging({
        actorId: caller.userId,
        actorRole: caller.role,
        report,
        expectedAttemptCount,
        validatedKey,
        ...(existingValidated.eTag ? { validatedETag: existingValidated.eTag } : {}),
        ...(existingValidated.versionId
          ? { validatedVersionId: existingValidated.versionId }
          : {}),
        ...(existingValidated.checksumSha256
          ? { checksumSha256: existingValidated.checksumSha256 }
          : {}),
        actualSizeBytes: existingValidated.contentLength,
        nowEpoch,
        meta,
      });
    }

    const stagingHead = await this.deps.storage.headObject(report.stagingKey);
    if (!stagingHead) {
      // Double-check destination before releasing lease back to PENDING_UPLOAD.
      const racedValidated = await this.deps.storage.headObject(validatedKey);
      if (racedValidated) {
        await this.verifyValidatedObjectIdentity({
          report,
          validatedKey,
          head: racedValidated,
        });
        return this.finalizeAndCleanStaging({
          actorId: caller.userId,
          actorRole: caller.role,
          report,
          expectedAttemptCount,
          validatedKey,
          ...(racedValidated.eTag ? { validatedETag: racedValidated.eTag } : {}),
          ...(racedValidated.versionId
            ? { validatedVersionId: racedValidated.versionId }
            : {}),
          ...(racedValidated.checksumSha256
            ? { checksumSha256: racedValidated.checksumSha256 }
            : {}),
          actualSizeBytes: racedValidated.contentLength,
          nowEpoch,
          meta,
        });
      }

      await this.deps.reports.releaseConfirmationLeaseToPending({
        appointmentId,
        reportId,
        expectedAttemptCount,
        nowIso,
      });
      throw new AppError(400, "BAD_REQUEST", "Uploaded report file was not found");
    }

    try {
      await this.verifyObjectSignatureAndSize({
        key: report.stagingKey,
        declaredMime: report.contentType,
        actualSizeBytes: stagingHead.contentLength,
      });
    } catch (validationErr) {
      const reason =
        validationErr instanceof AppError ? validationErr.code : "INVALID_CONTENT";
      await this.deps.reports.markRejectedContent({
        appointmentId,
        reportId,
        expectedAttemptCount,
        reason,
        actualSizeBytes: stagingHead.contentLength,
        nowIso,
      });

      const task = await this.deps.reports.getCleanupTask(report.cleanupTaskSk);
      if (task && task.taskStatus === "PENDING") {
        try {
          await this.deps.storage.deleteObject(report.stagingKey);
          const refreshed = await this.deps.reports.getById(appointmentId, reportId);
          if (refreshed) {
            await this.deps.reports.completeExpiredOrRejectedCleanup({
              report: refreshed,
              task,
              nowEpoch,
              nowIso,
            });
          }
        } catch {
          await this.deps.reports.markOrphanTaskRetryReady({
            cleanupTaskSk: task.SK,
            expectedTaskAttempt: task.attemptCount,
            nextRunAtEpoch: nowEpoch,
            lastError: "REJECTED_STAGING_DELETE_FAILED",
            nowIso,
          });
        }
      }

      await this.deps.audits.record({
        actorId: caller.userId,
        actorRole: caller.role,
        action: "REPORT_UPLOAD_REJECTED",
        entityType: "REPORT",
        entityId: reportId,
        after: {
          appointmentId,
          status: "REJECTED_CONTENT",
          reason,
          actualSizeBytes: stagingHead.contentLength,
        },
        ipAddress: meta?.ipAddress ?? "unknown",
        requestId: meta?.requestId ?? "internal",
      });

      throw validationErr;
    }

    let promotedMeta: {
      eTag?: string;
      versionId?: string;
      checksumSha256?: string;
      actualSizeBytes: number;
    };

    try {
      const promoted = await this.deps.storage.promoteObjectAtomically({
        sourceKey: report.stagingKey,
        destinationKey: validatedKey,
        expectedSourceETag: stagingHead.eTag,
        contentType: report.contentType,
        metadata: {
          appointmentid: appointmentId,
          reportid: reportId,
        },
      });
      promotedMeta = {
        eTag: promoted.eTag ?? stagingHead.eTag,
        versionId: promoted.versionId,
        checksumSha256: promoted.checksumSha256 ?? stagingHead.checksumSha256,
        actualSizeBytes: stagingHead.contentLength,
      };
    } catch (err) {
      if (err instanceof S3PreconditionError) {
        const destinationHead = await this.deps.storage.headObject(validatedKey);
        if (destinationHead) {
          await this.verifyObjectSignatureAndSize({
            key: validatedKey,
            declaredMime: report.contentType,
            actualSizeBytes: destinationHead.contentLength,
          });
          promotedMeta = {
            eTag: destinationHead.eTag,
            versionId: destinationHead.versionId,
            checksumSha256: destinationHead.checksumSha256,
            actualSizeBytes: destinationHead.contentLength,
          };
        } else {
          throw new AppError(
            409,
            "CONFLICT",
            "Uploaded object changed before finalization completed"
          );
        }
      } else {
        throw err;
      }
    }

    return this.finalizeAndCleanStaging({
      actorId: caller.userId,
      actorRole: caller.role,
      report,
      expectedAttemptCount,
      validatedKey,
      ...(promotedMeta.eTag ? { validatedETag: promotedMeta.eTag } : {}),
      ...(promotedMeta.versionId ? { validatedVersionId: promotedMeta.versionId } : {}),
      ...(promotedMeta.checksumSha256
        ? { checksumSha256: promotedMeta.checksumSha256 }
        : {}),
      actualSizeBytes: promotedMeta.actualSizeBytes,
      nowEpoch,
      meta,
    });
  }

  async listReports(
    caller: AuthenticatedUser,
    appointmentId: string,
    rawQuery: Record<string, unknown>
  ): Promise<{ items: SanitizedReportView[]; nextCursor?: string }> {
    await this.requireAppointmentForView(caller, appointmentId);

    const parsed = listReportsQuerySchema.safeParse(rawQuery);
    if (!parsed.success) {
      throw new AppError(400, "BAD_REQUEST", "Invalid report list parameters", {
        issues: parsed.error.issues,
      });
    }

    const result = await this.deps.reports.listByAppointment({
      appointmentId,
      status: parsed.data.status,
      limit: parsed.data.limit,
      cursor: parsed.data.cursor,
    });

    return {
      items: result.items.map(toSanitizedReportView),
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  async getDownloadUrl(
    caller: AuthenticatedUser,
    appointmentId: string,
    reportId: string,
    meta?: { ipAddress?: string; requestId?: string }
  ): Promise<{
    report: SanitizedReportView;
    downloadUrl: string;
    expiresInSeconds: number;
  }> {
    if (caller.role === "ADMIN") {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Admins are not permitted to download patient medical report contents"
      );
    }

    await this.requireAppointmentForView(caller, appointmentId);

    const report = await this.deps.reports.getById(appointmentId, reportId);
    if (!report) {
      throw new AppError(404, "NOT_FOUND", "Medical report not found");
    }

    if (report.status !== "CONFIRMED" || !report.validatedKey) {
      throw new AppError(
        409,
        "CONFLICT",
        "Medical report has not completed upload validation"
      );
    }

    const downloadUrl = await this.deps.storage.createPresignedDownloadUrl({
      key: report.validatedKey,
      versionId: report.validatedVersionId,
      contentType: report.contentType,
      safeFileName: report.fileName,
      expiresInSeconds: PRESIGN_DOWNLOAD_TTL_SECONDS,
    });

    await this.deps.audits.record({
      actorId: caller.userId,
      actorRole: caller.role,
      action: "REPORT_DOWNLOAD_URL_ISSUED",
      entityType: "REPORT",
      entityId: reportId,
      after: {
        appointmentId,
        fileName: report.fileName,
        contentType: report.contentType,
        expiresInSeconds: PRESIGN_DOWNLOAD_TTL_SECONDS,
      },
      ipAddress: meta?.ipAddress ?? "unknown",
      requestId: meta?.requestId ?? "internal",
    });

    return {
      report: toSanitizedReportView(report),
      downloadUrl,
      expiresInSeconds: PRESIGN_DOWNLOAD_TTL_SECONDS,
    };
  }

  private async handleCleanupFailure(
    task: ReportCleanupTaskRecord,
    lastError: string,
    nowEpoch: number,
    nowIso: string
  ): Promise<"rescheduled" | "exhausted"> {
    if (task.attemptCount + 1 >= task.maxAttempts) {
      await this.deps.reports.moveCleanupTaskToExhausted({
        task,
        lastError,
        nowIso,
      });
      return "exhausted";
    }

    const backoffSeconds = Math.min(900, 60 * 2 ** task.attemptCount);
    await this.deps.reports.rescheduleCleanupRetry({
      task,
      nextRunAtEpoch: nowEpoch + backoffSeconds,
      lastError,
      nowIso,
    });
    return "rescheduled";
  }

  async runCleanupSweep(params?: {
    pageSize?: number;
    maxPages?: number;
  }): Promise<CleanupSweepResult> {
    const pageSize = Math.max(1, Math.min(params?.pageSize ?? 25, 100));
    const maxPages = Math.max(1, Math.min(params?.maxPages ?? 10, 50));
    const nowEpoch = this.nowSeconds();
    const nowIso = this.nowIso(nowEpoch);

    const summary: CleanupSweepResult = {
      pagesScanned: 0,
      tasksInspected: 0,
      completed: 0,
      rescheduled: 0,
      exhausted: 0,
      skipped: 0,
      hasMore: false,
    };

    let cursor: string | undefined;

    for (let page = 0; page < maxPages; page += 1) {
      const batch = await this.deps.reports.listDuePendingCleanupTasks({
        nowEpoch,
        limit: pageSize,
        cursor,
      });
      summary.pagesScanned += 1;

      for (const task of batch.items) {
        summary.tasksInspected += 1;

        try {
          const report = await this.deps.reports.getById(
            task.appointmentId,
            task.reportId
          );

          if (
            report?.status === "CONFIRMING" &&
            (report.confirmLeaseExpiresAt ?? 0) > nowEpoch
          ) {
            summary.skipped += 1;
            continue;
          }

          if (
            report?.status === "CONFIRMING" &&
            (report.confirmLeaseExpiresAt ?? 0) <= nowEpoch
          ) {
            const ext = MIME_TO_EXTENSION[report.contentType];
            const validatedKey =
              report.validatedKey ??
              `validated/reports/${report.appointmentId}/${report.reportId}.${ext}`;
            const validatedHead = await this.deps.storage.headObject(validatedKey);

            if (validatedHead) {
              // Automatic crash recovery: validated object exists from a prior CopyObject
              // whose DynamoDB finalization did not complete. Acquire conditional lease,
              // verify content & identity, and safely finalize as CONFIRMED without patient retry.
              const reconcileLease = await this.deps.reports.acquireConfirmationLease({
                appointmentId: report.appointmentId,
                reportId: report.reportId,
                nowEpoch,
                leaseSeconds: CONFIRM_LEASE_SECONDS,
                nowIso,
              });

              if (!reconcileLease || reconcileLease.outcome === "LEASE_HELD") {
                summary.skipped += 1;
                continue;
              }

              if (reconcileLease.outcome === "ALREADY_CONFIRMED") {
                await this.deps.storage.deleteObject(task.stagingKey);
                if (task.taskType === "ORPHAN_STAGING_DELETE") {
                  await this.deps.reports.completeOrphanStagingCleanup({
                    appointmentId: report.appointmentId,
                    reportId: report.reportId,
                    cleanupTaskSk: task.SK,
                    expectedTaskAttempt: task.attemptCount,
                    nowIso,
                  });
                } else {
                  await this.deps.reports.completeExpiredOrRejectedCleanup({
                    report: reconcileLease.record,
                    task,
                    nowEpoch,
                    nowIso,
                  });
                }
                summary.completed += 1;
                continue;
              }

              if (reconcileLease.outcome !== "ACQUIRED") {
                summary.skipped += 1;
                continue;
              }

              try {
                await this.verifyValidatedObjectIdentity({
                  report: reconcileLease.record,
                  validatedKey,
                  head: validatedHead,
                });
              } catch (validationErr) {
                const reason =
                  validationErr instanceof AppError ? validationErr.code : "INVALID_CONTENT";
                await this.deps.reports.markRejectedContent({
                  appointmentId: report.appointmentId,
                  reportId: report.reportId,
                  expectedAttemptCount: reconcileLease.attemptCount,
                  reason,
                  actualSizeBytes: validatedHead.contentLength,
                  nowIso,
                });
                await this.deps.storage.deleteObject(task.stagingKey);
                await this.deps.reports.deleteCleanupTaskConditionally(task);
                await this.deps.audits.record({
                  actorId: "system-report-cleanup",
                  actorRole: "SYSTEM",
                  action: "REPORT_UPLOAD_REJECTED",
                  entityType: "REPORT",
                  entityId: report.reportId,
                  after: {
                    appointmentId: report.appointmentId,
                    status: "REJECTED_CONTENT",
                    reason,
                    reconciledBy: "CLEANUP_SWEEP",
                    actualSizeBytes: validatedHead.contentLength,
                  },
                  ipAddress: "system",
                  requestId: `cleanup-${task.reportId}`,
                });
                summary.completed += 1;
                continue;
              }

              await this.finalizeAndCleanStaging({
                actorId: "system-report-cleanup",
                actorRole: "SYSTEM",
                report: reconcileLease.record,
                expectedAttemptCount: reconcileLease.attemptCount,
                validatedKey,
                ...(validatedHead.eTag ? { validatedETag: validatedHead.eTag } : {}),
                ...(validatedHead.versionId
                  ? { validatedVersionId: validatedHead.versionId }
                  : {}),
                ...(validatedHead.checksumSha256
                  ? { checksumSha256: validatedHead.checksumSha256 }
                  : {}),
                actualSizeBytes: validatedHead.contentLength,
                nowEpoch,
                reconciledBy: "CLEANUP_SWEEP",
                meta: {
                  ipAddress: "system",
                  requestId: `cleanup-${task.reportId}`,
                },
              });
              summary.completed += 1;
              continue;
            }

            if (report.expiresAt >= nowEpoch) {
              summary.skipped += 1;
              continue;
            }
          }

          if (
            report?.status === "PENDING_UPLOAD" &&
            report.expiresAt >= nowEpoch &&
            task.taskType === "EXPIRED_UPLOAD"
          ) {
            summary.skipped += 1;
            continue;
          }

          await this.deps.storage.deleteObject(task.stagingKey);

          if (!report) {
            await this.deps.reports.deleteCleanupTaskConditionally(task);
            summary.completed += 1;
            continue;
          }

          if (report.status === "CONFIRMED") {
            if (task.taskType === "ORPHAN_STAGING_DELETE") {
              await this.deps.reports.completeOrphanStagingCleanup({
                appointmentId: report.appointmentId,
                reportId: report.reportId,
                cleanupTaskSk: task.SK,
                expectedTaskAttempt: task.attemptCount,
                nowIso,
              });
            } else {
              await this.deps.reports.completeExpiredOrRejectedCleanup({
                report,
                task,
                nowEpoch,
                nowIso,
              });
            }
            summary.completed += 1;
            continue;
          }

          if (
            report.status === "PENDING_UPLOAD" ||
            report.status === "CONFIRMING"
          ) {
            await this.deps.reports.completeExpiredOrRejectedCleanup({
              report,
              task,
              targetStatus: "EXPIRED",
              nowEpoch,
              nowIso,
            });
            summary.completed += 1;
            continue;
          }

          // EXPIRED or REJECTED_CONTENT
          await this.deps.reports.completeExpiredOrRejectedCleanup({
            report,
            task,
            nowEpoch,
            nowIso,
          });
          summary.completed += 1;
        } catch (err) {
          if (isConditionalConflict(err)) {
            summary.skipped += 1;
            continue;
          }
          const lastError =
            err instanceof Error ? err.name : "CLEANUP_TASK_FAILED";
          const outcome = await this.handleCleanupFailure(
            task,
            lastError,
            nowEpoch,
            nowIso
          ).catch((transitionErr) => {
            if (isConditionalConflict(transitionErr)) {
              return null;
            }
            throw transitionErr;
          });
          if (outcome === "exhausted") {
            summary.exhausted += 1;
          } else if (outcome === "rescheduled") {
            summary.rescheduled += 1;
          } else {
            summary.skipped += 1;
          }
        }
      }

      if (!batch.nextCursor) {
        cursor = undefined;
        break;
      }
      cursor = batch.nextCursor;
    }

    summary.hasMore = Boolean(cursor);
    return summary;
  }
}
