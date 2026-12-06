import {
  buildSafeUpdateExpression,
  type DynamoDbAdapter,
  type DynamoItem,
} from "./dynamoAdapter.js";
import type { UserRole } from "../types/common.js";

export type UserAccountStatus = "UNCONFIRMED" | "CONFIRMED";
export type AccountApprovalStatus = "ACTIVE" | "PENDING_APPROVAL" | "APPROVED" | "SUSPENDED";
export type OtpSessionState = "ACTIVE" | "VERIFYING" | "CONSUMED" | "LOCKED";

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
