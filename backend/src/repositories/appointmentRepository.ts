import {
  queryWithFilterPagination,
  type DynamoDbAdapter,
  type DynamoItem,
  type TransactOperation,
} from "./dynamoAdapter.js";
import type { DoctorRepository } from "./doctorRepository.js";
import {
  buildNotificationOutboxPutOp,
  type NotificationOutboxEventInput,
} from "./notificationRepository.js";
import {
  AppError,
  type AppointmentStatus,
  type PaymentStatus,
} from "../types/common.js";

export interface AppointmentRecord extends DynamoItem {
  appointmentId: string;
  patientId: string;
  patientName: string;
  doctorId: string;
  doctorName: string;
  specialty: string;
  date: string;
  startTime: string;
  endTime: string;
  reason: string;
  status: AppointmentStatus;
  paymentStatus: PaymentStatus;
  consultationFeeInr: number;
  slotVersion: number;
  version: number;
  searchText: string;
  statusReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DoctorAppointmentIndexRecord extends DynamoItem {
  appointmentId: string;
  patientId: string;
  patientName: string;
  doctorId: string;
  doctorName: string;
  specialty: string;
  date: string;
  startTime: string;
  endTime: string;
  status: AppointmentStatus;
  paymentStatus: PaymentStatus;
  searchText: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface StatusAppointmentIndexRecord extends DynamoItem {
  appointmentId: string;
  patientId: string;
  patientName: string;
  doctorId: string;
  doctorName: string;
  specialty: string;
  date: string;
  startTime: string;
  endTime: string;
  status: AppointmentStatus;
  paymentStatus: PaymentStatus;
  searchText: string;
  createdAt: string;
  updatedAt: string;
}

export interface DailyStatsRecord extends DynamoItem {
  bookedCount?: number;
  updatedAt?: string;
}

export interface StatusStatsRecord extends DynamoItem {
  count?: number;
  updatedAt?: string;
}

const ALL_APPOINTMENT_STATUSES: readonly AppointmentStatus[] = [
  "PENDING",
  "CONFIRMED",
  "REJECTED",
  "CANCELLED",
  "COMPLETED",
];

export class AppointmentRepository {
  constructor(
    private readonly db: DynamoDbAdapter,
    private readonly doctors: DoctorRepository
  ) {}

  async getById(appointmentId: string): Promise<AppointmentRecord | null> {
    return this.db.get<AppointmentRecord>({
      PK: `APPT#${appointmentId}`,
      SK: "META",
    });
  }

  buildIndexRecords(appt: AppointmentRecord): {
    doctorIndex: DoctorAppointmentIndexRecord;
    statusIndex: StatusAppointmentIndexRecord;
  } {
    const doctorIndex: DoctorAppointmentIndexRecord = {
      PK: `DOCTOR#${appt.doctorId}`,
      SK: `APPT#${appt.date}#${appt.appointmentId}`,
      entityKind: "DOCTOR_APPT_INDEX",
      appointmentId: appt.appointmentId,
      patientId: appt.patientId,
      patientName: appt.patientName,
      doctorId: appt.doctorId,
      doctorName: appt.doctorName,
      specialty: appt.specialty,
      date: appt.date,
      startTime: appt.startTime,
      endTime: appt.endTime,
      status: appt.status,
      paymentStatus: appt.paymentStatus,
      searchText: appt.searchText,
      version: appt.version,
      createdAt: appt.createdAt,
      updatedAt: appt.updatedAt,
    };

    const statusIndex: StatusAppointmentIndexRecord = {
      PK: `APPT_STATUS#${appt.status}`,
      SK: `DATE#${appt.date}#${appt.appointmentId}`,
      entityKind: "STATUS_APPT_INDEX",
      appointmentId: appt.appointmentId,
      patientId: appt.patientId,
      patientName: appt.patientName,
      doctorId: appt.doctorId,
      doctorName: appt.doctorName,
      specialty: appt.specialty,
      date: appt.date,
      startTime: appt.startTime,
      endTime: appt.endTime,
      status: appt.status,
      paymentStatus: appt.paymentStatus,
      searchText: appt.searchText,
      createdAt: appt.createdAt,
      updatedAt: appt.updatedAt,
    };

    return { doctorIndex, statusIndex };
  }

  buildBookTransactionOps(params: {
    appointment: AppointmentRecord;
    expectedSlotVersion: number;
    expectedScheduleVersion: number | null;
    outboxEvent?: NotificationOutboxEventInput;
  }): TransactOperation[] {
    const { appointment } = params;
    const { doctorIndex, statusIndex } = this.buildIndexRecords(appointment);

    const ops: TransactOperation[] = [
      this.doctors.buildScheduleLockOp({
        doctorId: appointment.doctorId,
        date: appointment.date,
        expectedScheduleVersion: params.expectedScheduleVersion,
        nowIso: appointment.createdAt,
      }),
      this.doctors.buildReserveSlotTransactionOp({
        doctorId: appointment.doctorId,
        date: appointment.date,
        startTime: appointment.startTime,
        appointmentId: appointment.appointmentId,
        expectedVersion: params.expectedSlotVersion,
        nowIso: appointment.createdAt,
      }),
      {
        put: {
          item: appointment,
          conditionExpression: "attribute_not_exists(PK)",
        },
      },
      {
        put: {
          item: doctorIndex,
          conditionExpression: "attribute_not_exists(PK)",
        },
      },
      {
        put: {
          item: statusIndex,
          conditionExpression: "attribute_not_exists(PK)",
        },
      },
      {
        update: {
          key: { PK: "STATS#DAILY", SK: `DATE#${appointment.date}` },
          updateExpression: "SET #upd = :upd ADD #bc :one",
          expressionAttributeNames: { "#upd": "updatedAt", "#bc": "bookedCount" },
          expressionAttributeValues: { ":upd": appointment.createdAt, ":one": 1 },
        },
      },
      {
        update: {
          key: { PK: "STATS#STATUS", SK: `STATUS#${appointment.status}` },
          updateExpression: "SET #upd = :upd ADD #cnt :one",
          expressionAttributeNames: { "#upd": "updatedAt", "#cnt": "count" },
          expressionAttributeValues: { ":upd": appointment.createdAt, ":one": 1 },
        },
      },
    ];
    if (params.outboxEvent) {
      ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
    }
    return ops;
  }

  async bookAppointmentTransaction(params: {
    appointment: AppointmentRecord;
    expectedSlotVersion: number;
    expectedScheduleVersion: number | null;
    outboxEvent?: NotificationOutboxEventInput;
  }): Promise<void> {
    const ops = this.buildBookTransactionOps(params);
    await this.db.transactWrite(ops);
  }

  buildTransitionTransactionOps(params: {
    current: AppointmentRecord;
    nextStatus: AppointmentStatus;
    statusReason?: string;
    nowIso: string;
    releaseSlot?: {
      expectedSlotVersion: number;
      expectedScheduleVersion: number | null;
    };
    outboxEvent?: NotificationOutboxEventInput;
  }): TransactOperation[] {
    if (params.current.status === params.nextStatus) {
      throw new AppError(409, "CONFLICT", "Appointment is already in target status");
    }

    const updatedAppointment: AppointmentRecord = {
      ...params.current,
      status: params.nextStatus,
      version: params.current.version + 1,
      updatedAt: params.nowIso,
      ...(params.statusReason ? { statusReason: params.statusReason } : {}),
    };
    const { statusIndex: nextStatusIndex } = this.buildIndexRecords(updatedAppointment);

    const ops: TransactOperation[] = [];

    if (params.releaseSlot) {
      ops.push(
        this.doctors.buildScheduleLockOp({
          doctorId: params.current.doctorId,
          date: params.current.date,
          expectedScheduleVersion: params.releaseSlot.expectedScheduleVersion,
          nowIso: params.nowIso,
        }),
        this.doctors.buildReleaseSlotTransactionOp({
          doctorId: params.current.doctorId,
          date: params.current.date,
          startTime: params.current.startTime,
          appointmentId: params.current.appointmentId,
          expectedVersion: params.releaseSlot.expectedSlotVersion,
          nowIso: params.nowIso,
        })
      );
    }

    // Note: Daily creation counters (STATS#DAILY) represent creation volume and are never mutated here.
    ops.push(
      {
        update: {
          key: { PK: `APPT#${params.current.appointmentId}`, SK: "META" },
          updateExpression: params.statusReason
            ? "SET #st = :nextSt, #ver = :nextVer, #upd = :upd, #sr = :sr"
            : "SET #st = :nextSt, #ver = :nextVer, #upd = :upd",
          conditionExpression: "#st = :expectedSt AND #ver = :expectedVer",
          expressionAttributeNames: {
            "#st": "status",
            "#ver": "version",
            "#upd": "updatedAt",
            ...(params.statusReason ? { "#sr": "statusReason" } : {}),
          },
          expressionAttributeValues: {
            ":nextSt": params.nextStatus,
            ":nextVer": params.current.version + 1,
            ":upd": params.nowIso,
            ":expectedSt": params.current.status,
            ":expectedVer": params.current.version,
            ...(params.statusReason ? { ":sr": params.statusReason } : {}),
          },
        },
      },
      {
        update: {
          key: {
            PK: `DOCTOR#${params.current.doctorId}`,
            SK: `APPT#${params.current.date}#${params.current.appointmentId}`,
          },
          updateExpression: "SET #st = :nextSt, #ver = :nextVer, #upd = :upd",
          conditionExpression: "attribute_exists(PK)",
          expressionAttributeNames: {
            "#st": "status",
            "#ver": "version",
            "#upd": "updatedAt",
          },
          expressionAttributeValues: {
            ":nextSt": params.nextStatus,
            ":nextVer": params.current.version + 1,
            ":upd": params.nowIso,
          },
        },
      },
      {
        delete: {
          key: {
            PK: `APPT_STATUS#${params.current.status}`,
            SK: `DATE#${params.current.date}#${params.current.appointmentId}`,
          },
          conditionExpression: "attribute_exists(PK)",
        },
      },
      {
        put: {
          item: nextStatusIndex,
          conditionExpression: "attribute_not_exists(PK)",
        },
      },
      {
        update: {
          key: { PK: "STATS#STATUS", SK: `STATUS#${params.current.status}` },
          updateExpression: "SET #upd = :upd ADD #cnt :negOne",
          expressionAttributeNames: { "#upd": "updatedAt", "#cnt": "count" },
          expressionAttributeValues: { ":upd": params.nowIso, ":negOne": -1 },
        },
      },
      {
        update: {
          key: { PK: "STATS#STATUS", SK: `STATUS#${params.nextStatus}` },
          updateExpression: "SET #upd = :upd ADD #cnt :one",
          expressionAttributeNames: { "#upd": "updatedAt", "#cnt": "count" },
          expressionAttributeValues: { ":upd": params.nowIso, ":one": 1 },
        },
      }
    );

    if (params.outboxEvent) {
      ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
    }

    return ops;
  }

  async transitionStatusTransaction(params: {
    current: AppointmentRecord;
    nextStatus: AppointmentStatus;
    statusReason?: string;
    nowIso: string;
    releaseSlot?: {
      expectedSlotVersion: number;
      expectedScheduleVersion: number | null;
    };
    outboxEvent?: NotificationOutboxEventInput;
  }): Promise<AppointmentRecord> {
    const ops = this.buildTransitionTransactionOps(params);
    await this.db.transactWrite(ops);
    return (await this.getById(params.current.appointmentId))!;
  }

  async listAppointments(params: {
    scope:
      | { kind: "PATIENT"; patientId: string }
      | { kind: "DOCTOR"; doctorId: string }
      | { kind: "ADMIN" };
    status?: AppointmentStatus;
    query?: string;
    fromDate?: string;
    toDate?: string;
    limit?: number;
    cursor?: string;
    maxPages?: number;
  }): Promise<{
    items: Array<
      AppointmentRecord | DoctorAppointmentIndexRecord | StatusAppointmentIndexRecord
    >;
    nextCursor?: string;
    hasMore: boolean;
    pageBudgetExhausted: boolean;
  }> {
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const filterClauses: string[] = [];

    if (params.query) {
      names["#search"] = "searchText";
      values[":q"] = params.query.trim().toLowerCase();
      filterClauses.push("contains(#search, :q)");
    }

    const fromBound = params.fromDate ?? "0000-01-01";
    const toBound = params.toDate ?? "9999-12-31";
    const hasDateFilter = Boolean(params.fromDate || params.toDate);

    if (params.scope.kind === "PATIENT") {
      values[":pk"] = `PATIENT#${params.scope.patientId}`;
      let keyConditionExpression = "GSI2PK = :pk";
      if (hasDateFilter) {
        values[":fromSk"] = `DATE#${fromBound}#`;
        values[":toSk"] = `DATE#${toBound}#~`;
        keyConditionExpression += " AND GSI2SK BETWEEN :fromSk AND :toSk";
      }
      if (params.status) {
        names["#st"] = "status";
        values[":st"] = params.status;
        filterClauses.push("#st = :st");
      }

      return queryWithFilterPagination<AppointmentRecord>(this.db, {
        indexName: "GSI2",
        keyConditionExpression,
        ...(filterClauses.length > 0
          ? { filterExpression: filterClauses.join(" AND "), expressionAttributeNames: names }
          : {}),
        expressionAttributeValues: values,
        limit,
        cursor: params.cursor,
        scanIndexForward: false,
        maxPages: params.maxPages,
      });
    }

    if (params.scope.kind === "DOCTOR") {
      values[":pk"] = `DOCTOR#${params.scope.doctorId}`;
      let keyConditionExpression = "PK = :pk";
      if (hasDateFilter) {
        values[":fromSk"] = `APPT#${fromBound}#`;
        values[":toSk"] = `APPT#${toBound}#~`;
        keyConditionExpression += " AND SK BETWEEN :fromSk AND :toSk";
      } else {
        values[":prefix"] = "APPT#";
        keyConditionExpression += " AND begins_with(SK, :prefix)";
      }
      if (params.status) {
        names["#st"] = "status";
        values[":st"] = params.status;
        filterClauses.push("#st = :st");
      }

      return queryWithFilterPagination<DoctorAppointmentIndexRecord>(this.db, {
        keyConditionExpression,
        ...(filterClauses.length > 0
          ? { filterExpression: filterClauses.join(" AND "), expressionAttributeNames: names }
          : {}),
        expressionAttributeValues: values,
        limit,
        cursor: params.cursor,
        scanIndexForward: false,
        maxPages: params.maxPages,
      });
    }

    // ADMIN scope: use dedicated strongly consistent APPT_STATUS#<status> when status is selected;
    // otherwise query GSI1PK = APPTS#ALL (eventually consistent global list).
    if (params.status) {
      values[":pk"] = `APPT_STATUS#${params.status}`;
      let keyConditionExpression = "PK = :pk";
      if (hasDateFilter) {
        values[":fromSk"] = `DATE#${fromBound}#`;
        values[":toSk"] = `DATE#${toBound}#~`;
        keyConditionExpression += " AND SK BETWEEN :fromSk AND :toSk";
      }

      return queryWithFilterPagination<StatusAppointmentIndexRecord>(this.db, {
        keyConditionExpression,
        ...(filterClauses.length > 0
          ? { filterExpression: filterClauses.join(" AND "), expressionAttributeNames: names }
          : {}),
        expressionAttributeValues: values,
        limit,
        cursor: params.cursor,
        scanIndexForward: false,
        maxPages: params.maxPages,
      });
    }

    values[":pk"] = "APPTS#ALL";
    let keyConditionExpression = "GSI1PK = :pk";
    if (hasDateFilter) {
      values[":fromSk"] = `DATE#${fromBound}#`;
      values[":toSk"] = `DATE#${toBound}#~`;
      keyConditionExpression += " AND GSI1SK BETWEEN :fromSk AND :toSk";
    }

    return queryWithFilterPagination<AppointmentRecord>(this.db, {
      indexName: "GSI1",
      keyConditionExpression,
      ...(filterClauses.length > 0
        ? { filterExpression: filterClauses.join(" AND "), expressionAttributeNames: names }
        : {}),
      expressionAttributeValues: values,
      limit,
      cursor: params.cursor,
      scanIndexForward: false,
      maxPages: params.maxPages,
    });
  }

  async getDashboardCounters(params: {
    startDate: string;
    endDate: string;
  }): Promise<{
    dailyByDate: Record<string, number>;
    statusCounts: Record<AppointmentStatus, number>;
  }> {
    const dailyByDate: Record<string, number> = {};
    let dailyCursor: Record<string, unknown> | undefined;
    for (let page = 0; page < 10; page += 1) {
      const res = await this.db.query<DailyStatsRecord>({
        keyConditionExpression: "PK = :pk AND SK BETWEEN :fromSk AND :toSk",
        expressionAttributeValues: {
          ":pk": "STATS#DAILY",
          ":fromSk": `DATE#${params.startDate}`,
          ":toSk": `DATE#${params.endDate}`,
        },
        scanIndexForward: true,
        exclusiveStartKey: dailyCursor,
      });
      for (const item of res.items) {
        if (typeof item.SK === "string" && item.SK.startsWith("DATE#")) {
          const dateKey = item.SK.slice("DATE#".length);
          const count = typeof item.bookedCount === "number" ? item.bookedCount : 0;
          dailyByDate[dateKey] = Math.max(0, count);
        }
      }
      dailyCursor = res.lastEvaluatedKey;
      if (!dailyCursor) break;
    }

    const statusCounts: Record<AppointmentStatus, number> = {
      PENDING: 0,
      CONFIRMED: 0,
      REJECTED: 0,
      CANCELLED: 0,
      COMPLETED: 0,
    };
    let statusCursor: Record<string, unknown> | undefined;
    for (let page = 0; page < 5; page += 1) {
      const res = await this.db.query<StatusStatsRecord>({
        keyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        expressionAttributeValues: {
          ":pk": "STATS#STATUS",
          ":prefix": "STATUS#",
        },
        scanIndexForward: true,
        exclusiveStartKey: statusCursor,
      });
      for (const item of res.items) {
        if (typeof item.SK === "string" && item.SK.startsWith("STATUS#")) {
          const statusKey = item.SK.slice("STATUS#".length) as AppointmentStatus;
          if ((ALL_APPOINTMENT_STATUSES as readonly string[]).includes(statusKey)) {
            const rawCount = typeof item.count === "number" ? item.count : 0;
            statusCounts[statusKey] = Math.max(0, rawCount);
          }
        }
      }
      statusCursor = res.lastEvaluatedKey;
      if (!statusCursor) break;
    }

    return {
      dailyByDate,
      statusCounts,
    };
  }
}
