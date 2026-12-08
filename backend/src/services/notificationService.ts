import { randomBytes } from "node:crypto";
import { z } from "zod";
import { requireRole } from "../middleware/auth.js";
import type { RateLimiter } from "../middleware/rateLimit.js";
import {
  buildNotificationEmail,
  type EmailProvider,
} from "../providers/emailProvider.js";
import { maskEmail } from "../security/otpCrypto.js";
import type { WebSocketPublisher } from "../providers/websocketProvider.js";
import type { AuditRepository } from "../repositories/auditRepository.js";
import type { DoctorRepository } from "../repositories/doctorRepository.js";
import type { IdempotencyService } from "../repositories/idempotencyRepository.js";
import {
  hashSourceEventKey,
  type NotificationCategory,
  type NotificationOutboxEventType,
  type NotificationOutboxRecord,
  type NotificationRecord,
  type NotificationRepository,
} from "../repositories/notificationRepository.js";
import type { UserRepository } from "../repositories/userRepository.js";
import type { DoctorService } from "./doctorService.js";
import {
  AppError,
  type AppointmentStatus,
  type AuthenticatedUser,
  type PaymentStatus,
  type UserRole,
} from "../types/common.js";

const TICKET_TTL_SECONDS = 30;
const OUTBOX_LEASE_SECONDS = 30;
const OUTBOX_TTL_SECONDS = 7 * 24 * 60 * 60;
const NOTIFICATION_TTL_SECONDS = 90 * 24 * 60 * 60;
const DEDUP_TTL_SECONDS = 30 * 24 * 60 * 60;
const CONNECTION_TTL_SECONDS = 2 * 60 * 60;
const MAX_OUTBOX_ATTEMPTS = 8;
const RECOVERY_BATCH_SIZE = 25;
const MAX_WS_MESSAGE_BYTES = 4096;

const TICKET_TOKEN_REGEX = /^[A-Za-z0-9_-]{32,64}$/;
const NOTIF_ID_REGEX = /^[A-Za-z0-9_-]{4,80}$/;

const emptyStrictBodySchema = z.object({}).strict();

const listNotificationsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).optional(),
    cursor: z.string().trim().max(1024).optional(),
    unreadOnly: z
      .enum(["true", "false"])
      .transform((v) => v === "true")
      .optional(),
    category: z
      .enum(["APPOINTMENT", "REPORT", "PRESCRIPTION", "PAYMENT", "SYSTEM"])
      .optional(),
    since: z
      .string()
      .trim()
      .refine((v) => !Number.isNaN(Date.parse(v)), "Invalid 'since' ISO timestamp")
      .optional(),
  })
  .strict();

const wsInboundMessageSchema = z
  .object({
    action: z.enum(["ping"]),
  })
  .strict();

export interface SanitizedNotificationView {
  notificationId: string;
  category: NotificationCategory;
  eventType: NotificationOutboxEventType;
  title: string;
  message: string;
  entityType: NotificationRecord["entityType"];
  entityId: string;
  appointmentId?: string;
  isRead: boolean;
  readAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationRecoverySweepResult {
  inspected: number;
  dispatched: number;
  retried: number;
  deadLettered: number;
  staleConnectionsRemoved: number;
}

interface RecipientMessageSpec {
  userId: string;
  role: UserRole;
  category: NotificationCategory;
  title: string;
  message: string;
  entityType: NotificationRecord["entityType"];
  entityId: string;
}

function toNotificationView(record: NotificationRecord): SanitizedNotificationView {
  return {
    notificationId: record.notificationId,
    category: record.category,
    eventType: record.eventType,
    title: record.title,
    message: record.message,
    entityType: record.entityType,
    entityId: record.entityId,
    ...(record.appointmentId ? { appointmentId: record.appointmentId } : {}),
    isRead: record.isRead,
    ...(record.readAt ? { readAt: record.readAt } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function buildCopyForRecipient(
  outbox: NotificationOutboxRecord,
  role: UserRole
): Omit<RecipientMessageSpec, "userId" | "role"> {
  const apptRef = outbox.appointmentId ?? "appointment";
  const slotNote =
    outbox.slotDate && outbox.slotStartTime
      ? ` (${outbox.slotDate} ${outbox.slotStartTime} IST)`
      : "";

  switch (outbox.eventType) {
    case "APPOINTMENT_BOOKED":
      return {
        category: "APPOINTMENT",
        title: role === "DOCTOR" ? "New Appointment Request" : "Appointment Requested",
        message:
          role === "DOCTOR"
            ? `A patient requested appointment ${apptRef}${slotNote}.`
            : `Your appointment request ${apptRef}${slotNote} is pending doctor confirmation.`,
        entityType: "APPOINTMENT",
        entityId: apptRef,
      };
    case "APPOINTMENT_CONFIRMED":
      return {
        category: "APPOINTMENT",
        title: "Appointment Confirmed",
        message: `Appointment ${apptRef}${slotNote} has been confirmed.`,
        entityType: "APPOINTMENT",
        entityId: apptRef,
      };
    case "APPOINTMENT_REJECTED":
      return {
        category: "APPOINTMENT",
        title: "Appointment Rejected",
        message: `Appointment ${apptRef}${slotNote} was declined.`,
        entityType: "APPOINTMENT",
        entityId: apptRef,
      };
    case "APPOINTMENT_CANCELLED":
      return {
        category: role === "ADMIN" ? "PAYMENT" : "APPOINTMENT",
        title:
          role === "ADMIN"
            ? "Paid Appointment Cancelled"
            : "Appointment Cancelled",
        message:
          role === "ADMIN"
            ? `Paid appointment ${apptRef} was cancelled; review refund eligibility.`
            : `Appointment ${apptRef}${slotNote} has been cancelled.`,
        entityType: "APPOINTMENT",
        entityId: apptRef,
      };
    case "APPOINTMENT_COMPLETED":
      return {
        category: "APPOINTMENT",
        title: "Appointment Completed",
        message: `Appointment ${apptRef}${slotNote} has been marked completed.`,
        entityType: "APPOINTMENT",
        entityId: apptRef,
      };
    case "REPORT_CONFIRMED":
      return {
        category: "REPORT",
        title: "Medical Report Ready",
        message: `A validated medical report is attached to appointment ${apptRef}.`,
        entityType: "REPORT",
        entityId: outbox.reportId ?? apptRef,
      };
    case "PRESCRIPTION_CREATED":
      return {
        category: "PRESCRIPTION",
        title: "Prescription Issued",
        message: `Prescription v${outbox.prescriptionVersion ?? 1} is available for appointment ${apptRef}.`,
        entityType: "PRESCRIPTION",
        entityId: outbox.prescriptionId ?? apptRef,
      };
    case "PRESCRIPTION_AMENDED":
      return {
        category: "PRESCRIPTION",
        title: "Prescription Updated",
        message: `Prescription v${outbox.prescriptionVersion ?? 2} was issued for appointment ${apptRef}.`,
        entityType: "PRESCRIPTION",
        entityId: outbox.prescriptionId ?? apptRef,
      };
    case "PAYMENT_ORDER_CREATED":
      return {
        category: "PAYMENT",
        title: "Payment Order Created",
        message: `Payment checkout initialized for appointment ${apptRef}.`,
        entityType: "PAYMENT",
        entityId: apptRef,
      };
    case "PAYMENT_AUTHORIZED":
      return {
        category: "PAYMENT",
        title: "Payment Authorized",
        message: `Payment for appointment ${apptRef} is authorized and awaiting capture confirmation.`,
        entityType: "PAYMENT",
        entityId: apptRef,
      };
    case "PAYMENT_CAPTURED":
      return {
        category: "PAYMENT",
        title: "Payment Completed",
        message: `Payment for appointment ${apptRef} has been verified and captured.`,
        entityType: "PAYMENT",
        entityId: apptRef,
      };
    case "PAYMENT_CAPTURED_ON_INACTIVE_APPOINTMENT":
      return {
        category: "PAYMENT",
        title:
          role === "ADMIN"
            ? "Action Needed: Late Payment Capture"
            : "Payment Captured on Inactive Appointment",
        message:
          role === "ADMIN"
            ? `Late payment captured for ${outbox.appointmentStatus ?? "inactive"} appointment ${apptRef}. Refund review recommended.`
            : `Payment was captured for cancelled/rejected appointment ${apptRef}. A refund review has been queued.`,
        entityType: "PAYMENT",
        entityId: apptRef,
      };
    case "PAYMENT_DUPLICATE_CAPTURE_DETECTED":
      return {
        category: "PAYMENT",
        title: "Alert: Duplicate Payment Capture",
        message: `Duplicate Razorpay capture detected on appointment ${apptRef}. Review refund queue.`,
        entityType: "PAYMENT",
        entityId: apptRef,
      };
    case "PAYMENT_FAILED":
      return {
        category: "PAYMENT",
        title: "Payment Failed",
        message: `Payment attempt for appointment ${apptRef} did not succeed. You may retry payment.`,
        entityType: "PAYMENT",
        entityId: apptRef,
      };
    case "PAYMENT_REFUND_INITIATED":
      return {
        category: "PAYMENT",
        title: "Refund Initiated",
        message: `Refund processing started for appointment ${apptRef}.`,
        entityType: "PAYMENT",
        entityId: apptRef,
      };
    case "PAYMENT_REFUND_COMPLETED":
      return {
        category: "PAYMENT",
        title:
          outbox.paymentStatus === "PARTIALLY_REFUNDED"
            ? "Partial Refund Processed"
            : "Refund Completed",
        message:
          outbox.paymentStatus === "PARTIALLY_REFUNDED"
            ? `A partial refund was processed for appointment ${apptRef}.`
            : `Full refund processed for appointment ${apptRef}.`,
        entityType: "PAYMENT",
        entityId: apptRef,
      };
    case "PAYMENT_REFUND_FAILED":
      return {
        category: "PAYMENT",
        title: "Refund Recovery Needed",
        message: `Refund processing failed for appointment ${apptRef}. Inspect payment reconciliation queue.`,
        entityType: "PAYMENT",
        entityId: apptRef,
      };
    case "DOCTOR_APPROVED":
      return {
        category: "SYSTEM",
        title: "Doctor Account Approved",
        message: "Your doctor profile has been approved. You can now manage availability slots and appointments.",
        entityType: "DOCTOR",
        entityId: outbox.doctorId ?? "doctor",
      };
    case "DOCTOR_SUSPENDED":
      return {
        category: "SYSTEM",
        title: "Doctor Account Suspended",
        message: "Your doctor privileges were suspended by an administrator.",
        entityType: "DOCTOR",
        entityId: outbox.doctorId ?? "doctor",
      };
    case "DOCTOR_REJECTED":
      return {
        category: "SYSTEM",
        title: "Doctor Application Rejected",
        message: "Your doctor registration was rejected by an administrator.",
        entityType: "DOCTOR",
        entityId: outbox.doctorId ?? "doctor",
      };
  }
}

export class NotificationService {
  constructor(
    private readonly deps: {
      notifications: NotificationRepository;
      users: UserRepository;
      doctors: DoctorRepository;
      doctorService: DoctorService;
      audits: AuditRepository;
      wsPublisher: WebSocketPublisher;
      idempotency?: IdempotencyService;
      rateLimiter?: RateLimiter;
      emailProvider?: EmailProvider;
      enableNotificationEmails?: boolean;
      wsEndpoint?: string;
      nowSeconds?: () => number;
    }
  ) {}

  private nowEpoch(): number {
    return this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000);
  }

  private nowIso(epoch = this.nowEpoch()): string {
    return new Date(epoch * 1000).toISOString();
  }

  private async resolveAuthorizedRecipients(
    outbox: NotificationOutboxRecord
  ): Promise<RecipientMessageSpec[]> {
    const recipientByUserId = new Map<string, UserRole>();

    const addRecipient = (userId: string | undefined, role: UserRole) => {
      if (!userId) return;
      if (!recipientByUserId.has(userId)) {
        recipientByUserId.set(userId, role);
      }
    };

    const resolveApprovedDoctorUserId = async (): Promise<string | undefined> => {
      if (!outbox.doctorId) return outbox.doctorUserId;
      const doc = await this.deps.doctors.getDoctorById(outbox.doctorId);
      if (!doc || doc.approvalStatus !== "APPROVED") {
        return undefined;
      }
      return doc.userId;
    };

    switch (outbox.eventType) {
      case "APPOINTMENT_BOOKED":
      case "APPOINTMENT_CONFIRMED":
      case "APPOINTMENT_REJECTED":
      case "APPOINTMENT_COMPLETED":
      case "REPORT_CONFIRMED":
      case "PRESCRIPTION_CREATED":
      case "PRESCRIPTION_AMENDED":
      case "PAYMENT_CAPTURED": {
        addRecipient(outbox.patientId, "PATIENT");
        addRecipient(await resolveApprovedDoctorUserId(), "DOCTOR");
        break;
      }
      case "APPOINTMENT_CANCELLED": {
        addRecipient(outbox.patientId, "PATIENT");
        addRecipient(await resolveApprovedDoctorUserId(), "DOCTOR");
        if (outbox.paymentStatus === "PAID") {
          const admins = await this.deps.users.listActiveAdminUserIds();
          for (const adminId of admins) addRecipient(adminId, "ADMIN");
        }
        break;
      }
      case "PAYMENT_ORDER_CREATED":
      case "PAYMENT_AUTHORIZED":
      case "PAYMENT_FAILED": {
        addRecipient(outbox.patientId, "PATIENT");
        break;
      }
      case "PAYMENT_CAPTURED_ON_INACTIVE_APPOINTMENT":
      case "PAYMENT_REFUND_INITIATED":
      case "PAYMENT_REFUND_COMPLETED": {
        addRecipient(outbox.patientId, "PATIENT");
        const admins = await this.deps.users.listActiveAdminUserIds();
        for (const adminId of admins) addRecipient(adminId, "ADMIN");
        break;
      }
      case "PAYMENT_DUPLICATE_CAPTURE_DETECTED":
      case "PAYMENT_REFUND_FAILED": {
        const admins = await this.deps.users.listActiveAdminUserIds();
        for (const adminId of admins) addRecipient(adminId, "ADMIN");
        break;
      }
      case "DOCTOR_APPROVED":
      case "DOCTOR_SUSPENDED":
      case "DOCTOR_REJECTED": {
        if (outbox.doctorUserId) {
          addRecipient(outbox.doctorUserId, "DOCTOR");
        } else if (outbox.doctorId) {
          const doc = await this.deps.doctors.getDoctorById(outbox.doctorId);
          addRecipient(doc?.userId, "DOCTOR");
        }
        break;
      }
    }

    const specs: RecipientMessageSpec[] = [];
    for (const [userId, role] of recipientByUserId.entries()) {
      const copy = buildCopyForRecipient(outbox, role);
      specs.push({
        userId,
        role,
        ...copy,
      });
    }
    return specs;
  }

  private async pushToUserConnections(
    userId: string,
    payload: unknown,
    nowEpoch: number
  ): Promise<number> {
    const connections = await this.deps.notifications.listUserConnections(userId, nowEpoch);
    let staleRemoved = 0;

    for (const conn of connections) {
      const sendResult = await this.deps.wsPublisher.sendToConnection(
        conn.connectionId,
        payload
      );
      if (sendResult === "GONE") {
        await this.deps.notifications.removeConnection(conn.connectionId);
        staleRemoved += 1;
      }
    }
    return staleRemoved;
  }

  async revokeUserConnections(userId: string): Promise<number> {
    const nowEpoch = this.nowEpoch();
    await this.deps.notifications.revokeUserTickets(userId);
    const conns = await this.deps.notifications.listUserConnections(userId, nowEpoch);
    for (const conn of conns) {
      await this.deps.notifications.removeConnection(conn.connectionId);
      try {
        await this.deps.wsPublisher.closeConnection(conn.connectionId);
      } catch {
        // DB session is already deleted; ignore transient close failure
      }
    }
    return conns.length;
  }

  async processOutboxEvent(outboxId: string): Promise<{
    outcome: "DISPATCHED" | "ALREADY_DISPATCHED" | "SKIPPED_LEASED" | "RETRIED" | "DEAD_LETTER";
    staleConnectionsRemoved: number;
  }> {
    const nowEpoch = this.nowEpoch();
    const nowIso = this.nowIso(nowEpoch);

    const existing = await this.deps.notifications.getOutboxById(outboxId);
    if (!existing) {
      return { outcome: "SKIPPED_LEASED", staleConnectionsRemoved: 0 };
    }
    if (existing.status === "DISPATCHED") {
      return { outcome: "ALREADY_DISPATCHED", staleConnectionsRemoved: 0 };
    }
    if (existing.status === "DEAD_LETTER") {
      return { outcome: "DEAD_LETTER", staleConnectionsRemoved: 0 };
    }
    if (existing.status === "PROCESSING" && existing.leaseExpiresAt > nowEpoch) {
      return { outcome: "SKIPPED_LEASED", staleConnectionsRemoved: 0 };
    }

    const leased = await this.deps.notifications.acquireOutboxLease({
      outbox: existing,
      nextLeaseExpiresAt: nowEpoch + OUTBOX_LEASE_SECONDS,
      nowIso,
    });
    if (!leased) {
      return { outcome: "SKIPPED_LEASED", staleConnectionsRemoved: 0 };
    }

    let staleConnectionsRemoved = 0;
    try {
      if (
        (leased.eventType === "DOCTOR_SUSPENDED" || leased.eventType === "DOCTOR_REJECTED") &&
        leased.doctorUserId
      ) {
        await this.revokeUserConnections(leased.doctorUserId);
      }

      const recipients = await this.resolveAuthorizedRecipients(leased);
      const isTransientSyncOnly = leased.eventType === "PAYMENT_ORDER_CREATED";
      const createdEmailSpecs: RecipientMessageSpec[] = [];

      for (const spec of recipients) {
        const entityEvent = {
          entityType: spec.entityType,
          entityId: spec.entityId,
          ...(leased.appointmentId ? { appointmentId: leased.appointmentId } : {}),
          ...(leased.appointmentStatus
            ? { appointmentStatus: leased.appointmentStatus }
            : {}),
          ...(leased.paymentStatus ? { paymentStatus: leased.paymentStatus } : {}),
          ...(leased.prescriptionVersion !== undefined
            ? { prescriptionVersion: leased.prescriptionVersion }
            : {}),
        };

        if (isTransientSyncOnly) {
          staleConnectionsRemoved += await this.pushToUserConnections(
            spec.userId,
            {
              type: "entity.updated",
              eventType: leased.eventType,
              entityEvent,
              serverTime: nowIso,
            },
            nowEpoch
          );
          continue;
        }

        const notifId = `ntf_${hashSourceEventKey(`${spec.userId}:${leased.sourceEventKey}`).slice(0, 20)}`;
        const createdAt = leased.occurredAt;
        const notifRecord: NotificationRecord = {
          PK: `USER#${spec.userId}`,
          SK: `NOTIF#${createdAt}#${notifId}`,
          entityKind: "IN_APP_NOTIFICATION",
          notificationId: notifId,
          userId: spec.userId,
          category: spec.category,
          eventType: leased.eventType,
          title: spec.title,
          message: spec.message,
          entityType: spec.entityType,
          entityId: spec.entityId,
          ...(leased.appointmentId ? { appointmentId: leased.appointmentId } : {}),
          isRead: false,
          sourceEventKey: leased.sourceEventKey,
          createdAt,
          updatedAt: nowIso,
          ttl: nowEpoch + NOTIFICATION_TTL_SECONDS,
        };

        const persisted = await this.deps.notifications.persistRecipientNotificationAtomic({
          notification: notifRecord,
          dedupTtl: nowEpoch + DEDUP_TTL_SECONDS,
        });

        if (persisted.created) {
          staleConnectionsRemoved += await this.pushToUserConnections(
            spec.userId,
            {
              type: "notification.created",
              notification: toNotificationView(notifRecord),
              unreadCount: Math.max(0, persisted.summary.unreadCount),
              entityEvent,
              serverTime: nowIso,
            },
            nowEpoch
          );
          if (
            spec.category === "APPOINTMENT" ||
            spec.category === "REPORT" ||
            spec.category === "PRESCRIPTION"
          ) {
            createdEmailSpecs.push(spec);
          }
        }
      }

      if (
        this.deps.enableNotificationEmails &&
        this.deps.emailProvider &&
        createdEmailSpecs.length > 0
      ) {
        await this.dispatchEmailNotifications(leased, createdEmailSpecs);
      }

      await this.deps.notifications.markOutboxDispatched({
        outbox: leased,
        ttl: nowEpoch + OUTBOX_TTL_SECONDS,
        nowIso,
      });

      return { outcome: "DISPATCHED", staleConnectionsRemoved };
    } catch (err) {
      const nextAttempts = leased.attempts + 1;
      const deadLetter = nextAttempts >= MAX_OUTBOX_ATTEMPTS;
      const backoffSeconds = 30 * Math.pow(2, nextAttempts - 1);
      await this.deps.notifications.renewOutboxBackoffOrDeadLetter({
        outbox: leased,
        nextAttempts,
        nextRetryAt: deadLetter ? 0 : nowEpoch + backoffSeconds,
        deadLetter,
        lastError: err instanceof Error ? err.message : "Notification dispatch failed",
        nowIso,
      });
      return {
        outcome: deadLetter ? "DEAD_LETTER" : "RETRIED",
        staleConnectionsRemoved,
      };
    }
  }

  private async dispatchEmailNotifications(
    outbox: NotificationOutboxRecord,
    specs: RecipientMessageSpec[]
  ): Promise<void> {
    if (!this.deps.emailProvider) return;
    for (const spec of specs) {
      const user = await this.deps.users.getByUserId(spec.userId);
      const email = user?.email?.trim().toLowerCase();
      if (!email || !email.includes("@")) {
        continue;
      }
      const payload = buildNotificationEmail({
        category: spec.category,
        title: spec.title,
        message: spec.message,
        appointmentId: outbox.appointmentId,
      });
      try {
        await this.deps.emailProvider.sendEmail({
          to: email,
          ...payload,
        });
        console.info(
          JSON.stringify({
            event: "NOTIFICATION_EMAIL_SENT",
            eventType: outbox.eventType,
            category: spec.category,
            emailHint: maskEmail(email),
          })
        );
      } catch (err) {
        const errorName = err instanceof Error ? err.name : "Error";
        console.warn(
          JSON.stringify({
            event: "NOTIFICATION_EMAIL_FAILED",
            eventType: outbox.eventType,
            category: spec.category,
            emailHint: maskEmail(email),
            errorName,
          })
        );
      }
    }
  }

  async runRecoverySweep(): Promise<NotificationRecoverySweepResult> {
    const nowEpoch = this.nowEpoch();
    const due = await this.deps.notifications.listDueOutboxEvents(
      nowEpoch,
      RECOVERY_BATCH_SIZE
    );
    const result: NotificationRecoverySweepResult = {
      inspected: due.length,
      dispatched: 0,
      retried: 0,
      deadLettered: 0,
      staleConnectionsRemoved: 0,
    };

    for (const outbox of due) {
      const processed = await this.processOutboxEvent(outbox.outboxId);
      result.staleConnectionsRemoved += processed.staleConnectionsRemoved;
      if (processed.outcome === "DISPATCHED") result.dispatched += 1;
      else if (processed.outcome === "RETRIED") result.retried += 1;
      else if (processed.outcome === "DEAD_LETTER") result.deadLettered += 1;
    }

    return result;
  }

  async issueWebSocketTicket(
    caller: AuthenticatedUser,
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<{ ticket: string; expiresInSeconds: number; wsEndpoint: string }> {
    requireRole(caller, ["PATIENT", "DOCTOR", "ADMIN"]);
    emptyStrictBodySchema.parse(rawBody ?? {});
    const nowEpoch = this.nowEpoch();

    if (this.deps.rateLimiter) {
      await this.deps.rateLimiter.enforce({
        policy: { scope: "ws_ticket", maxRequests: 30, windowSeconds: 60 },
        identifier: caller.userId,
        nowSeconds: nowEpoch,
      });
    }

    const user = await this.deps.users.getByUserId(caller.userId);
    if (!user || user.status !== "CONFIRMED" || user.approvalStatus === "SUSPENDED") {
      throw new AppError(403, "FORBIDDEN", "Account is not active for real-time access");
    }

    let verifiedDoctorId: string | undefined;
    if (caller.role === "DOCTOR") {
      const doctor = await this.deps.doctorService.requireApprovedDoctor(caller);
      verifiedDoctorId = doctor.doctorId;
    }

    const rawTicket = randomBytes(32).toString("base64url");
    await this.deps.notifications.createWebSocketTicket({
      rawTicket,
      userId: caller.userId,
      role: caller.role,
      ...(verifiedDoctorId ? { doctorId: verifiedDoctorId } : {}),
      nowEpoch,
      ttlSeconds: TICKET_TTL_SECONDS,
    });

    return {
      ticket: rawTicket,
      expiresInSeconds: TICKET_TTL_SECONDS,
      wsEndpoint: this.deps.wsEndpoint ?? "",
    };
  }

  async connectWebSocket(params: {
    connectionId: string;
    queryParams?: Record<string, string | undefined>;
    ipAddress?: string;
    requestId: string;
  }): Promise<{ statusCode: number; body: string }> {
    const nowEpoch = this.nowEpoch();
    const nowIso = this.nowIso(nowEpoch);

    // Explicitly reject attempts to spoof userId or role via query parameters
    if (params.queryParams?.userId || params.queryParams?.role || params.queryParams?.token) {
      await this.deps.audits.record({
        actorId: "ANONYMOUS",
        actorRole: "SYSTEM",
        action: "WS_CONNECT_REJECTED",
        entityType: "WEBSOCKET_CONNECTION",
        entityId: params.connectionId,
        after: { reason: "DISALLOWED_QUERY_PARAM" },
        ipAddress: params.ipAddress,
        requestId: params.requestId,
        now: new Date(nowIso),
      });
      return { statusCode: 401, body: "Unauthorized" };
    }

    const rawTicket = params.queryParams?.ticket?.trim() ?? "";
    if (!TICKET_TOKEN_REGEX.test(rawTicket)) {
      await this.deps.audits.record({
        actorId: "ANONYMOUS",
        actorRole: "SYSTEM",
        action: "WS_CONNECT_REJECTED",
        entityType: "WEBSOCKET_CONNECTION",
        entityId: params.connectionId,
        after: { reason: "MALFORMED_OR_MISSING_TICKET" },
        ipAddress: params.ipAddress,
        requestId: params.requestId,
        now: new Date(nowIso),
      });
      return { statusCode: 401, body: "Unauthorized" };
    }

    const redeemed = await this.deps.notifications.redeemWebSocketTicketAtomically({
      rawTicket,
      connectionId: params.connectionId,
      nowEpoch,
    });
    if (!redeemed) {
      await this.deps.audits.record({
        actorId: "ANONYMOUS",
        actorRole: "SYSTEM",
        action: "WS_CONNECT_REJECTED",
        entityType: "WEBSOCKET_CONNECTION",
        entityId: params.connectionId,
        after: { reason: "INVALID_EXPIRED_REUSED_OR_REVOKED_TICKET" },
        ipAddress: params.ipAddress,
        requestId: params.requestId,
        now: new Date(nowIso),
      });
      return { statusCode: 401, body: "Unauthorized" };
    }

    const user = await this.deps.users.getByUserId(redeemed.userId);
    if (!user || user.status !== "CONFIRMED" || user.approvalStatus === "SUSPENDED") {
      await this.deps.audits.record({
        actorId: redeemed.userId,
        actorRole: redeemed.role,
        action: "WS_CONNECT_REJECTED",
        entityType: "WEBSOCKET_CONNECTION",
        entityId: params.connectionId,
        after: { reason: "USER_INACTIVE_OR_SUSPENDED" },
        ipAddress: params.ipAddress,
        requestId: params.requestId,
        now: new Date(nowIso),
      });
      return { statusCode: 403, body: "Forbidden" };
    }

    if (redeemed.role === "DOCTOR") {
      const doctor = await this.deps.doctors.getDoctorByUserId(redeemed.userId);
      if (!doctor || doctor.approvalStatus !== "APPROVED") {
        await this.deps.audits.record({
          actorId: redeemed.userId,
          actorRole: redeemed.role,
          action: "WS_CONNECT_REJECTED",
          entityType: "WEBSOCKET_CONNECTION",
          entityId: params.connectionId,
          after: { reason: "DOCTOR_NOT_APPROVED" },
          ipAddress: params.ipAddress,
          requestId: params.requestId,
          now: new Date(nowIso),
        });
        return { statusCode: 403, body: "Forbidden" };
      }
    }

    const evicted = await this.deps.notifications.registerConnection({
      connectionId: params.connectionId,
      userId: redeemed.userId,
      role: redeemed.role,
      ...(redeemed.doctorId ? { doctorId: redeemed.doctorId } : {}),
      nowEpoch,
      ttlSeconds: CONNECTION_TTL_SECONDS,
    });
    for (const oldConnId of evicted) {
      await this.deps.wsPublisher.closeConnection(oldConnId);
    }

    return { statusCode: 200, body: "Connected" };
  }

  async disconnectWebSocket(connectionId: string): Promise<{ statusCode: number; body: string }> {
    await this.deps.notifications.removeConnection(connectionId);
    return { statusCode: 200, body: "Disconnected" };
  }

  async handleWebSocketMessage(params: {
    connectionId: string;
    rawBody?: string;
  }): Promise<{ statusCode: number; body: string }> {
    const raw = params.rawBody ?? "";
    if (Buffer.byteLength(raw, "utf8") > MAX_WS_MESSAGE_BYTES) {
      return { statusCode: 413, body: "Payload too large" };
    }

    const nowEpoch = this.nowEpoch();
    const conn = await this.deps.notifications.getConnection(params.connectionId);
    if (!conn || conn.ttl <= nowEpoch) {
      if (conn) {
        await this.deps.notifications.removeConnection(params.connectionId);
      }
      return { statusCode: 401, body: "Connection not authorized" };
    }

    let parsed: unknown;
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      return { statusCode: 400, body: "Invalid JSON frame" };
    }

    const validated = wsInboundMessageSchema.safeParse(parsed);
    if (!validated.success) {
      return { statusCode: 400, body: "Unsupported WebSocket action" };
    }

    await this.deps.notifications.refreshConnectionTtl({
      connectionId: params.connectionId,
      nowEpoch,
      ttlSeconds: CONNECTION_TTL_SECONDS,
    });

    const sendRes = await this.deps.wsPublisher.sendToConnection(params.connectionId, {
      type: "pong",
      serverTime: this.nowIso(nowEpoch),
    });
    if (sendRes === "GONE") {
      await this.deps.notifications.removeConnection(params.connectionId);
    }

    return { statusCode: 200, body: "OK" };
  }

  async listNotifications(
    caller: AuthenticatedUser,
    rawQuery: Record<string, string>
  ): Promise<{
    items: SanitizedNotificationView[];
    unreadCount: number;
    nextCursor?: string;
    hasMore: boolean;
    pageBudgetExhausted: boolean;
    serverTime: string;
  }> {
    requireRole(caller, ["PATIENT", "DOCTOR", "ADMIN"]);
    const query = listNotificationsQuerySchema.parse(rawQuery);
    const nowIso = this.nowIso();

    const normalizedSince = query.since
      ? new Date(Date.parse(query.since)).toISOString()
      : undefined;

    const [page, summary] = await Promise.all([
      this.deps.notifications.listUserNotifications({
        userId: caller.userId,
        unreadOnly: query.unreadOnly,
        category: query.category,
        sinceIso: normalizedSince,
        limit: query.limit,
        cursor: query.cursor,
      }),
      this.deps.notifications.getUnreadSummary(caller.userId),
    ]);

    return {
      items: page.items.map(toNotificationView),
      unreadCount: Math.max(0, summary?.unreadCount ?? 0),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      hasMore: page.hasMore,
      pageBudgetExhausted: page.pageBudgetExhausted,
      serverTime: nowIso,
    };
  }

  async getUnreadCount(caller: AuthenticatedUser): Promise<{
    unreadCount: number;
    lastNotificationAt?: string;
    serverTime: string;
  }> {
    requireRole(caller, ["PATIENT", "DOCTOR", "ADMIN"]);
    const summary = await this.deps.notifications.getUnreadSummary(caller.userId);
    return {
      unreadCount: Math.max(0, summary?.unreadCount ?? 0),
      ...(summary?.lastNotificationAt
        ? { lastNotificationAt: summary.lastNotificationAt }
        : {}),
      serverTime: this.nowIso(),
    };
  }

  private async setReadState(
    caller: AuthenticatedUser,
    notificationId: string,
    desiredRead: boolean,
    rawBody: unknown,
    meta: { idempotencyKey?: string }
  ): Promise<{
    notification: SanitizedNotificationView;
    unreadCount: number;
    alreadyInState: boolean;
    replayed: boolean;
  }> {
    requireRole(caller, ["PATIENT", "DOCTOR", "ADMIN"]);
    emptyStrictBodySchema.parse(rawBody ?? {});
    if (!NOTIF_ID_REGEX.test(notificationId)) {
      throw new AppError(400, "BAD_REQUEST", "Invalid notification ID format");
    }

    if (this.deps.rateLimiter) {
      await this.deps.rateLimiter.enforce({
        policy: { scope: "notification_mutate", maxRequests: 60, windowSeconds: 60 },
        identifier: caller.userId,
        nowSeconds: this.nowEpoch(),
      });
    }

    const executeMutation = async () => {
      const result = await this.deps.notifications.setReadStateAtomic({
        userId: caller.userId,
        notificationId,
        desiredRead,
        nowIso: this.nowIso(),
      });
      if (!result.notification) {
        throw new AppError(404, "NOT_FOUND", "Notification not found");
      }
      return {
        notification: toNotificationView(result.notification),
        unreadCount: result.unreadCount,
        alreadyInState: result.alreadyInState,
      };
    };

    if (this.deps.idempotency && meta.idempotencyKey) {
      const outcome = await this.deps.idempotency.execute({
        userId: caller.userId,
        operationId: meta.idempotencyKey,
        method: "PATCH",
        path: `/notifications/${notificationId}/${desiredRead ? "read" : "unread"}`,
        body: {},
        statusCode: 200,
        run: executeMutation,
      });
      return { ...outcome.result, replayed: outcome.replayed };
    }

    const result = await executeMutation();
    return { ...result, replayed: false };
  }

  async markNotificationRead(
    caller: AuthenticatedUser,
    notificationId: string,
    rawBody: unknown,
    meta: { idempotencyKey?: string }
  ) {
    return this.setReadState(caller, notificationId, true, rawBody, meta);
  }

  async markNotificationUnread(
    caller: AuthenticatedUser,
    notificationId: string,
    rawBody: unknown,
    meta: { idempotencyKey?: string }
  ) {
    return this.setReadState(caller, notificationId, false, rawBody, meta);
  }

  async markAllRead(
    caller: AuthenticatedUser,
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<{ updatedCount: number; unreadCount: number; hasMore: boolean }> {
    requireRole(caller, ["PATIENT", "DOCTOR", "ADMIN"]);
    emptyStrictBodySchema.parse(rawBody ?? {});
    const nowEpoch = this.nowEpoch();
    const nowIso = this.nowIso(nowEpoch);

    if (this.deps.rateLimiter) {
      await this.deps.rateLimiter.enforce({
        policy: { scope: "notification_read_all", maxRequests: 20, windowSeconds: 60 },
        identifier: caller.userId,
        nowSeconds: nowEpoch,
      });
    }

    const result = await this.deps.notifications.markAllReadBounded({
      userId: caller.userId,
      nowIso,
    });

    if (result.updatedCount > 0) {
      await this.deps.audits.record({
        actorId: caller.userId,
        actorRole: caller.role,
        action: "NOTIFICATIONS_MARK_ALL_READ",
        entityType: "NOTIFICATION_SUMMARY",
        entityId: caller.userId,
        after: {
          updatedCount: result.updatedCount,
          unreadCount: result.unreadCount,
        },
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        now: new Date(nowIso),
      });
    }

    return result;
  }
}

export interface DispatchableOutboxContext {
  appointmentId?: string;
  patientId?: string;
  doctorId?: string;
  doctorUserId?: string;
  appointmentStatus?: AppointmentStatus;
  paymentStatus?: PaymentStatus;
}
