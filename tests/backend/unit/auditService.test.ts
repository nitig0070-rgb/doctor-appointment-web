import { describe, expect, it } from "vitest";
import {
  AuditRepository,
  redactSensitiveAuditFields,
} from "../../../backend/src/repositories/auditRepository.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";

describe("AuditRepository & redaction", () => {
  it("redacts sensitive fields recursively before persisting audit snapshots", () => {
    const redacted = redactSensitiveAuditFields({
      status: "CONFIRMED",
      otp: "123456",
      nested: {
        signedUrl: "https://s3.example.com/secret",
        razorpay_signature: "sig-abc",
        note: "ok",
      },
    });

    expect(redacted).toEqual({
      status: "CONFIRMED",
      otp: "[REDACTED]",
      nested: {
        signedUrl: "[REDACTED]",
        razorpay_signature: "[REDACTED]",
        note: "ok",
      },
    });
  });

  it("records audit logs and queries by date, actorId, and entityId with pagination", async () => {
    const db = new InMemoryDynamoDbAdapter();
    const audit = new AuditRepository(db);

    await audit.record({
      actorId: "doc-1",
      actorRole: "DOCTOR",
      action: "APPOINTMENT_CONFIRMED",
      entityType: "APPOINTMENT",
      entityId: "appt-101",
      before: { status: "PENDING" },
      after: { status: "CONFIRMED", accessToken: "secret-jwt" },
      ipAddress: "203.0.113.10",
      requestId: "req-1",
      now: new Date("2026-12-05T10:00:00.000Z"),
    });

    await audit.record({
      actorId: "doc-1",
      actorRole: "DOCTOR",
      action: "PRESCRIPTION_ADDED",
      entityType: "PRESCRIPTION",
      entityId: "rx-202",
      after: { summary: "Rest 3 days" },
      requestId: "req-2",
      now: new Date("2026-12-05T10:05:00.000Z"),
    });

    await audit.record({
      actorId: "pat-9",
      actorRole: "PATIENT",
      action: "REPORT_UPLOADED",
      entityType: "REPORT",
      entityId: "appt-101",
      after: { fileName: "scan.pdf" },
      requestId: "req-3",
      now: new Date("2026-12-05T10:10:00.000Z"),
    });

    const byDatePage1 = await audit.queryLogs({ date: "2026-12-05", limit: 2 });
    expect(byDatePage1.items).toHaveLength(2);
    expect(byDatePage1.items[0]?.action).toBe("REPORT_UPLOADED");
    expect(byDatePage1.nextCursor).toBeDefined();

    const byDatePage2 = await audit.queryLogs({
      date: "2026-12-05",
      limit: 2,
      cursor: byDatePage1.nextCursor,
    });
    expect(byDatePage2.items).toHaveLength(1);
    expect(byDatePage2.items[0]?.after?.accessToken).toBe("[REDACTED]");

    const byActor = await audit.queryLogs({ actorId: "doc-1" });
    expect(byActor.items).toHaveLength(2);

    const byEntity = await audit.queryLogs({ entityId: "appt-101" });
    expect(byEntity.items).toHaveLength(2);
  });

  it("prevents overwriting an existing audit log record via conditional Put", async () => {
    const db = new InMemoryDynamoDbAdapter();
    const audit = new AuditRepository(db);
    const created = await audit.record({
      actorId: "admin-1",
      actorRole: "ADMIN",
      action: "DOCTOR_APPROVED",
      entityType: "DOCTOR",
      entityId: "doc-1",
      requestId: "req-immutable",
      now: new Date("2026-12-05T11:00:00.000Z"),
    });

    await expect(
      db.put({
        item: { ...created, action: "TAMPERED_ACTION" },
        conditionExpression: "attribute_not_exists(PK)",
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "CONFLICT" });
  });
});
