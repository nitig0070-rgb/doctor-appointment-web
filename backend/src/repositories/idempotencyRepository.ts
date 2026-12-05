import { createHash } from "node:crypto";
import {
  buildSafeUpdateExpression,
  type DynamoDbAdapter,
  type DynamoItem,
} from "../repositories/dynamoAdapter.js";
import { AppError } from "../types/common.js";

const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;

export interface IdempotencyRecord extends DynamoItem {
  operationId: string;
  userId: string;
  requestHash: string;
  status: "IN_PROGRESS" | "COMPLETED";
  statusCode?: number;
  responseBody?: unknown;
  createdAt: string;
  ttl: number;
}

export function hashIdempotentRequest(params: {
  method: string;
  path: string;
  body: unknown;
}): string {
  const canonical = JSON.stringify({
    method: params.method.toUpperCase(),
    path: params.path,
    body: params.body ?? null,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function validateIdempotencyKey(rawKey?: string): string | undefined {
  if (!rawKey) return undefined;
  const trimmed = rawKey.trim();
  if (trimmed.length < 8 || trimmed.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(trimmed)) {
    throw new AppError(400, "BAD_REQUEST", "Invalid Idempotency-Key header format");
  }
  return trimmed;
}

export class IdempotencyService {
  constructor(private readonly db: DynamoDbAdapter) {}

  async execute<T>(params: {
    userId: string;
    operationId?: string;
    method: string;
    path: string;
    body: unknown;
    statusCode?: number;
    run: () => Promise<T>;
  }): Promise<{ result: T; statusCode: number; replayed: boolean }> {
    const operationId = validateIdempotencyKey(params.operationId);
    if (!operationId) {
      const result = await params.run();
      return { result, statusCode: params.statusCode ?? 200, replayed: false };
    }

    const key = { PK: `IDEMP#${params.userId}#${operationId}`, SK: "META" };
    const requestHash = hashIdempotentRequest({
      method: params.method,
      path: params.path,
      body: params.body,
    });
    const nowEpoch = Math.floor(Date.now() / 1000);

    try {
      await this.db.put({
        item: {
          ...key,
          operationId,
          userId: params.userId,
          requestHash,
          status: "IN_PROGRESS",
          createdAt: new Date(nowEpoch * 1000).toISOString(),
          ttl: nowEpoch + IDEMPOTENCY_TTL_SECONDS,
        },
        conditionExpression: "attribute_not_exists(PK)",
      });
    } catch (err) {
      if (err instanceof AppError && err.code === "CONFLICT") {
        const existing = await this.db.get<IdempotencyRecord>(key);
        if (!existing) {
          throw err;
        }
        if (existing.requestHash !== requestHash) {
          throw new AppError(
            409,
            "CONFLICT",
            "Idempotency-Key already used with a different request payload"
          );
        }
        if (existing.status === "COMPLETED") {
          return {
            result: existing.responseBody as T,
            statusCode: existing.statusCode ?? 200,
            replayed: true,
          };
        }
        throw new AppError(
          409,
          "CONFLICT",
          "Duplicate request with same Idempotency-Key is still in progress"
        );
      }
      throw err;
    }

    try {
      const result = await params.run();
      const finalStatus = params.statusCode ?? 200;
      const expr = buildSafeUpdateExpression({
        status: "COMPLETED",
        statusCode: finalStatus,
        responseBody: result,
      });
      await this.db.update({
        key,
        ...expr,
      });
      return { result, statusCode: finalStatus, replayed: false };
    } catch (err) {
      // Release lock on failure so transient mobile offline sync retries can re-attempt safely
      await this.db.delete(key);
      throw err;
    }
  }
}
