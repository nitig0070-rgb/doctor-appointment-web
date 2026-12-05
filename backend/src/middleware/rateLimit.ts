import type { APIGatewayProxyEvent } from "aws-lambda";
import {
  buildSafeUpdateExpression,
  type DynamoDbAdapter,
} from "../repositories/dynamoAdapter.js";
import { AppError } from "../types/common.js";

export interface RateLimitPolicy {
  scope: string;
  maxRequests: number;
  windowSeconds: number;
}

export function extractClientIp(event: APIGatewayProxyEvent): string {
  const forwarded =
    event.headers?.["X-Forwarded-For"] ?? event.headers?.["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0]!.trim();
  }
  const sourceIp = event.requestContext?.identity?.sourceIp;
  return typeof sourceIp === "string" && sourceIp.trim() ? sourceIp.trim() : "unknown";
}

export class RateLimiter {
  constructor(private readonly db: DynamoDbAdapter) {}

  async enforce(params: {
    policy: RateLimitPolicy;
    identifier: string;
    nowSeconds?: number;
  }): Promise<{ remaining: number; limit: number; resetAtEpoch: number }> {
    const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
    const windowSeconds = Math.max(params.policy.windowSeconds, 1);
    const windowIndex = Math.floor(now / windowSeconds);
    const resetAtEpoch = (windowIndex + 1) * windowSeconds;
    const ttl = resetAtEpoch + 120;

    const expr = buildSafeUpdateExpression(
      {
        scope: params.policy.scope,
        identifier: params.identifier,
        ttl,
      },
      { requestCount: 1 }
    );

    const updated = await this.db.update<{ PK: string; SK: string; requestCount: number }>({
      key: {
        PK: `RATELIMIT#${params.policy.scope}#${params.identifier}`,
        SK: `WINDOW#${windowIndex}`,
      },
      ...expr,
    });

    const count = Number(updated?.requestCount ?? 1);
    if (count > params.policy.maxRequests) {
      const retryAfterSeconds = Math.max(resetAtEpoch - now, 1);
      throw new AppError(
        429,
        "TOO_MANY_REQUESTS",
        "Rate limit exceeded. Please retry later.",
        {
          scope: params.policy.scope,
          retryAfterSeconds,
          limit: params.policy.maxRequests,
        }
      );
    }

    return {
      remaining: Math.max(params.policy.maxRequests - count, 0),
      limit: params.policy.maxRequests,
      resetAtEpoch,
    };
  }
}
