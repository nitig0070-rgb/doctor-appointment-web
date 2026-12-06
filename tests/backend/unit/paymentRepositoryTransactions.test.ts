import { describe, expect, it } from "vitest";
import type { TransactOperation } from "../../../backend/src/repositories/dynamoAdapter.js";
import {
  AppointmentRepository,
  type AppointmentRecord,
} from "../../../backend/src/repositories/appointmentRepository.js";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import { PaymentRepository } from "../../../backend/src/repositories/paymentRepository.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";

function extractOpKeys(ops: TransactOperation[]): string[] {
  return ops.map((op) => {
    const k =
      "put" in op
        ? { PK: op.put.item.PK, SK: op.put.item.SK }
        : "update" in op
        ? op.update.key
        : "delete" in op
        ? op.delete.key
        : op.conditionCheck.key;
    return `${k.PK}\u0000${k.SK}`;
  });
}

describe("PaymentRepository Transactions, Distinct Keys & Audit Redaction Unit Tests", () => {
  it("composes strictly distinct target keys and enforces CAS/version conditions across all payment transactions", async () => {
    const db = new InMemoryDynamoDbAdapter();
    const doctors = new DoctorRepository(db);
    const appts = new AppointmentRepository(db, doctors);
    const audit = new AuditRepository(db);
    const payments = new PaymentRepository(db, audit);
    const nowIso = "2026-12-10T10:00:00.000Z";

    const appt: AppointmentRecord = {
      PK: "APPT#appt_tx_1",
      SK: "META",
      GSI1PK: "APPTS#ALL",
      GSI1SK: "DATE#2026-12-12#2026-12-10T10:00:00.000Z#appt_tx_1",
      GSI2PK: "PATIENT#pat_1",
      GSI2SK: "DATE#2026-12-12#appt_tx_1",
      entityKind: "APPOINTMENT",
      appointmentId: "appt_tx_1",
      patientId: "pat_1",
      patientName: "Patient One",
      doctorId: "doc_1",
      doctorName: "Dr. One",
      specialty: "Cardiology",
      date: "2026-12-12",
      startTime: "10:00",
      endTime: "10:30",
      reason: "Checkup",
      status: "CONFIRMED",
      paymentStatus: "UNPAID",
      consultationFeeInr: 700,
      slotVersion: 1,
      version: 2,
      searchText: "patient one dr one appt_tx_1",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const idx = appts.buildIndexRecords(appt);
    await db.transactWrite([
      { put: { item: appt } },
      { put: { item: idx.doctorIndex } },
      { put: { item: idx.statusIndex } },
    ]);

    const lock = await payments.acquireInitialOrderLock({
      appointment: appt,
      amountPaise: 70000,
      receipt: "rcpt_tx_1_g0",
      leaseExpiresAt: 1796900030,
      nowIso,
    });

    // Activate order checks distinct keys (5 ops)
    const activateOps = payments.buildActivateOrderOps({
      appointment: appt,
      order: lock,
      razorpayOrderId: "order_tx_1",
      orderExpiresAt: 1796901800,
      nowIso,
      auditInput: {
        actorId: "pat_1",
        actorRole: "PATIENT",
        action: "PAYMENT_ORDER_CREATED",
        entityType: "PAYMENT_ORDER",
        entityId: "appt_tx_1",
        after: {
          razorpayOrderId: "order_tx_1",
          razorpayKeySecret: "SHOULD_REDACT",
          razorpayWebhookSecret: "SHOULD_REDACT",
        },
        requestId: "req_1",
        now: new Date(nowIso),
      },
    });
    expect(activateOps).toHaveLength(5);
    expect(new Set(extractOpKeys(activateOps)).size).toBe(activateOps.length);

    const activeOrder = await payments.activateOrderTransaction({
      appointment: appt,
      order: lock,
      razorpayOrderId: "order_tx_1",
      orderExpiresAt: 1796901800,
      nowIso,
      auditInput: {
        actorId: "pat_1",
        actorRole: "PATIENT",
        action: "PAYMENT_ORDER_CREATED",
        entityType: "PAYMENT_ORDER",
        entityId: "appt_tx_1",
        after: {
          razorpayOrderId: "order_tx_1",
          razorpay_signature: "sig_secret",
          razorpayKeySecret: "key_secret",
          razorpayWebhookSecret: "wh_secret",
        },
        requestId: "req_1",
        now: new Date(nowIso),
      },
    });

    // Verify all 3 appointment items synced & secrets redacted in audit
    const latestAppt = (await appts.getById("appt_tx_1"))!;
    expect(latestAppt.paymentStatus).toBe("ORDER_CREATED");
    expect(latestAppt.version).toBe(3);

    const auditLogs = await audit.queryLogs({ entityId: "appt_tx_1" });
    expect(auditLogs.items[0]?.after?.razorpay_signature).toBe("[REDACTED]");
    expect(auditLogs.items[0]?.after?.razorpayKeySecret).toBe("[REDACTED]");
    expect(auditLogs.items[0]?.after?.razorpayWebhookSecret).toBe("[REDACTED]");

    // Commit capture (7 distinct keys) + webhook (8 distinct keys)
    const captureOps = payments.buildCommitCaptureOps({
      appointment: latestAppt,
      order: activeOrder,
      attempt: {
        PK: "APPT#appt_tx_1",
        SK: `PAYMENT#${nowIso}#att_1`,
        GSI1PK: "PAYMENTS#ALL",
        GSI1SK: `CREATED#${nowIso}#att_1`,
        entityKind: "PAYMENT_ATTEMPT",
        attemptId: "att_1",
        appointmentId: "appt_tx_1",
        patientId: "pat_1",
        doctorId: "doc_1",
        razorpayOrderId: "order_tx_1",
        razorpayPaymentId: "pay_tx_1",
        amountPaise: 70000,
        currency: "INR",
        status: "CAPTURED",
        source: "WEBHOOK",
        createdAt: nowIso,
        updatedAt: nowIso,
        capturedAt: nowIso,
      },
      captureLock: {
        PK: "RAZORPAY_PAY#pay_tx_1",
        SK: "META",
        entityKind: "PAYMENT_CAPTURE_LOCK",
        razorpayPaymentId: "pay_tx_1",
        razorpayOrderId: "order_tx_1",
        appointmentId: "appt_tx_1",
        attemptId: "att_1",
        amountPaise: 70000,
        createdAt: nowIso,
      },
      lateCaptureOnInactiveAppointment: false,
      nowIso,
      auditInput: {
        actorId: "SYSTEM",
        actorRole: "SYSTEM",
        action: "PAYMENT_CAPTURED",
        entityType: "PAYMENT_ORDER",
        entityId: "appt_tx_1",
        requestId: "req_2",
        now: new Date(nowIso),
      },
      webhookInboxItem: {
        PK: "PAYMENT_WEBHOOK#evt_1",
        SK: "META",
        entityKind: "PAYMENT_WEBHOOK_INBOX",
        eventId: "evt_1",
        eventType: "payment.captured",
        signatureSlot: "current",
        inboxStatus: "PROCESSED",
        attempts: 0,
        nextRetryAt: 0,
        leaseExpiresAt: 0,
        receivedAt: nowIso,
        updatedAt: nowIso,
      },
    });
    expect(captureOps).toHaveLength(8);
    expect(new Set(extractOpKeys(captureOps)).size).toBe(captureOps.length);

    // Deliberate CAS conflict on stale appointment version rolls back cleanly without partial capture lock
    await expect(
      payments.commitCaptureTransaction({
        appointment: { ...latestAppt, version: 999 },
        order: activeOrder,
        attempt: {
          PK: "APPT#appt_tx_1",
          SK: `PAYMENT#${nowIso}#att_1`,
          GSI1PK: "PAYMENTS#ALL",
          GSI1SK: `CREATED#${nowIso}#att_1`,
          entityKind: "PAYMENT_ATTEMPT",
          attemptId: "att_1",
          appointmentId: "appt_tx_1",
          patientId: "pat_1",
          doctorId: "doc_1",
          razorpayOrderId: "order_tx_1",
          razorpayPaymentId: "pay_tx_1",
          amountPaise: 70000,
          currency: "INR",
          status: "CAPTURED",
          source: "WEBHOOK",
          createdAt: nowIso,
          updatedAt: nowIso,
          capturedAt: nowIso,
        },
        captureLock: {
          PK: "RAZORPAY_PAY#pay_tx_1",
          SK: "META",
          entityKind: "PAYMENT_CAPTURE_LOCK",
          razorpayPaymentId: "pay_tx_1",
          razorpayOrderId: "order_tx_1",
          appointmentId: "appt_tx_1",
          attemptId: "att_1",
          amountPaise: 70000,
          createdAt: nowIso,
        },
        lateCaptureOnInactiveAppointment: false,
        nowIso,
        auditInput: {
          actorId: "SYSTEM",
          actorRole: "SYSTEM",
          action: "PAYMENT_CAPTURED",
          entityType: "PAYMENT_ORDER",
          entityId: "appt_tx_1",
          requestId: "req_bad",
          now: new Date(nowIso),
        },
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(await payments.getCapturedPaymentLock("pay_tx_1")).toBeNull();
  });
});
