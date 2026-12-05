import type { APIGatewayProxyEvent } from "aws-lambda";
import { describe, expect, it } from "vitest";
import {
  extractClientIp,
  RateLimiter,
  type RateLimitPolicy,
} from "../../../backend/src/middleware/rateLimit.js";
import { AppError } from "../../../backend/src/types/common.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";

describe("RateLimiter", () => {
  const policy: RateLimitPolicy = {
    scope: "otp-request",
    maxRequests: 3,
    windowSeconds: 60,
  };

  it("allows requests within limit and blocks the 4th request with 429 TOO_MANY_REQUESTS", async () => {
    const db = new InMemoryDynamoDbAdapter();
    const limiter = new RateLimiter(db);
    const now = 1796450010; // fixed epoch inside a 60s window

    const r1 = await limiter.enforce({ policy, identifier: "198.51.100.5", nowSeconds: now });
    const r2 = await limiter.enforce({ policy, identifier: "198.51.100.5", nowSeconds: now + 1 });
    const r3 = await limiter.enforce({ policy, identifier: "198.51.100.5", nowSeconds: now + 2 });

    expect(r1.remaining).toBe(2);
    expect(r2.remaining).toBe(1);
    expect(r3.remaining).toBe(0);

    await expect(
      limiter.enforce({ policy, identifier: "198.51.100.5", nowSeconds: now + 3 })
    ).rejects.toMatchObject({
      statusCode: 429,
      code: "TOO_MANY_REQUESTS",
    });

    // Next time window resets counter cleanly
    const nextWindow = await limiter.enforce({
      policy,
      identifier: "198.51.100.5",
      nowSeconds: now + 60,
    });
    expect(nextWindow.remaining).toBe(2);
  });

  it("extracts client IP safely from X-Forwarded-For or requestContext", () => {
    const forwardedEvent = {
      headers: { "X-Forwarded-For": "203.0.113.1, 10.0.0.1" },
      requestContext: { identity: { sourceIp: "10.0.0.1" } },
    } as unknown as APIGatewayProxyEvent;
    expect(extractClientIp(forwardedEvent)).toBe("203.0.113.1");

    const sourceIpEvent = {
      headers: {},
      requestContext: { identity: { sourceIp: "192.0.2.8" } },
    } as unknown as APIGatewayProxyEvent;
    expect(extractClientIp(sourceIpEvent)).toBe("192.0.2.8");

    const emptyEvent = { headers: {}, requestContext: {} } as unknown as APIGatewayProxyEvent;
    expect(extractClientIp(emptyEvent)).toBe("unknown");
  });

  it("throws AppError with retryAfterSeconds detail when throttled", async () => {
    const db = new InMemoryDynamoDbAdapter();
    const limiter = new RateLimiter(db);
    await limiter.enforce({
      policy: { scope: "login", maxRequests: 1, windowSeconds: 60 },
      identifier: "u1",
      nowSeconds: 120,
    });

    try {
      await limiter.enforce({
        policy: { scope: "login", maxRequests: 1, windowSeconds: 60 },
        identifier: "u1",
        nowSeconds: 135,
      });
      expect.fail("Expected 429 error");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      const appErr = err as AppError;
      expect(appErr.statusCode).toBe(429);
      expect(appErr.details?.retryAfterSeconds).toBe(45);
    }
  });
});
