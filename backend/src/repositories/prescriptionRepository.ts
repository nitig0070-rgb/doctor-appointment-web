import type { AuditRepository } from "../repositories/auditRepository.js";
import {
  buildNotificationOutboxPutOp,
  type NotificationOutboxEventInput,
} from "../repositories/notificationRepository.js";
import {
  buildSafeUpdateExpression,
  queryWithFilterPagination,
  type DynamoDbAdapter,
  type DynamoItem,
  type TransactOperation,
} from "../repositories/dynamoAdapter.js";

export interface MedicineItem {
  name: string;
  dosage: string;
  frequency: string;
  duration: string;
  instructions?: string;
}

export type PrescriptionStatus = "ACTIVE" | "AMENDED";

export interface PrescriptionHeadRecord extends DynamoItem {
  entityKind: "PRESCRIPTION";
  prescriptionId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  currentVersion: number;
  status: PrescriptionStatus;
  prescribedDate: string;
  medicines: MedicineItem[];
  diagnosisSummary?: string;
  clinicalNotes?: string;
  followUpDate?: string;
  referencedReportIds?: string[];
  searchText: string;
  createdByDoctorId: string;
  createdByUserId: string;
  lastAmendedByDoctorId?: string;
  lastAmendedByUserId?: string;
  amendmentReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PrescriptionVersionRecord extends DynamoItem {
  entityKind: "PRESCRIPTION_VERSION";
  version: number;
  prescriptionId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  prescribedDate: string;
  medicines: MedicineItem[];
  diagnosisSummary?: string;
  clinicalNotes?: string;
  followUpDate?: string;
  referencedReportIds?: string[];
  authorDoctorId: string;
  authorUserId: string;
  amendmentReason?: string;
  createdAt: string;
}

export interface PrescriptionAuditContext {
  ipAddress: string;
  requestId: string;
}

export interface CreatePrescriptionTxInput {
  appointmentId: string;
  patientId: string;
  doctorId: string;
  userId: string;
  prescriptionId: string;
  prescribedDate: string;
  medicines: MedicineItem[];
  diagnosisSummary?: string;
  clinicalNotes?: string;
  followUpDate?: string;
  referencedReportIds?: string[];
  nowIso: string;
  auditContext: PrescriptionAuditContext;
  outboxEvent?: NotificationOutboxEventInput;
}

export interface AmendPrescriptionTxInput {
  appointmentId: string;
  patientId: string;
  doctorId: string;
  userId: string;
  prescriptionId: string;
  expectedVersion: number;
  amendmentReason: string;
  prescribedDate: string;
  medicines: MedicineItem[];
  diagnosisSummary?: string;
  clinicalNotes?: string;
  followUpDate?: string;
  referencedReportIds?: string[];
  nowIso: string;
  auditContext: PrescriptionAuditContext;
  outboxEvent?: NotificationOutboxEventInput;
}

export function canonicalPrescriptionId(appointmentId: string): string {
  const clean = appointmentId.trim().replace(/^appt[-_]?/i, "");
  return `rx_${clean}`;
}

export function padVersion(version: number): string {
  return String(Math.max(1, Math.floor(version))).padStart(4, "0");
}

function buildSearchText(medicines: MedicineItem[], diagnosisSummary?: string): string {
  const parts = medicines.map((m) => m.name.trim().toLowerCase());
  if (diagnosisSummary?.trim()) {
    parts.push(diagnosisSummary.trim().toLowerCase());
  }
  return parts.join(" ");
}

export class PrescriptionRepository {
  constructor(
    private readonly db: DynamoDbAdapter,
    private readonly audits: AuditRepository
  ) {}

  buildCreateTransactionOps(input: CreatePrescriptionTxInput): TransactOperation[] {
    const searchText = buildSearchText(input.medicines, input.diagnosisSummary);
    const lockItem: DynamoItem = {
      PK: `APPT_RX_LOCK#${input.appointmentId}`,
      SK: "META",
      entityKind: "PRESCRIPTION_LOCK",
      appointmentId: input.appointmentId,
      prescriptionId: input.prescriptionId,
      doctorId: input.doctorId,
      createdAt: input.nowIso,
    };

    const headItem: PrescriptionHeadRecord = {
      PK: `APPT#${input.appointmentId}`,
      SK: `PRESCRIPTION#${input.prescriptionId}`,
      GSI1PK: `PATIENT_RX#${input.patientId}`,
      GSI1SK: `DATE#${input.prescribedDate}#${input.prescriptionId}`,
      GSI2PK: `DOCTOR_RX#${input.doctorId}`,
      GSI2SK: `DATE#${input.prescribedDate}#${input.prescriptionId}`,
      entityKind: "PRESCRIPTION",
      prescriptionId: input.prescriptionId,
      appointmentId: input.appointmentId,
      patientId: input.patientId,
      doctorId: input.doctorId,
      currentVersion: 1,
      status: "ACTIVE",
      prescribedDate: input.prescribedDate,
      medicines: input.medicines,
      ...(input.diagnosisSummary ? { diagnosisSummary: input.diagnosisSummary } : {}),
      ...(input.clinicalNotes ? { clinicalNotes: input.clinicalNotes } : {}),
      ...(input.followUpDate ? { followUpDate: input.followUpDate } : {}),
      ...(input.referencedReportIds?.length
        ? { referencedReportIds: input.referencedReportIds }
        : {}),
      searchText,
      createdByDoctorId: input.doctorId,
      createdByUserId: input.userId,
      createdAt: input.nowIso,
      updatedAt: input.nowIso,
    };

    const versionItem: PrescriptionVersionRecord = {
      PK: `APPT#${input.appointmentId}`,
      SK: `PRESCRIPTION_VER#${input.prescriptionId}#${padVersion(1)}`,
      entityKind: "PRESCRIPTION_VERSION",
      version: 1,
      prescriptionId: input.prescriptionId,
      appointmentId: input.appointmentId,
      patientId: input.patientId,
      doctorId: input.doctorId,
      prescribedDate: input.prescribedDate,
      medicines: input.medicines,
      ...(input.diagnosisSummary ? { diagnosisSummary: input.diagnosisSummary } : {}),
      ...(input.clinicalNotes ? { clinicalNotes: input.clinicalNotes } : {}),
      ...(input.followUpDate ? { followUpDate: input.followUpDate } : {}),
      ...(input.referencedReportIds?.length
        ? { referencedReportIds: input.referencedReportIds }
        : {}),
      authorDoctorId: input.doctorId,
      authorUserId: input.userId,
      createdAt: input.nowIso,
    };

    const { operation: auditOp } = this.audits.buildRecordOperation({
      actorId: input.userId,
      actorRole: "DOCTOR",
      action: "PRESCRIPTION_CREATED",
      entityType: "PRESCRIPTION",
      entityId: input.prescriptionId,
      after: {
        appointmentId: input.appointmentId,
        prescriptionId: input.prescriptionId,
        version: 1,
        medicineCount: input.medicines.length,
        prescribedDate: input.prescribedDate,
        referencedReportCount: input.referencedReportIds?.length ?? 0,
      },
      ipAddress: input.auditContext.ipAddress,
      requestId: input.auditContext.requestId,
      now: new Date(input.nowIso),
    });

    return [
      {
        conditionCheck: {
          key: { PK: `APPT#${input.appointmentId}`, SK: "META" },
          conditionExpression: "#st = :confirmed AND #doc = :doctorId",
          expressionAttributeNames: {
            "#st": "status",
            "#doc": "doctorId",
          },
          expressionAttributeValues: {
            ":confirmed": "CONFIRMED",
            ":doctorId": input.doctorId,
          },
        },
      },
      {
        conditionCheck: {
          key: { PK: `DOCTOR#${input.doctorId}`, SK: "PROFILE" },
          conditionExpression: "#ap = :approved",
          expressionAttributeNames: {
            "#ap": "approvalStatus",
          },
          expressionAttributeValues: {
            ":approved": "APPROVED",
          },
        },
      },
      {
        put: {
          item: lockItem,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
      {
        put: {
          item: headItem,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
      {
        put: {
          item: versionItem,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
      auditOp,
      ...(input.outboxEvent ? [buildNotificationOutboxPutOp(input.outboxEvent)] : []),
    ];
  }

  async createWithTransaction(
    input: CreatePrescriptionTxInput
  ): Promise<PrescriptionHeadRecord> {
    const ops = this.buildCreateTransactionOps(input);
    await this.db.transactWrite(ops);
    return (ops[3] as { put: { item: PrescriptionHeadRecord } }).put.item;
  }

  buildAmendTransactionOps(input: AmendPrescriptionTxInput): TransactOperation[] {
    const nextVersion = input.expectedVersion + 1;
    const searchText = buildSearchText(input.medicines, input.diagnosisSummary);

    const removals: string[] = [];
    if (!input.diagnosisSummary) removals.push("diagnosisSummary");
    if (!input.clinicalNotes) removals.push("clinicalNotes");
    if (!input.followUpDate) removals.push("followUpDate");
    if (!input.referencedReportIds?.length) removals.push("referencedReportIds");

    const updateExpr = buildSafeUpdateExpression(
      {
        currentVersion: nextVersion,
        status: "AMENDED",
        prescribedDate: input.prescribedDate,
        GSI1SK: `DATE#${input.prescribedDate}#${input.prescriptionId}`,
        GSI2SK: `DATE#${input.prescribedDate}#${input.prescriptionId}`,
        medicines: input.medicines,
        searchText,
        lastAmendedByDoctorId: input.doctorId,
        lastAmendedByUserId: input.userId,
        amendmentReason: input.amendmentReason,
        updatedAt: input.nowIso,
        ...(input.diagnosisSummary ? { diagnosisSummary: input.diagnosisSummary } : {}),
        ...(input.clinicalNotes ? { clinicalNotes: input.clinicalNotes } : {}),
        ...(input.followUpDate ? { followUpDate: input.followUpDate } : {}),
        ...(input.referencedReportIds?.length
          ? { referencedReportIds: input.referencedReportIds }
          : {}),
      },
      undefined,
      removals
    );

    const versionItem: PrescriptionVersionRecord = {
      PK: `APPT#${input.appointmentId}`,
      SK: `PRESCRIPTION_VER#${input.prescriptionId}#${padVersion(nextVersion)}`,
      entityKind: "PRESCRIPTION_VERSION",
      version: nextVersion,
      prescriptionId: input.prescriptionId,
      appointmentId: input.appointmentId,
      patientId: input.patientId,
      doctorId: input.doctorId,
      prescribedDate: input.prescribedDate,
      medicines: input.medicines,
      ...(input.diagnosisSummary ? { diagnosisSummary: input.diagnosisSummary } : {}),
      ...(input.clinicalNotes ? { clinicalNotes: input.clinicalNotes } : {}),
      ...(input.followUpDate ? { followUpDate: input.followUpDate } : {}),
      ...(input.referencedReportIds?.length
        ? { referencedReportIds: input.referencedReportIds }
        : {}),
      authorDoctorId: input.doctorId,
      authorUserId: input.userId,
      amendmentReason: input.amendmentReason,
      createdAt: input.nowIso,
    };

    const { operation: auditOp } = this.audits.buildRecordOperation({
      actorId: input.userId,
      actorRole: "DOCTOR",
      action: "PRESCRIPTION_AMENDED",
      entityType: "PRESCRIPTION",
      entityId: input.prescriptionId,
      before: {
        version: input.expectedVersion,
      },
      after: {
        appointmentId: input.appointmentId,
        prescriptionId: input.prescriptionId,
        version: nextVersion,
        previousVersion: input.expectedVersion,
        medicineCount: input.medicines.length,
        prescribedDate: input.prescribedDate,
        referencedReportCount: input.referencedReportIds?.length ?? 0,
      },
      ipAddress: input.auditContext.ipAddress,
      requestId: input.auditContext.requestId,
      now: new Date(input.nowIso),
    });

    return [
      {
        conditionCheck: {
          key: { PK: `APPT#${input.appointmentId}`, SK: "META" },
          conditionExpression: "#st = :confirmed AND #doc = :doctorId",
          expressionAttributeNames: {
            "#st": "status",
            "#doc": "doctorId",
          },
          expressionAttributeValues: {
            ":confirmed": "CONFIRMED",
            ":doctorId": input.doctorId,
          },
        },
      },
      {
        conditionCheck: {
          key: { PK: `DOCTOR#${input.doctorId}`, SK: "PROFILE" },
          conditionExpression: "#ap = :approved",
          expressionAttributeNames: {
            "#ap": "approvalStatus",
          },
          expressionAttributeValues: {
            ":approved": "APPROVED",
          },
        },
      },
      {
        update: {
          key: {
            PK: `APPT#${input.appointmentId}`,
            SK: `PRESCRIPTION#${input.prescriptionId}`,
          },
          updateExpression: updateExpr.updateExpression,
          conditionExpression:
            "#condVer = :condVer AND #condDoc = :condDoc AND #condAppt = :condAppt",
          expressionAttributeNames: {
            ...updateExpr.expressionAttributeNames,
            "#condVer": "currentVersion",
            "#condDoc": "doctorId",
            "#condAppt": "appointmentId",
          },
          expressionAttributeValues: {
            ...updateExpr.expressionAttributeValues,
            ":condVer": input.expectedVersion,
            ":condDoc": input.doctorId,
            ":condAppt": input.appointmentId,
          },
        },
      },
      {
        put: {
          item: versionItem,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
      auditOp,
      ...(input.outboxEvent ? [buildNotificationOutboxPutOp(input.outboxEvent)] : []),
    ];
  }

  async amendWithTransaction(
    input: AmendPrescriptionTxInput
  ): Promise<PrescriptionHeadRecord> {
    const ops = this.buildAmendTransactionOps(input);
    await this.db.transactWrite(ops);
    const updated = await this.getById(input.appointmentId, input.prescriptionId);
    if (!updated) {
      throw new Error("Amended prescription not found after commit");
    }
    return updated;
  }

  async getById(
    appointmentId: string,
    prescriptionId: string
  ): Promise<PrescriptionHeadRecord | null> {
    return this.db.get<PrescriptionHeadRecord>({
      PK: `APPT#${appointmentId}`,
      SK: `PRESCRIPTION#${prescriptionId}`,
    });
  }

  async listByAppointment(params: {
    appointmentId: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: PrescriptionHeadRecord[]; nextCursor?: string }> {
    const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const res = await queryWithFilterPagination<PrescriptionHeadRecord>(this.db, {
      keyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      expressionAttributeValues: {
        ":pk": `APPT#${params.appointmentId}`,
        ":prefix": "PRESCRIPTION#",
      },
      scanIndexForward: false,
      limit,
      cursor: params.cursor,
    });
    return {
      items: res.items,
      ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
    };
  }

  async listVersions(params: {
    appointmentId: string;
    prescriptionId: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: PrescriptionVersionRecord[]; nextCursor?: string }> {
    const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const res = await queryWithFilterPagination<PrescriptionVersionRecord>(this.db, {
      keyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      expressionAttributeValues: {
        ":pk": `APPT#${params.appointmentId}`,
        ":prefix": `PRESCRIPTION_VER#${params.prescriptionId}#`,
      },
      scanIndexForward: false,
      limit,
      cursor: params.cursor,
    });
    return {
      items: res.items,
      ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
    };
  }

  private async listByRoleIndex(params: {
    indexName: "GSI1" | "GSI2";
    pkAttr: "GSI1PK" | "GSI2PK";
    skAttr: "GSI1SK" | "GSI2SK";
    pkValue: string;
    fromDate?: string;
    toDate?: string;
    query?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: PrescriptionHeadRecord[]; nextCursor?: string }> {
    const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const fromKey = `DATE#${params.fromDate ?? "0000-00-00"}#`;
    const toKey = `DATE#${params.toDate ?? "9999-99-99"}#~`;
    const trimmedQ = params.query?.trim().toLowerCase();

    const res = await queryWithFilterPagination<PrescriptionHeadRecord>(this.db, {
      indexName: params.indexName,
      keyConditionExpression: `${params.pkAttr} = :pk AND ${params.skAttr} BETWEEN :from AND :to`,
      ...(trimmedQ ? { filterExpression: "contains(#search, :q)" } : {}),
      ...(trimmedQ ? { expressionAttributeNames: { "#search": "searchText" } } : {}),
      expressionAttributeValues: {
        ":pk": params.pkValue,
        ":from": fromKey,
        ":to": toKey,
        ...(trimmedQ ? { ":q": trimmedQ } : {}),
      },
      scanIndexForward: false,
      limit,
      cursor: params.cursor,
    });

    return {
      items: res.items,
      ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
    };
  }

  async listByPatientGsi(params: {
    patientId: string;
    fromDate?: string;
    toDate?: string;
    query?: string;
    limit?: number;
    cursor?: string;
  }) {
    return this.listByRoleIndex({
      indexName: "GSI1",
      pkAttr: "GSI1PK",
      skAttr: "GSI1SK",
      pkValue: `PATIENT_RX#${params.patientId}`,
      fromDate: params.fromDate,
      toDate: params.toDate,
      query: params.query,
      limit: params.limit,
      cursor: params.cursor,
    });
  }

  async listByDoctorGsi(params: {
    doctorId: string;
    fromDate?: string;
    toDate?: string;
    query?: string;
    limit?: number;
    cursor?: string;
  }) {
    return this.listByRoleIndex({
      indexName: "GSI2",
      pkAttr: "GSI2PK",
      skAttr: "GSI2SK",
      pkValue: `DOCTOR_RX#${params.doctorId}`,
      fromDate: params.fromDate,
      toDate: params.toDate,
      query: params.query,
      limit: params.limit,
      cursor: params.cursor,
    });
  }
}
