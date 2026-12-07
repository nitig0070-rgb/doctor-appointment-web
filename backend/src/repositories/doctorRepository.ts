import { randomUUID } from "node:crypto";
import {
  buildSafeUpdateExpression,
  queryWithFilterPagination,
  type DynamoDbAdapter,
  type DynamoItem,
  type TransactOperation,
} from "./dynamoAdapter.js";
import {
  buildNotificationOutboxPutOp,
  type NotificationOutboxEventInput,
} from "./notificationRepository.js";
import type { AccountApprovalStatus, UserAccountStatus } from "./userRepository.js";

export type SlotStatus = "AVAILABLE" | "BOOKED" | "BLOCKED";

export interface DoctorProfileRecord extends DynamoItem {
  doctorId: string;
  userId: string;
  name: string;
  nameLower: string;
  email: string;
  specialty: string;
  specialtyLower: string;
  qualifications: string;
  experienceYears: number;
  consultationFeeInr: number;
  approvalStatus: "PENDING_APPROVAL" | "APPROVED" | "SUSPENDED" | "REJECTED";
  searchText: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DoctorSlotRecord extends DynamoItem {
  slotId: string;
  doctorId: string;
  date: string;
  startTime: string;
  endTime: string;
  startMinutes: number;
  endMinutes: number;
  durationMinutes: number;
  timezone: string;
  status: SlotStatus;
  appointmentId?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduleLockRecord extends DynamoItem {
  doctorId: string;
  date: string;
  scheduleVersion: number;
  updatedAt: string;
}

export interface CognitoSyncTaskRecord extends DynamoItem {
  taskId: string;
  doctorId: string;
  userId: string;
  email: string;
  desiredAction: "ADD_DOCTOR_GROUP" | "REMOVE_DOCTOR_GROUP" | "GLOBAL_SIGN_OUT";
  status: "PENDING" | "RESOLVED" | "FAILED";
  attempts: number;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export class DoctorRepository {
  constructor(private readonly db: DynamoDbAdapter) {}

  async onboardDoctorTransaction(input: {
    userId: string;
    doctorId: string;
    name: string;
    email: string;
    specialty: string;
    qualifications: string;
    experienceYears: number;
    consultationFeeInr: number;
    nowIso: string;
    status?: UserAccountStatus;
    emailVerified?: boolean;
  }): Promise<DoctorProfileRecord> {
    const emailLower = input.email.trim().toLowerCase();
    const nameLower = input.name.trim().toLowerCase();
    const specLower = input.specialty.trim().toLowerCase();

    const doctorItem: DoctorProfileRecord = {
      PK: `DOCTOR#${input.doctorId}`,
      SK: "PROFILE",
      GSI1PK: "DOCTORS",
      GSI1SK: `SPEC#${specLower}#${nameLower}#${input.doctorId}`,
      GSI2PK: `DOCTOR_USER#${input.userId}`,
      GSI2SK: "PROFILE",
      entityKind: "DOCTOR_PROFILE",
      doctorId: input.doctorId,
      userId: input.userId,
      name: input.name.trim(),
      nameLower,
      email: emailLower,
      specialty: input.specialty.trim(),
      specialtyLower: specLower,
      qualifications: input.qualifications.trim(),
      experienceYears: input.experienceYears,
      consultationFeeInr: input.consultationFeeInr,
      approvalStatus: "PENDING_APPROVAL",
      searchText: `${nameLower} ${specLower} ${input.qualifications.toLowerCase()}`,
      version: 1,
      createdAt: input.nowIso,
      updatedAt: input.nowIso,
    };

    const userItem: DynamoItem = {
      PK: `USER#${input.userId}`,
      SK: "PROFILE",
      GSI1PK: "USERS#DOCTOR",
      GSI1SK: `NAME#${nameLower}#${input.userId}`,
      GSI2PK: `EMAIL#${emailLower}`,
      GSI2SK: "PROFILE",
      entityKind: "USER_PROFILE",
      userId: input.userId,
      name: input.name.trim(),
      email: emailLower,
      role: "DOCTOR",
      status: input.status ?? "CONFIRMED",
      emailVerified: input.emailVerified ?? true,
      approvalStatus: "PENDING_APPROVAL",
      doctorId: input.doctorId,
      createdAt: input.nowIso,
      updatedAt: input.nowIso,
    };

    await this.db.transactWrite([
      {
        put: {
          item: userItem,
          conditionExpression: "attribute_not_exists(PK)",
        },
      },
      {
        put: {
          item: doctorItem,
          conditionExpression: "attribute_not_exists(PK)",
        },
      },
    ]);

    return doctorItem;
  }

  async getDoctorById(doctorId: string): Promise<DoctorProfileRecord | null> {
    return this.db.get<DoctorProfileRecord>({
      PK: `DOCTOR#${doctorId}`,
      SK: "PROFILE",
    });
  }

  async getDoctorByUserId(userId: string): Promise<DoctorProfileRecord | null> {
    const res = await this.db.query<DoctorProfileRecord>({
      indexName: "GSI2",
      keyConditionExpression: "GSI2PK = :pk AND GSI2SK = :sk",
      expressionAttributeValues: {
        ":pk": `DOCTOR_USER#${userId}`,
        ":sk": "PROFILE",
      },
      limit: 1,
    });
    return res.items[0] ?? null;
  }

  async listDoctors(params: {
    onlyApproved: boolean;
    statusFilter?: AccountApprovalStatus;
    specialty?: string;
    query?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: DoctorProfileRecord[]; nextCursor?: string }> {
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);

    const names: Record<string, string> = {};
    const values: Record<string, unknown> = { ":pk": "DOCTORS" };
    const filterClauses: string[] = [];

    if (params.onlyApproved) {
      names["#ap"] = "approvalStatus";
      values[":approved"] = "APPROVED";
      filterClauses.push("#ap = :approved");
    } else if (params.statusFilter) {
      names["#ap"] = "approvalStatus";
      values[":statusFilter"] = params.statusFilter;
      filterClauses.push("#ap = :statusFilter");
    }

    if (params.specialty) {
      names["#sp"] = "specialtyLower";
      values[":spec"] = params.specialty.trim().toLowerCase();
      filterClauses.push("contains(#sp, :spec)");
    }

    if (params.query) {
      names["#st"] = "searchText";
      values[":q"] = params.query.trim().toLowerCase();
      filterClauses.push("contains(#st, :q)");
    }

    const res = await queryWithFilterPagination<DoctorProfileRecord>(this.db, {
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk",
      ...(filterClauses.length > 0
        ? {
            filterExpression: filterClauses.join(" AND "),
            expressionAttributeNames: names,
          }
        : {}),
      expressionAttributeValues: values,
      limit,
      cursor: params.cursor,
    });

    return {
      items: res.items,
      nextCursor: res.nextCursor,
    };
  }

  async updateApprovalTransaction(params: {
    doctorId: string;
    userId: string;
    approvalStatus: "APPROVED" | "SUSPENDED" | "REJECTED";
    expectedVersion: number;
    nowIso: string;
    outboxEvent?: NotificationOutboxEventInput;
  }): Promise<void> {
    const ops: TransactOperation[] = [
      {
        update: {
          key: { PK: `DOCTOR#${params.doctorId}`, SK: "PROFILE" },
          updateExpression:
            "SET #ap = :ap, #ver = :nextVer, #upd = :upd",
          conditionExpression: "#ver = :expectedVer",
          expressionAttributeNames: {
            "#ap": "approvalStatus",
            "#ver": "version",
            "#upd": "updatedAt",
          },
          expressionAttributeValues: {
            ":ap": params.approvalStatus,
            ":nextVer": params.expectedVersion + 1,
            ":expectedVer": params.expectedVersion,
            ":upd": params.nowIso,
          },
        },
      },
      {
        update: {
          key: { PK: `USER#${params.userId}`, SK: "PROFILE" },
          updateExpression: "SET #ap = :ap, #upd = :upd",
          conditionExpression: "attribute_exists(PK)",
          expressionAttributeNames: {
            "#ap": "approvalStatus",
            "#upd": "updatedAt",
          },
          expressionAttributeValues: {
            ":ap": params.approvalStatus,
            ":upd": params.nowIso,
          },
        },
      },
    ];
    if (params.outboxEvent) {
      ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
    }
    await this.db.transactWrite(ops);
  }

  async updateDoctorProfileTransaction(params: {
    doctorId: string;
    userId: string;
    name: string;
    specialty: string;
    qualifications: string;
    experienceYears: number;
    consultationFeeInr: number;
    expectedVersion: number;
    nowIso: string;
  }): Promise<void> {
    const cleanName = params.name.trim();
    const cleanSpecialty = params.specialty.trim();
    const cleanQualifications = params.qualifications.trim();
    const nameLower = cleanName.toLowerCase();
    const specLower = cleanSpecialty.toLowerCase();
    const searchText = `${nameLower} ${specLower} ${cleanQualifications.toLowerCase()}`;

    await this.db.transactWrite([
      {
        update: {
          key: { PK: `DOCTOR#${params.doctorId}`, SK: "PROFILE" },
          updateExpression:
            "SET #nm = :nm, #nml = :nml, #sp = :sp, #spl = :spl, #ql = :ql, #exp = :exp, #fee = :fee, #st = :st, #g1s = :g1s, #ver = :nextVer, #upd = :upd",
          conditionExpression: "#ver = :expectedVer",
          expressionAttributeNames: {
            "#nm": "name",
            "#nml": "nameLower",
            "#sp": "specialty",
            "#spl": "specialtyLower",
            "#ql": "qualifications",
            "#exp": "experienceYears",
            "#fee": "consultationFeeInr",
            "#st": "searchText",
            "#g1s": "GSI1SK",
            "#ver": "version",
            "#upd": "updatedAt",
          },
          expressionAttributeValues: {
            ":nm": cleanName,
            ":nml": nameLower,
            ":sp": cleanSpecialty,
            ":spl": specLower,
            ":ql": cleanQualifications,
            ":exp": params.experienceYears,
            ":fee": params.consultationFeeInr,
            ":st": searchText,
            ":g1s": `SPEC#${specLower}#${nameLower}#${params.doctorId}`,
            ":nextVer": params.expectedVersion + 1,
            ":expectedVer": params.expectedVersion,
            ":upd": params.nowIso,
          },
        },
      },
      {
        update: {
          key: { PK: `USER#${params.userId}`, SK: "PROFILE" },
          updateExpression: "SET #nm = :nm, #g1s = :g1s, #upd = :upd",
          conditionExpression: "attribute_exists(PK)",
          expressionAttributeNames: {
            "#nm": "name",
            "#g1s": "GSI1SK",
            "#upd": "updatedAt",
          },
          expressionAttributeValues: {
            ":nm": cleanName,
            ":g1s": `NAME#${nameLower}#${params.userId}`,
            ":upd": params.nowIso,
          },
        },
      },
    ]);
  }

  async promoteExistingUserToDoctorTransaction(input: {
    userId: string;
    doctorId: string;
    name: string;
    email: string;
    specialty: string;
    qualifications: string;
    experienceYears: number;
    consultationFeeInr: number;
    nowIso: string;
  }): Promise<DoctorProfileRecord> {
    const emailLower = input.email.trim().toLowerCase();
    const cleanName = input.name.trim();
    const nameLower = cleanName.toLowerCase();
    const cleanSpecialty = input.specialty.trim();
    const specLower = cleanSpecialty.toLowerCase();
    const cleanQualifications = input.qualifications.trim();

    const doctorItem: DoctorProfileRecord = {
      PK: `DOCTOR#${input.doctorId}`,
      SK: "PROFILE",
      GSI1PK: "DOCTORS",
      GSI1SK: `SPEC#${specLower}#${nameLower}#${input.doctorId}`,
      GSI2PK: `DOCTOR_USER#${input.userId}`,
      GSI2SK: "PROFILE",
      entityKind: "DOCTOR_PROFILE",
      doctorId: input.doctorId,
      userId: input.userId,
      name: cleanName,
      nameLower,
      email: emailLower,
      specialty: cleanSpecialty,
      specialtyLower: specLower,
      qualifications: cleanQualifications,
      experienceYears: input.experienceYears,
      consultationFeeInr: input.consultationFeeInr,
      approvalStatus: "APPROVED",
      searchText: `${nameLower} ${specLower} ${cleanQualifications.toLowerCase()}`,
      version: 1,
      createdAt: input.nowIso,
      updatedAt: input.nowIso,
    };

    await this.db.transactWrite([
      {
        update: {
          key: { PK: `USER#${input.userId}`, SK: "PROFILE" },
          updateExpression:
            "SET #rl = :rl, #g1p = :g1p, #g1s = :g1s, #ap = :ap, #did = :did, #upd = :upd",
          conditionExpression: "attribute_exists(PK)",
          expressionAttributeNames: {
            "#rl": "role",
            "#g1p": "GSI1PK",
            "#g1s": "GSI1SK",
            "#ap": "approvalStatus",
            "#did": "doctorId",
            "#upd": "updatedAt",
          },
          expressionAttributeValues: {
            ":rl": "DOCTOR",
            ":g1p": "USERS#DOCTOR",
            ":g1s": `NAME#${nameLower}#${input.userId}`,
            ":ap": "APPROVED",
            ":did": input.doctorId,
            ":upd": input.nowIso,
          },
        },
      },
      {
        put: {
          item: doctorItem,
          conditionExpression: "attribute_not_exists(PK)",
        },
      },
    ]);

    return doctorItem;
  }

  async savePendingCognitoSync(input: {
    doctorId: string;
    userId: string;
    email: string;
    desiredAction: "ADD_DOCTOR_GROUP" | "REMOVE_DOCTOR_GROUP" | "GLOBAL_SIGN_OUT";
    lastError: string;
    nowIso: string;
  }): Promise<CognitoSyncTaskRecord> {
    const taskId = randomUUID();
    const item: CognitoSyncTaskRecord = {
      PK: "COGNITO_SYNC#PENDING",
      SK: `TASK#${input.nowIso}#${taskId}`,
      taskId,
      doctorId: input.doctorId,
      userId: input.userId,
      email: input.email.trim().toLowerCase(),
      desiredAction: input.desiredAction,
      status: "PENDING",
      attempts: 1,
      lastError: input.lastError,
      createdAt: input.nowIso,
      updatedAt: input.nowIso,
    };
    await this.db.put({ item, conditionExpression: "attribute_not_exists(PK)" });
    return item;
  }

  async listPendingCognitoSyncs(): Promise<CognitoSyncTaskRecord[]> {
    const res = await this.db.query<CognitoSyncTaskRecord>({
      keyConditionExpression: "PK = :pk",
      filterExpression: "#st = :pending",
      expressionAttributeNames: { "#st": "status" },
      expressionAttributeValues: { ":pk": "COGNITO_SYNC#PENDING", ":pending": "PENDING" },
      limit: 50,
    });
    return res.items;
  }

  async updatePendingCognitoSync(params: {
    sk: string;
    status: "PENDING" | "RESOLVED" | "FAILED";
    attempts: number;
    lastError?: string;
    nowIso: string;
  }): Promise<void> {
    const expr = buildSafeUpdateExpression(
      {
        status: params.status,
        attempts: params.attempts,
        updatedAt: params.nowIso,
        ...(params.lastError !== undefined ? { lastError: params.lastError } : {}),
      },
      {},
      params.lastError === undefined ? ["lastError"] : []
    );
    await this.db.update({
      key: { PK: "COGNITO_SYNC#PENDING", SK: params.sk },
      updateExpression: expr.updateExpression,
      conditionExpression: "#stCond = :pendingCond",
      expressionAttributeNames: {
        ...expr.expressionAttributeNames,
        "#stCond": "status",
      },
      expressionAttributeValues: {
        ...expr.expressionAttributeValues,
        ":pendingCond": "PENDING",
      },
    });
  }

  async listSlotsForDoctorDate(doctorId: string, date: string): Promise<DoctorSlotRecord[]> {
    const res = await this.db.query<DoctorSlotRecord>({
      keyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      expressionAttributeValues: {
        ":pk": `DOCTOR#${doctorId}`,
        ":prefix": `SLOT#${date}#`,
      },
      scanIndexForward: true,
    });
    return res.items;
  }

  async getSlot(
    doctorId: string,
    date: string,
    startTime: string
  ): Promise<DoctorSlotRecord | null> {
    return this.db.get<DoctorSlotRecord>({
      PK: `DOCTOR#${doctorId}`,
      SK: `SLOT#${date}#${startTime}`,
    });
  }

  async getScheduleLock(
    doctorId: string,
    date: string
  ): Promise<ScheduleLockRecord | null> {
    return this.db.get<ScheduleLockRecord>({
      PK: `DOCTOR#${doctorId}`,
      SK: `SCHEDULE_LOCK#${date}`,
    });
  }

  buildScheduleLockOp(params: {
    doctorId: string;
    date: string;
    expectedScheduleVersion: number | null;
    nowIso: string;
  }): TransactOperation {
    return params.expectedScheduleVersion === null
      ? {
          put: {
            item: {
              PK: `DOCTOR#${params.doctorId}`,
              SK: `SCHEDULE_LOCK#${params.date}`,
              doctorId: params.doctorId,
              date: params.date,
              scheduleVersion: 1,
              updatedAt: params.nowIso,
            },
            conditionExpression: "attribute_not_exists(PK)",
          },
        }
      : {
          update: {
            key: {
              PK: `DOCTOR#${params.doctorId}`,
              SK: `SCHEDULE_LOCK#${params.date}`,
            },
            updateExpression: "SET #sv = :nextSv, #upd = :upd",
            conditionExpression: "#sv = :expectedSv",
            expressionAttributeNames: { "#sv": "scheduleVersion", "#upd": "updatedAt" },
            expressionAttributeValues: {
              ":nextSv": params.expectedScheduleVersion + 1,
              ":expectedSv": params.expectedScheduleVersion,
              ":upd": params.nowIso,
            },
          },
        };
  }

  async createSlotWithScheduleLock(params: {
    slot: DoctorSlotRecord;
    expectedScheduleVersion: number | null;
    nowIso: string;
  }): Promise<void> {
    const lockOp = this.buildScheduleLockOp({
      doctorId: params.slot.doctorId,
      date: params.slot.date,
      expectedScheduleVersion: params.expectedScheduleVersion,
      nowIso: params.nowIso,
    });

    await this.db.transactWrite([
      lockOp,
      {
        put: {
          item: params.slot,
          conditionExpression: "attribute_not_exists(PK)",
        },
      },
    ]);
  }

  async deleteSlotWithScheduleLock(params: {
    doctorId: string;
    date: string;
    startTime: string;
    expectedSlotVersion: number;
    expectedScheduleVersion: number | null;
    nowIso: string;
  }): Promise<void> {
    const lockOp = this.buildScheduleLockOp({
      doctorId: params.doctorId,
      date: params.date,
      expectedScheduleVersion: params.expectedScheduleVersion,
      nowIso: params.nowIso,
    });

    await this.db.transactWrite([
      lockOp,
      {
        delete: {
          key: {
            PK: `DOCTOR#${params.doctorId}`,
            SK: `SLOT#${params.date}#${params.startTime}`,
          },
          conditionExpression: "#st = :available AND #ver = :expectedSlotVer",
          expressionAttributeNames: { "#st": "status", "#ver": "version" },
          expressionAttributeValues: {
            ":available": "AVAILABLE",
            ":expectedSlotVer": params.expectedSlotVersion,
          },
        },
      },
    ]);
  }

  buildReserveSlotTransactionOp(params: {
    doctorId: string;
    date: string;
    startTime: string;
    appointmentId: string;
    expectedVersion: number;
    nowIso: string;
  }): TransactOperation {
    return {
      update: {
        key: {
          PK: `DOCTOR#${params.doctorId}`,
          SK: `SLOT#${params.date}#${params.startTime}`,
        },
        updateExpression:
          "SET #st = :booked, #appt = :apptId, #ver = :nextVer, #upd = :upd",
        conditionExpression: "#st = :available AND #ver = :expectedVer",
        expressionAttributeNames: {
          "#st": "status",
          "#appt": "appointmentId",
          "#ver": "version",
          "#upd": "updatedAt",
        },
        expressionAttributeValues: {
          ":booked": "BOOKED",
          ":available": "AVAILABLE",
          ":apptId": params.appointmentId,
          ":nextVer": params.expectedVersion + 1,
          ":expectedVer": params.expectedVersion,
          ":upd": params.nowIso,
        },
      },
    };
  }

  async reserveSlotAtomically(params: {
    doctorId: string;
    date: string;
    startTime: string;
    appointmentId: string;
    expectedVersion: number;
    expectedScheduleVersion?: number | null;
    nowIso: string;
  }): Promise<void> {
    const expectedScheduleVersion =
      params.expectedScheduleVersion !== undefined
        ? params.expectedScheduleVersion
        : (await this.getScheduleLock(params.doctorId, params.date))?.scheduleVersion ?? null;

    await this.db.transactWrite([
      this.buildScheduleLockOp({
        doctorId: params.doctorId,
        date: params.date,
        expectedScheduleVersion,
        nowIso: params.nowIso,
      }),
      this.buildReserveSlotTransactionOp(params),
    ]);
  }

  buildReleaseSlotTransactionOp(params: {
    doctorId: string;
    date: string;
    startTime: string;
    appointmentId: string;
    expectedVersion: number;
    nowIso: string;
  }): TransactOperation {
    return {
      update: {
        key: {
          PK: `DOCTOR#${params.doctorId}`,
          SK: `SLOT#${params.date}#${params.startTime}`,
        },
        updateExpression:
          "SET #st = :available, #ver = :nextVer, #upd = :upd REMOVE #appt",
        conditionExpression:
          "#st = :booked AND #appt = :apptId AND #ver = :expectedVer",
        expressionAttributeNames: {
          "#st": "status",
          "#appt": "appointmentId",
          "#ver": "version",
          "#upd": "updatedAt",
        },
        expressionAttributeValues: {
          ":available": "AVAILABLE",
          ":booked": "BOOKED",
          ":apptId": params.appointmentId,
          ":nextVer": params.expectedVersion + 1,
          ":expectedVer": params.expectedVersion,
          ":upd": params.nowIso,
        },
      },
    };
  }

  async releaseSlotAtomically(params: {
    doctorId: string;
    date: string;
    startTime: string;
    appointmentId: string;
    expectedVersion: number;
    expectedScheduleVersion?: number | null;
    nowIso: string;
  }): Promise<void> {
    const expectedScheduleVersion =
      params.expectedScheduleVersion !== undefined
        ? params.expectedScheduleVersion
        : (await this.getScheduleLock(params.doctorId, params.date))?.scheduleVersion ?? null;

    await this.db.transactWrite([
      this.buildScheduleLockOp({
        doctorId: params.doctorId,
        date: params.date,
        expectedScheduleVersion,
        nowIso: params.nowIso,
      }),
      this.buildReleaseSlotTransactionOp(params),
    ]);
  }
}
