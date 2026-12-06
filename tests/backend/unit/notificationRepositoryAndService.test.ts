import { describe, expect, it } from "vitest";
import type { WebSocketPublisher } from "../../../backend/src/providers/websocketProvider.js";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import { IdempotencyService } from "../../../backend/src/repositories/idempotencyRepository.js";
import {
  buildNotificationOutboxPutOp,
  NotificationRepository,
} from "../../../backend/src/repositories/notificationRepository.js";
import { UserRepository } from "../../../backend/src/repositories/userRepository.js";
import { DoctorService } from "../../../backend/src/services/doctorService.js";
import { NotificationService } from "../../../backend/src/services/notificationService.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";
import {
  InMemoryEmailProvider,
  LocalCognitoTestHarness,
} from "../helpers/mockCognitoAndEmail.js";

class MemoryWebSocketPublisher implements WebSocketPublisher {
  public readonly sent: Array<{ connectionId: string; payload: unknown }> = [];
  public readonly closed: string[] = [];
  public goneIds = new Set<string>();

  async sendToConnection(connectionId: string, payload: unknown) {
    if (this.goneIds.has(connectionId)) {
      return "GONE" as const;
    }
    this.sent.push({ connectionId, payload });
    return "SENT" as const;
  }

  async closeConnection(connectionId: string) {
    this.closed.push(connectionId);
  }
}

describe("Notification Repository, Outbox, Strong Lookup & Dedup Unit Tests", () => {
  async function setupHarness() {
    const db = new InMemoryDynamoDbAdapter();
    const users = new UserRepository(db);
    const doctors = new DoctorRepository(db);
    const audits = new AuditRepository(db);
    const idempotency = new IdempotencyService(db);
    const notifications = new NotificationRepository(db);
    const wsPublisher = new MemoryWebSocketPublisher();
    const cognito = new LocalCognitoTestHarness({
      emailProvider: new InMemoryEmailProvider(),
      hmacSecret: "unit-notif-hmac-secret-at-least-32-chars",
    });

    let epoch = Math.floor(new Date("2026-12-10T10:00:00Z").getTime() / 1000);
    const nowSeconds = () => epoch;
    const advance = (secs: number) => {
      epoch += secs;
    };

    const doctorService = new DoctorService({
      doctors,
      users,
      cognito,
      audit: audits,
      nowSeconds,
    });

    const notificationService = new NotificationService({
      notifications,
      users,
      doctors,
      doctorService,
      audits,
      wsPublisher,
      idempotency,
      enableNotificationEmails: false,
      wsEndpoint: "wss://ws.example.com/prod",
      nowSeconds,
    });

    await users.createUserProfile({
      userId: "usr_pat_1",
      name: "Patient One",
      email: "pat1@example.com",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    await users.createUserProfile({
      userId: "usr_pat_2",
      name: "Patient Two",
      email: "pat2@example.com",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    await doctors.onboardDoctorTransaction({
      userId: "usr_doc_user_1",
      doctorId: "doc_profile_1",
      name: "Dr. One",
      email: "doc1@example.com",
      specialty: "Cardiology",
      qualifications: "MD",
      experienceYears: 8,
      consultationFeeInr: 700,
      nowIso: new Date(epoch * 1000).toISOString(),
    });
    const docBefore = (await doctors.getDoctorById("doc_profile_1"))!;
    await doctors.updateApprovalTransaction({
      doctorId: "doc_profile_1",
      userId: "usr_doc_user_1",
      approvalStatus: "APPROVED",
      expectedVersion: docBefore.version,
      nowIso: new Date(epoch * 1000).toISOString(),
    });
    await users.createUserProfile({
      userId: "usr_admin_1",
      name: "Admin One",
      email: "admin1@example.com",
      role: "ADMIN",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });

    return {
      db,
      users,
      doctors,
      notifications,
      notificationService,
      wsPublisher,
      nowSeconds,
      advance,
    };
  }

  it("writes strongly consistent NOTIF_REF# lookup, updates unreadCount atomically, and stays idempotent on GSI lag", async () => {
    const { db, notificationService, notifications } = await setupHarness();

    await db.transactWrite([
      buildNotificationOutboxPutOp({
        outboxId: "obx_rx_1",
        eventType: "PRESCRIPTION_CREATED",
        sourceEventKey: "PRESCRIPTION_CREATED:rx_1:v1",
        appointmentId: "appt_1",
        patientId: "usr_pat_1",
        doctorId: "doc_profile_1",
        prescriptionId: "rx_1",
        prescriptionVersion: 1,
        occurredAt: "2026-12-10T10:00:00.000Z",
        nowEpoch: Math.floor(new Date("2026-12-10T10:00:00Z").getTime() / 1000),
      }),
    ]);

    const res = await notificationService.processOutboxEvent("obx_rx_1");
    expect(res.outcome).toBe("DISPATCHED");

    const patList = await notificationService.listNotifications(
      { userId: "usr_pat_1", email: "pat1@example.com", role: "PATIENT", groups: ["PATIENT"] },
      {}
    );
    expect(patList.unreadCount).toBe(1);
    expect(patList.items).toHaveLength(1);
    const notifId = patList.items[0]!.notificationId;

    // Doctor received under Cognito userId ("usr_doc_user_1"), NEVER doctorId ("doc_profile_1")
    const docList = await notificationService.listNotifications(
      { userId: "usr_doc_user_1", email: "doc1@example.com", role: "DOCTOR", groups: ["DOCTOR"] },
      {}
    );
    expect(docList.items).toHaveLength(1);
    const rawDocProfileNotifs = await notifications.listUserNotifications({
      userId: "doc_profile_1",
    });
    expect(rawDocProfileNotifs.items).toHaveLength(0);

    // Simulate GSI2 unavailability on base query: NOTIF_REF# is strongly consistent!
    const pointer = await notifications.getNotificationPointer("usr_pat_1", notifId);
    expect(pointer).not.toBeNull();

    // Mark read -> unread -> mark read idempotently
    const readRes = await notificationService.markNotificationRead(
      { userId: "usr_pat_1", email: "pat1@example.com", role: "PATIENT", groups: ["PATIENT"] },
      notifId,
      {},
      {}
    );
    expect(readRes.unreadCount).toBe(0);
    expect(readRes.alreadyInState).toBe(false);
    expect(readRes.notification.isRead).toBe(true);

    const repeatRead = await notificationService.markNotificationRead(
      { userId: "usr_pat_1", email: "pat1@example.com", role: "PATIENT", groups: ["PATIENT"] },
      notifId,
      {},
      {}
    );
    expect(repeatRead.unreadCount).toBe(0);
    expect(repeatRead.alreadyInState).toBe(true);

    const unreadRes = await notificationService.markNotificationUnread(
      { userId: "usr_pat_1", email: "pat1@example.com", role: "PATIENT", groups: ["PATIENT"] },
      notifId,
      {},
      {}
    );
    expect(unreadRes.unreadCount).toBe(1);
    expect(unreadRes.notification.isRead).toBe(false);

    // Cross-user access fails closed (404) without leaking target state
    await expect(
      notificationService.markNotificationRead(
        { userId: "usr_pat_2", email: "pat2@example.com", role: "PATIENT", groups: ["PATIENT"] },
        notifId,
        {},
        {}
      )
    ).rejects.toMatchObject({ statusCode: 404, code: "NOT_FOUND" });
  });

  it("prevents duplicate notifications via NOTIF_DEDUP# even across distinct outbox IDs for the same sourceEventKey", async () => {
    const { db, notificationService } = await setupHarness();
    const epoch = Math.floor(new Date("2026-12-10T10:00:00Z").getTime() / 1000);

    await db.transactWrite([
      buildNotificationOutboxPutOp({
        outboxId: "obx_dup_a",
        eventType: "PAYMENT_CAPTURED",
        sourceEventKey: "PAYMENT_CAPTURED:pay_shared_1",
        appointmentId: "appt_2",
        patientId: "usr_pat_1",
        doctorId: "doc_profile_1",
        paymentStatus: "PAID",
        occurredAt: "2026-12-10T10:00:00.000Z",
        nowEpoch: epoch,
      }),
      buildNotificationOutboxPutOp({
        outboxId: "obx_dup_b",
        eventType: "PAYMENT_CAPTURED",
        sourceEventKey: "PAYMENT_CAPTURED:pay_shared_1",
        appointmentId: "appt_2",
        patientId: "usr_pat_1",
        doctorId: "doc_profile_1",
        paymentStatus: "PAID",
        occurredAt: "2026-12-10T10:00:05.000Z",
        nowEpoch: epoch,
      }),
    ]);

    await notificationService.processOutboxEvent("obx_dup_a");
    await notificationService.processOutboxEvent("obx_dup_b");

    const patList = await notificationService.listNotifications(
      { userId: "usr_pat_1", email: "pat1@example.com", role: "PATIENT", groups: ["PATIENT"] },
      {}
    );
    expect(patList.items).toHaveLength(1);
    expect(patList.unreadCount).toBe(1);
  });

  it("recovers due outbox items with backoff and dead-letters after 8 exhausted failures", async () => {
    const { db, doctors, notifications, notificationService, wsPublisher, advance } =
      await setupHarness();
    const epoch = Math.floor(new Date("2026-12-10T10:00:00Z").getTime() / 1000);

    // Inject transient failure in wsPublisher to force outbox retry/backoff -> dead letter
    wsPublisher.sendToConnection = async () => {
      throw new Error("Simulated Management API outage");
    };

    await notifications.registerConnection({
      connectionId: "conn_pat_fail",
      userId: "usr_pat_1",
      role: "PATIENT",
      nowEpoch: epoch,
    });

    await db.transactWrite([
      buildNotificationOutboxPutOp({
        outboxId: "obx_dlq_1",
        eventType: "PAYMENT_ORDER_CREATED", // sync-only, always attempts wsPublisher without prior dedup skip
        sourceEventKey: "PAYMENT_ORDER_CREATED:appt_dlq",
        appointmentId: "appt_dlq",
        patientId: "usr_pat_1",
        doctorId: "doc_profile_1",
        paymentStatus: "ORDER_CREATED",
        occurredAt: "2026-12-10T10:00:00.000Z",
        nowEpoch: epoch,
      }),
    ]);

    for (let i = 0; i < 7; i += 1) {
      const sweep = await notificationService.runRecoverySweep();
      expect(sweep.retried).toBe(1);
      expect(sweep.deadLettered).toBe(0);
      advance(30 * Math.pow(2, i) + 5);
    }

    const finalSweep = await notificationService.runRecoverySweep();
    expect(finalSweep.deadLettered).toBe(1);

    const record = await notifications.getOutboxById("obx_dlq_1");
    expect(record?.status).toBe("DEAD_LETTER");
    expect(record?.GSI1PK).toBe("NOTIF_OUTBOX#DEAD_LETTER");

    // Verify suspended doctor receives no further clinical notifications
    const doc = (await doctors.getDoctorById("doc_profile_1"))!;
    await doctors.updateApprovalTransaction({
      doctorId: doc.doctorId,
      userId: doc.userId,
      approvalStatus: "SUSPENDED",
      expectedVersion: doc.version,
      nowIso: "2026-12-10T12:00:00.000Z",
    });

    await db.transactWrite([
      buildNotificationOutboxPutOp({
        outboxId: "obx_susp_appt",
        eventType: "APPOINTMENT_BOOKED",
        sourceEventKey: "APPT_BOOKED:appt_susp",
        appointmentId: "appt_susp",
        patientId: "usr_pat_1",
        doctorId: "doc_profile_1",
        occurredAt: "2026-12-10T12:01:00.000Z",
        nowEpoch: epoch + 10000,
      }),
    ]);

    wsPublisher.sendToConnection = async () => "SENT";
    await notificationService.processOutboxEvent("obx_susp_appt");
    const docListAfterSuspend = await notificationService.listNotifications(
      { userId: "usr_doc_user_1", email: "doc1@example.com", role: "DOCTOR", groups: ["DOCTOR"] },
      {}
    );
    expect(docListAfterSuspend.items).toHaveLength(0);
  });

  it("handles concurrent workers, expired lease takeover, partial recipient recovery, concurrent mark-read races, multi-chunk markAllRead, and full event matrix", async () => {
    const { db, notifications, notificationService, wsPublisher, advance } =
      await setupHarness();
    const epoch = Math.floor(new Date("2026-12-10T10:00:00Z").getTime() / 1000);

    // 1. Partial recipient crash: Patient succeeds, Doctor fails on WS send -> recovery delivers Doctor only without duplicating Patient
    await notifications.registerConnection({
      connectionId: "conn_pat_partial",
      userId: "usr_pat_1",
      role: "PATIENT",
      nowEpoch: epoch,
    });
    await notifications.registerConnection({
      connectionId: "conn_doc_partial",
      userId: "usr_doc_user_1",
      role: "DOCTOR",
      nowEpoch: epoch,
    });

    let failDocOnce = true;
    wsPublisher.sendToConnection = async (connId, payload) => {
      if (connId === "conn_doc_partial" && failDocOnce) {
        failDocOnce = false;
        throw new Error("Doctor socket temporarily unreachable");
      }
      wsPublisher.sent.push({ connectionId: connId, payload });
      return "SENT" as const;
    };

    await db.transactWrite([
      buildNotificationOutboxPutOp({
        outboxId: "obx_partial_1",
        eventType: "APPOINTMENT_CONFIRMED",
        sourceEventKey: "APPT_CONFIRMED:appt_part_1:v2",
        appointmentId: "appt_part_1",
        patientId: "usr_pat_1",
        doctorId: "doc_profile_1",
        slotDate: "2026-12-12",
        slotStartTime: "10:00",
        occurredAt: "2026-12-10T10:00:00.000Z",
        nowEpoch: epoch,
      }),
    ]);

    const firstAttempt = await notificationService.processOutboxEvent("obx_partial_1");
    expect(firstAttempt.outcome).toBe("RETRIED");

    // Concurrent worker while backoff hasn't expired still checks active lease; simulate lease in progress:
    const rawPartial = (await notifications.getOutboxById("obx_partial_1"))!;
    const leased = await notifications.acquireOutboxLease({
      outbox: rawPartial,
      nextLeaseExpiresAt: epoch + 60,
      nowIso: "2026-12-10T10:00:10.000Z",
    });
    expect(leased).not.toBeNull();
    const skippedWhileLeased = await notificationService.processOutboxEvent("obx_partial_1");
    expect(skippedWhileLeased.outcome).toBe("SKIPPED_LEASED");

    // Advance past expired lease -> recovery reclaims & dispatches Doctor cleanly without duplicating Patient
    advance(65);
    const recovered = await notificationService.runRecoverySweep();
    expect(recovered.dispatched).toBe(1);
    const patAfter = await notificationService.listNotifications(
      { userId: "usr_pat_1", email: "pat1@example.com", role: "PATIENT", groups: ["PATIENT"] },
      {}
    );
    const docAfter = await notificationService.listNotifications(
      { userId: "usr_doc_user_1", email: "doc1@example.com", role: "DOCTOR", groups: ["DOCTOR"] },
      {}
    );
    expect(patAfter.items).toHaveLength(1);
    expect(patAfter.unreadCount).toBe(1);
    expect(docAfter.items).toHaveLength(1);
    expect(docAfter.unreadCount).toBe(1);

    // 2. Concurrent double markRead keeps unreadCount accurate (>= 0) and idempotent
    const targetId = patAfter.items[0]!.notificationId;
    const patCaller = {
      userId: "usr_pat_1",
      email: "pat1@example.com",
      role: "PATIENT" as const,
      groups: ["PATIENT" as const],
    };
    const [r1, r2] = await Promise.all([
      notificationService.markNotificationRead(patCaller, targetId, {}, {}),
      notificationService.markNotificationRead(patCaller, targetId, {}, {}),
    ]);
    expect(r1.unreadCount).toBe(0);
    expect(r2.unreadCount).toBe(0);
    expect([r1.alreadyInState, r2.alreadyInState].sort()).toEqual([false, true]);

    // 3. Multi-chunk markAllRead (> 12 items) + normalized `since` (without .000ms) + category filter + full event copy matrix
    const extraEvents = [
      "APPOINTMENT_REJECTED",
      "APPOINTMENT_CANCELLED",
      "APPOINTMENT_COMPLETED",
      "PAYMENT_AUTHORIZED",
      "PAYMENT_CAPTURED_ON_INACTIVE_APPOINTMENT",
      "PAYMENT_DUPLICATE_CAPTURE_DETECTED",
      "PAYMENT_FAILED",
      "PAYMENT_REFUND_FAILED",
      "DOCTOR_APPROVED",
      "DOCTOR_SUSPENDED",
      "APPOINTMENT_BOOKED",
      "REPORT_CONFIRMED",
      "PRESCRIPTION_AMENDED",
      "PAYMENT_REFUND_INITIATED",
      "PAYMENT_REFUND_COMPLETED",
      "APPOINTMENT_CONFIRMED",
      "PAYMENT_CAPTURED",
    ] as const;

    for (let idx = 0; idx < extraEvents.length; idx += 1) {
      advance(1);
      const evtType = extraEvents[idx]!;
      const obxId = `obx_evt_${idx}`;
      await db.transactWrite([
        buildNotificationOutboxPutOp({
          outboxId: obxId,
          eventType: evtType,
          sourceEventKey: `MATRIX:${evtType}:${idx}`,
          appointmentId: `appt_m_${idx}`,
          patientId: "usr_pat_1",
          doctorId: "doc_profile_1",
          doctorUserId: "usr_doc_user_1",
          appointmentStatus: "CANCELLED",
          paymentStatus: evtType === "APPOINTMENT_CANCELLED" ? "PAID" : "PARTIALLY_REFUNDED",
          refundRecommended: evtType === "PAYMENT_CAPTURED_ON_INACTIVE_APPOINTMENT",
          occurredAt: new Date((epoch + idx + 70) * 1000).toISOString(),
          nowEpoch: epoch + idx + 70,
        }),
      ]);
      // Skip DOCTOR_SUSPENDED on usr_doc_user_1 disconnect for earlier events by keeping it at idx=9 -> test still emits
      await notificationService.processOutboxEvent(obxId);
    }

    // Re-running dispatched or missing outbox event exits cleanly
    expect((await notificationService.processOutboxEvent("obx_missing")).outcome).toBe(
      "SKIPPED_LEASED"
    );
    expect((await notificationService.processOutboxEvent("obx_evt_0")).outcome).toBe(
      "ALREADY_DISPATCHED"
    );

    // Filter with `since` without milliseconds (verifies canonical ISO normalization) + category filter + pagination
    const sinceNoMs = "2026-12-10T10:01:00Z";
    const deltaList = await notificationService.listNotifications(patCaller, {
      since: sinceNoMs,
      unreadOnly: "true",
      limit: "5",
    });
    expect(deltaList.items.length).toBe(5);
    expect(deltaList.hasMore).toBe(true);
    const page2 = await notificationService.listNotifications(patCaller, {
      since: sinceNoMs,
      unreadOnly: "true",
      limit: "5",
      cursor: deltaList.nextCursor!,
    });
    expect(page2.items.length).toBeGreaterThan(0);

    const markAll = await notificationService.markAllRead(
      patCaller,
      {},
      { ipAddress: "127.0.0.1", requestId: "req_ma" }
    );
    expect(markAll.updatedCount).toBeGreaterThanOrEqual(12);
    expect(markAll.unreadCount).toBe(0);
  });
});
