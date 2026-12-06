import { randomUUID } from "node:crypto";
import {
  decodeCursor,
  encodeCursor,
  type DynamoDbAdapter,
  type DynamoItem,
} from "../repositories/dynamoAdapter.js";
import type { UserRole } from "../types/common.js";

const SENSITIVE_AUDIT_KEYS = new Set([
  "password",
  "otp",
  "otpcode",
  "token",
  "accesstoken",
  "idtoken",
  "refreshtoken",
  "signedurl",
  "presignedurl",
  "uploadurl",
  "downloadurl",
  "s3key",
  "stagingkey",
  "finalkey",
  "validatedkey",
  "bucketname",
  "medicines",
  "clinicalnotes",
  "diagnosissummary",
  "diagnosis",
  "dosage",
  "instructions",
  "amendmentreason",
  "prescriptioncontent",
  "secret",
  "signature",
  "razorpay_signature",
  "razorpaykeysecret",
  "razorpay_key_secret",
  "keysecret",
  "key_secret",
  "razorpaywebhooksecret",
  "razorpay_webhook_secret",
  "razorpaywebhooksecretprevious",
  "webhooksecret",
  "webhook_secret",
  "x-razorpay-signature",
  "basicauth",
  "filebytes",
  "authorization",
]);

export interface AuditRecord extends DynamoItem {
  auditId: string;
  actorId: string;
  actorRole: UserRole | "SYSTEM";
  action: string;
  entityType: string;
  entityId: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  ipAddress?: string;
  requestId: string;
  createdAt: string;
}

export interface RecordAuditInput {
  actorId: string;
  actorRole: UserRole | "SYSTEM";
  action: string;
  entityType: string;
  entityId: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  ipAddress?: string;
  requestId: string;
  now?: Date;
}

export function redactSensitiveAuditFields(
  input?: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (!input) return undefined;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (SENSITIVE_AUDIT_KEYS.has(key.toLowerCase())) {
      result[key] = "[REDACTED]";
    } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      result[key] = redactSensitiveAuditFields(value as Record<string, unknown>);
    } else {
      result[key] = value;
    }
  }
  return result;
}

export class AuditRepository {
  constructor(private readonly db: DynamoDbAdapter) {}

  buildRecordOperation(input: RecordAuditInput): {
    item: AuditRecord;
    operation: {
      put: {
        item: AuditRecord;
        conditionExpression: string;
      };
    };
  } {
    const now = input.now ?? new Date();
    const createdAt = now.toISOString();
    const datePart = createdAt.slice(0, 10);
    const auditId = randomUUID();
    const sortKey = `TS#${createdAt}#${auditId}`;

    const item: AuditRecord = {
      PK: `AUDIT#${datePart}`,
      SK: sortKey,
      GSI1PK: `AUDIT#ACTOR#${input.actorId}`,
      GSI1SK: sortKey,
      GSI2PK: `AUDIT#ENTITY#${input.entityId}`,
      GSI2SK: sortKey,
      entityKind: "AUDIT_LOG",
      auditId,
      actorId: input.actorId,
      actorRole: input.actorRole,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      ...(input.before ? { before: redactSensitiveAuditFields(input.before) } : {}),
      ...(input.after ? { after: redactSensitiveAuditFields(input.after) } : {}),
      ...(input.ipAddress ? { ipAddress: input.ipAddress } : {}),
      requestId: input.requestId,
      createdAt,
    };

    return {
      item,
      operation: {
        put: {
          item,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
    };
  }

  async record(input: RecordAuditInput): Promise<AuditRecord> {
    const { item, operation } = this.buildRecordOperation(input);
    await this.db.put(operation.put);
    return item;
  }

  async queryLogs(params: {
    date?: string;
    actorId?: string;
    entityId?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: AuditRecord[]; nextCursor?: string }> {
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const exclusiveStartKey = decodeCursor(params.cursor);

    if (params.actorId) {
      const res = await this.db.query<AuditRecord>({
        indexName: "GSI1",
        keyConditionExpression: "GSI1PK = :pk",
        expressionAttributeValues: { ":pk": `AUDIT#ACTOR#${params.actorId}` },
        scanIndexForward: false,
        limit,
        exclusiveStartKey,
      });
      return { items: res.items, nextCursor: encodeCursor(res.lastEvaluatedKey) };
    }

    if (params.entityId) {
      const res = await this.db.query<AuditRecord>({
        indexName: "GSI2",
        keyConditionExpression: "GSI2PK = :pk",
        expressionAttributeValues: { ":pk": `AUDIT#ENTITY#${params.entityId}` },
        scanIndexForward: false,
        limit,
        exclusiveStartKey,
      });
      return { items: res.items, nextCursor: encodeCursor(res.lastEvaluatedKey) };
    }

    const targetDate = params.date ?? new Date().toISOString().slice(0, 10);
    const res = await this.db.query<AuditRecord>({
      keyConditionExpression: "PK = :pk",
      expressionAttributeValues: { ":pk": `AUDIT#${targetDate}` },
      scanIndexForward: false,
      limit,
      exclusiveStartKey,
    });
    return { items: res.items, nextCursor: encodeCursor(res.lastEvaluatedKey) };
  }
}
