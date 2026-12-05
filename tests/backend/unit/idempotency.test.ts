import { describe, expect, it, vi } from "vitest";
import {
  hashIdempotentRequest,
  IdempotencyService,
  validateIdempotencyKey,
} from "../../../backend/src/repositories/idempotencyRepository.js";
import { AppError } from "../../../backend/src/types/common.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";

describe("IdempotencyService", () => {
  it("validates Idempotency-Key format and rejects unsafe keys", () => {
    expect(validateIdempotencyKey(undefined)).toBeUndefined();
    expect(validateIdempotencyKey("op-sync-12345678")).toBe("op-sync-12345678");
    expect(() => validateIdempotencyKey("short")).toThrow(AppError);
    expect(() => validateIdempotencyKey("bad key with spaces!")).toThrow(AppError);
  });

  it("executes normally when no Idempotency-Key is supplied", async () => {
    const db = new InMemoryDynamoDbAdapter();
    const svc = new IdempotencyService(db);
    const run = vi.fn().mockResolvedValue({ id: "appt-1" });

    const out = await svc.execute({
      userId: "u1",
      method: "POST",
      path: "/appointments",
      body: { slot: "10:00" },
      statusCode: 201,
      run,
    });

    expect(out).toEqual({ result: { id: "appt-1" }, statusCode: 201, replayed: false });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("replays exact cached response when same Idempotency-Key and payload are retried", async () => {
    const db = new InMemoryDynamoDbAdapter();
    const svc = new IdempotencyService(db);
    const run = vi.fn().mockResolvedValue({ appointmentId: "appt-99", status: "PENDING" });

    const first = await svc.execute({
      userId: "pat-1",
      operationId: "sync-op-0001",
      method: "POST",
      path: "/appointments",
      body: { doctorId: "doc-1", slot: "2026-12-06#09:00" },
      statusCode: 201,
      run,
    });

    const second = await svc.execute({
      userId: "pat-1",
      operationId: "sync-op-0001",
      method: "POST",
      path: "/appointments",
      body: { doctorId: "doc-1", slot: "2026-12-06#09:00" },
      statusCode: 201,
      run,
    });

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.statusCode).toBe(201);
    expect(second.result).toEqual({ appointmentId: "appt-99", status: "PENDING" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("returns 409 CONFLICT if Idempotency-Key is reused with a different payload", async () => {
    const db = new InMemoryDynamoDbAdapter();
    const svc = new IdempotencyService(db);

    await svc.execute({
      userId: "pat-1",
      operationId: "sync-op-0002",
      method: "POST",
      path: "/appointments",
      body: { doctorId: "doc-1" },
      run: async () => ({ ok: true }),
    });

    await expect(
      svc.execute({
        userId: "pat-1",
        operationId: "sync-op-0002",
        method: "POST",
        path: "/appointments",
        body: { doctorId: "doc-2" },
        run: async () => ({ ok: true }),
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "CONFLICT" });
  });

  it("returns 409 CONFLICT for concurrent IN_PROGRESS duplicate and cleans up lock on failure", async () => {
    const db = new InMemoryDynamoDbAdapter();
    const svc = new IdempotencyService(db);

    await db.put({
      item: {
        PK: "IDEMP#pat-1#sync-op-inflight",
        SK: "META",
        operationId: "sync-op-inflight",
        userId: "pat-1",
        requestHash: hashIdempotentRequest({
          method: "POST",
          path: "/appointments",
          body: { slot: "12:00" },
        }),
        status: "IN_PROGRESS",
        createdAt: new Date().toISOString(),
        ttl: 9999999999,
      },
    });

    await expect(
      svc.execute({
        userId: "pat-1",
        operationId: "sync-op-inflight",
        method: "POST",
        path: "/appointments",
        body: { slot: "12:00" },
        run: async () => ({ ok: true }),
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "CONFLICT" });

    // Transient failure releases lock so retry succeeds
    await expect(
      svc.execute({
        userId: "pat-1",
        operationId: "sync-op-retryable",
        method: "POST",
        path: "/appointments",
        body: { slot: "11:00" },
        run: async () => {
          throw new Error("transient failure");
        },
      })
    ).rejects.toThrow("transient failure");

    const retried = await svc.execute({
      userId: "pat-1",
      operationId: "sync-op-retryable",
      method: "POST",
      path: "/appointments",
      body: { slot: "11:00" },
      statusCode: 201,
      run: async () => ({ created: true }),
    });
    expect(retried).toEqual({ result: { created: true }, statusCode: 201, replayed: false });
  });
});
