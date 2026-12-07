import {
  buildSafeUpdateExpression,
  queryWithFilterPagination,
  type DynamoDbAdapter,
  type DynamoItem,
} from "./dynamoAdapter.js";
import { AppError, type UserRole } from "../types/common.js";

export type UserAccountStatus = "UNCONFIRMED" | "CONFIRMED";
export type AccountApprovalStatus =
  | "ACTIVE"
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "SUSPENDED"
  | "REJECTED";
export type OtpSessionState = "ACTIVE" | "VERIFYING" | "CONSUMED" | "LOCKED";

export interface SystemConfigValues {
  configId: "SYSTEM";
  clinicName: string;
  patientSelfRegistrationEnabled: boolean;
  doctorSelfRegistrationEnabled: boolean;
  defaultConsultationFeeInr: number;
  maxSlotDurationMinutes: number;
  maintenanceBanner: string;
  version: number;
}

export type SystemConfigRecord = DynamoItem &
  SystemConfigValues & {
    updatedAt: string;
    updatedByUserId?: string;
  };

export const DEFAULT_SYSTEM_CONFIG: SystemConfigValues = {
  configId: "SYSTEM",
  clinicName: "CarePortal Clinic",
  patientSelfRegistrationEnabled: true,
  doctorSelfRegistrationEnabled: true,
  defaultConsultationFeeInr: 500,
  maxSlotDurationMinutes: 120,
  maintenanceBanner: "",
  version: 0,
};

export interface UserProfileRecord extends DynamoItem {
  userId: string;
  name: string;
  email: string;
  role: UserRole;
  status: UserAccountStatus;
  emailVerified: boolean;
  approvalStatus: AccountApprovalStatus;
  doctorId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface OtpSessionRecord extends DynamoItem {
  challengeId: string;
  emailHash: string;
  encryptedSession: string;
  state: OtpSessionState;
  attempts: number;
  maxAttempts: number;
  expiresAt: number;
  ttl: number;
  createdAt: string;
}

export interface OtpCooldownRecord extends DynamoItem {
  emailHash: string;
  lastSentAt: number;
  ttl: number;
}

export class UserRepository {
  constructor(private readonly db: DynamoDbAdapter) {}

  async createUserProfile(input: {
    userId: string;
    name: string;
    email: string;
    role: UserRole;
    status: UserAccountStatus;
    emailVerified: boolean;
    approvalStatus: AccountApprovalStatus;
    doctorId?: string;
    now?: Date;
  }): Promise<UserProfileRecord> {
    const nowIso = (input.now ?? new Date()).toISOString();
    const emailLower = input.email.trim().toLowerCase();
    const nameLower = input.name.trim().toLowerCase();

    const item: UserProfileRecord = {
      PK: `USER#${input.userId}`,
      SK: "PROFILE",
      GSI1PK: `USERS#${input.role}`,
      GSI1SK: `NAME#${nameLower}#${input.userId}`,
      GSI2PK: `EMAIL#${emailLower}`,
      GSI2SK: "PROFILE",
      entityKind: "USER_PROFILE",
      userId: input.userId,
      name: input.name.trim(),
      email: emailLower,
      role: input.role,
      status: input.status,
      emailVerified: input.emailVerified,
      approvalStatus: input.approvalStatus,
      ...(input.doctorId ? { doctorId: input.doctorId } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await this.db.put({
      item,
      conditionExpression: "attribute_not_exists(PK)",
    });
    return item;
  }

  async getByUserId(userId: string): Promise<UserProfileRecord | null> {
    return this.db.get<UserProfileRecord>({
      PK: `USER#${userId}`,
      SK: "PROFILE",
    });
  }

  async getByEmail(email: string): Promise<UserProfileRecord | null> {
    const emailLower = email.trim().toLowerCase();
    const res = await this.db.query<UserProfileRecord>({
      indexName: "GSI2",
      keyConditionExpression: "GSI2PK = :pk AND GSI2SK = :sk",
      expressionAttributeValues: {
        ":pk": `EMAIL#${emailLower}`,
        ":sk": "PROFILE",
      },
      limit: 1,
    });
    return res.items[0] ?? null;
  }

  async listActiveAdminUserIds(limit = 25): Promise<string[]> {
    const res = await this.db.query<UserProfileRecord>({
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk",
      expressionAttributeValues: {
        ":pk": "USERS#ADMIN",
      },
      limit: Math.max(1, Math.min(limit, 50)),
    });
    const verifiedIds: string[] = [];
    for (const candidate of res.items) {
      const fresh = await this.getByUserId(candidate.userId);
      if (
        fresh &&
        fresh.role === "ADMIN" &&
        fresh.status === "CONFIRMED" &&
        fresh.approvalStatus === "ACTIVE"
      ) {
        verifiedIds.push(fresh.userId);
      }
    }
    return verifiedIds;
  }

  async markEmailConfirmed(userId: string, now = new Date()): Promise<UserProfileRecord | null> {
    const expr = buildSafeUpdateExpression({
      status: "CONFIRMED",
      emailVerified: true,
      updatedAt: now.toISOString(),
    });
    return this.db.update<UserProfileRecord>({
      key: { PK: `USER#${userId}`, SK: "PROFILE" },
      ...expr,
    });
  }

  async listUsersByRole(params: {
    role: UserRole;
    approvalStatus?: AccountApprovalStatus;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: UserProfileRecord[]; nextCursor?: string; hasMore: boolean }> {
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {
      ":pk": `USERS#${params.role}`,
    };
    const filterClauses: string[] = [];

    if (params.approvalStatus) {
      names["#ap"] = "approvalStatus";
      values[":ap"] = params.approvalStatus;
      filterClauses.push("#ap = :ap");
    }

    const res = await queryWithFilterPagination<UserProfileRecord>(this.db, {
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk",
      ...(filterClauses.length > 0
        ? {
            filterExpression: filterClauses.join(" AND "),
            expressionAttributeNames: names,
          }
        : {}),
      expressionAttributeValues: values,
      limit: Math.min(Math.max(params.limit ?? 20, 1), 50),
      cursor: params.cursor,
      scanIndexForward: true,
    });

    return {
      items: res.items,
      ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
      hasMore: res.hasMore,
    };
  }

  async updateUserApprovalStatus(params: {
    userId: string;
    approvalStatus: AccountApprovalStatus;
    nowIso: string;
  }): Promise<UserProfileRecord> {
    const updated = await this.db.update<UserProfileRecord>({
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
    });
    return updated!;
  }

  async updateUserRoleAndStatus(params: {
    userId: string;
    role: UserRole;
    name: string;
    approvalStatus: AccountApprovalStatus;
    doctorId?: string;
    clearDoctorId?: boolean;
    nowIso: string;
  }): Promise<UserProfileRecord> {
    const nameLower = params.name.trim().toLowerCase();
    const fields: Record<string, unknown> = {
      role: params.role,
      GSI1PK: `USERS#${params.role}`,
      GSI1SK: `NAME#${nameLower}#${params.userId}`,
      approvalStatus: params.approvalStatus,
      updatedAt: params.nowIso,
    };
    if (params.doctorId !== undefined) {
      fields.doctorId = params.doctorId;
    }
    const expr = buildSafeUpdateExpression(
      fields,
      {},
      params.clearDoctorId ? ["doctorId"] : []
    );
    const updated = await this.db.update<UserProfileRecord>({
      key: { PK: `USER#${params.userId}`, SK: "PROFILE" },
      updateExpression: expr.updateExpression,
      conditionExpression: "attribute_exists(PK)",
      expressionAttributeNames: expr.expressionAttributeNames,
      expressionAttributeValues: expr.expressionAttributeValues,
    });
    return updated!;
  }

  async getSystemConfig(): Promise<SystemConfigRecord> {
    const existing = await this.db.get<SystemConfigRecord>({
      PK: "CONFIG#SYSTEM",
      SK: "SETTINGS",
    });
    if (existing) {
      return existing;
    }
    return {
      PK: "CONFIG#SYSTEM",
      SK: "SETTINGS",
      configId: DEFAULT_SYSTEM_CONFIG.configId,
      clinicName: DEFAULT_SYSTEM_CONFIG.clinicName,
      patientSelfRegistrationEnabled: DEFAULT_SYSTEM_CONFIG.patientSelfRegistrationEnabled,
      doctorSelfRegistrationEnabled: DEFAULT_SYSTEM_CONFIG.doctorSelfRegistrationEnabled,
      defaultConsultationFeeInr: DEFAULT_SYSTEM_CONFIG.defaultConsultationFeeInr,
      maxSlotDurationMinutes: DEFAULT_SYSTEM_CONFIG.maxSlotDurationMinutes,
      maintenanceBanner: DEFAULT_SYSTEM_CONFIG.maintenanceBanner,
      version: DEFAULT_SYSTEM_CONFIG.version,
      updatedAt: "1970-01-01T00:00:00.000Z",
    };
  }

  async upsertSystemConfig(input: {
    clinicName: string;
    patientSelfRegistrationEnabled: boolean;
    doctorSelfRegistrationEnabled: boolean;
    defaultConsultationFeeInr: number;
    maxSlotDurationMinutes: number;
    maintenanceBanner: string;
    expectedVersion?: number;
    updatedByUserId: string;
    nowIso: string;
  }): Promise<SystemConfigRecord> {
    const existing = await this.db.get<SystemConfigRecord>({
      PK: "CONFIG#SYSTEM",
      SK: "SETTINGS",
    });
    const currentVersion = existing?.version ?? 0;
    if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
      throw new AppError(
        409,
        "CONFLICT",
        "System configuration was modified by another admin; reload and retry"
      );
    }

    const nextRecord: SystemConfigRecord = {
      PK: "CONFIG#SYSTEM",
      SK: "SETTINGS",
      entityKind: "SYSTEM_CONFIG",
      configId: "SYSTEM",
      clinicName: input.clinicName.trim(),
      patientSelfRegistrationEnabled: input.patientSelfRegistrationEnabled,
      doctorSelfRegistrationEnabled: input.doctorSelfRegistrationEnabled,
      defaultConsultationFeeInr: input.defaultConsultationFeeInr,
      maxSlotDurationMinutes: input.maxSlotDurationMinutes,
      maintenanceBanner: input.maintenanceBanner.trim(),
      version: currentVersion + 1,
      updatedAt: input.nowIso,
      updatedByUserId: input.updatedByUserId,
    };

    if (!existing) {
      await this.db.put({
        item: nextRecord,
        conditionExpression: "attribute_not_exists(PK)",
      });
    } else {
      const expr = buildSafeUpdateExpression({
        entityKind: "SYSTEM_CONFIG",
        configId: "SYSTEM",
        clinicName: nextRecord.clinicName,
        patientSelfRegistrationEnabled: nextRecord.patientSelfRegistrationEnabled,
        doctorSelfRegistrationEnabled: nextRecord.doctorSelfRegistrationEnabled,
        defaultConsultationFeeInr: nextRecord.defaultConsultationFeeInr,
        maxSlotDurationMinutes: nextRecord.maxSlotDurationMinutes,
        maintenanceBanner: nextRecord.maintenanceBanner,
        version: nextRecord.version,
        updatedAt: nextRecord.updatedAt,
        updatedByUserId: nextRecord.updatedByUserId,
      });
      await this.db.update({
        key: { PK: "CONFIG#SYSTEM", SK: "SETTINGS" },
        updateExpression: expr.updateExpression,
        conditionExpression: "#verCond = :expectedVer",
        expressionAttributeNames: {
          ...expr.expressionAttributeNames,
          "#verCond": "version",
        },
        expressionAttributeValues: {
          ...expr.expressionAttributeValues,
          ":expectedVer": currentVersion,
        },
      });
    }

    return nextRecord;
  }

  async getOtpCooldown(emailHash: string): Promise<OtpCooldownRecord | null> {
    return this.db.get<OtpCooldownRecord>({
      PK: `OTP_COOLDOWN#${emailHash}`,
      SK: "META",
    });
  }

  async setOtpCooldown(emailHash: string, nowEpoch: number, cooldownSeconds: number): Promise<void> {
    await this.db.put({
      item: {
        PK: `OTP_COOLDOWN#${emailHash}`,
        SK: "META",
        emailHash,
        lastSentAt: nowEpoch,
        ttl: nowEpoch + cooldownSeconds + 60,
      },
    });
  }

  async createOtpSession(input: {
    challengeId: string;
    emailHash: string;
    encryptedSession: string;
    expiresAt: number;
    maxAttempts: number;
    nowEpoch: number;
  }): Promise<void> {
    const item: OtpSessionRecord = {
      PK: `OTP_SESSION#${input.challengeId}`,
      SK: "META",
      challengeId: input.challengeId,
      emailHash: input.emailHash,
      encryptedSession: input.encryptedSession,
      state: "ACTIVE",
      attempts: 0,
      maxAttempts: input.maxAttempts,
      expiresAt: input.expiresAt,
      ttl: input.expiresAt + 60,
      createdAt: new Date(input.nowEpoch * 1000).toISOString(),
    };
    await this.db.put({
      item,
      conditionExpression: "attribute_not_exists(PK)",
    });
  }

  async getOtpSession(challengeId: string): Promise<OtpSessionRecord | null> {
    return this.db.get<OtpSessionRecord>({
      PK: `OTP_SESSION#${challengeId}`,
      SK: "META",
    });
  }

  async lockOtpSessionForVerification(params: {
    challengeId: string;
    emailHash: string;
    maxAttempts: number;
    nowEpoch: number;
  }): Promise<OtpSessionRecord> {
    return (await this.db.update<OtpSessionRecord>({
      key: { PK: `OTP_SESSION#${params.challengeId}`, SK: "META" },
      updateExpression: "SET #state = :verifying",
      conditionExpression:
        "#state = :active AND #emailHash = :emailHash AND #attempts < :maxAttempts AND #expiresAt > :now",
      expressionAttributeNames: {
        "#state": "state",
        "#emailHash": "emailHash",
        "#attempts": "attempts",
        "#expiresAt": "expiresAt",
      },
      expressionAttributeValues: {
        ":verifying": "VERIFYING",
        ":active": "ACTIVE",
        ":emailHash": params.emailHash,
        ":maxAttempts": params.maxAttempts,
        ":now": params.nowEpoch,
      },
    }))!;
  }

  async markOtpSessionConsumed(challengeId: string): Promise<void> {
    const expr = buildSafeUpdateExpression({ state: "CONSUMED" }, {}, ["encryptedSession"]);
    await this.db.update({
      key: { PK: `OTP_SESSION#${challengeId}`, SK: "META" },
      ...expr,
    });
  }

  async releaseOtpSessionOnFailure(params: {
    challengeId: string;
    nextAttempts: number;
    maxAttempts: number;
    nextEncryptedSession?: string;
  }): Promise<void> {
    const locked = params.nextAttempts >= params.maxAttempts;
    const expr = buildSafeUpdateExpression(
      {
        state: locked ? "LOCKED" : "ACTIVE",
        attempts: params.nextAttempts,
        ...(!locked && params.nextEncryptedSession
          ? { encryptedSession: params.nextEncryptedSession }
          : {}),
      },
      {},
      locked ? ["encryptedSession"] : []
    );
    await this.db.update({
      key: { PK: `OTP_SESSION#${params.challengeId}`, SK: "META" },
      ...expr,
    });
  }
}
