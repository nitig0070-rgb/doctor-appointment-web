import { createHash } from "node:crypto";
import {
  queryWithFilterPagination,
  type DynamoDbAdapter,
  type DynamoItem,
  type TransactOperation,
} from "./dynamoAdapter.js";
import type { AppointmentStatus, PaymentStatus, UserRole } from "../types/common.js";

export type NotificationOutboxEventType =
  | "APPOINTMENT_BOOKED"
  | "APPOINTMENT_CONFIRMED"
  | "APPOINTMENT_REJECTED"
  | "APPOINTMENT_CANCELLED"
  | "APPOINTMENT_COMPLETED"
  | "REPORT_CONFIRMED"
  | "PRESCRIPTION_CREATED"
  | "PRESCRIPTION_AMENDED"
  | "PAYMENT_ORDER_CREATED"
  | "PAYMENT_AUTHORIZED"
  | "PAYMENT_CAPTURED"
  | "PAYMENT_CAPTURED_ON_INACTIVE_APPOINTMENT"
  | "PAYMENT_DUPLICATE_CAPTURE_DETECTED"
  | "PAYMENT_FAILED"
  | "PAYMENT_REFUND_INITIATED"
  | "PAYMENT_REFUND_COMPLETED"
  | "PAYMENT_REFUND_FAILED"
  | "DOCTOR_APPROVED"
  | "DOCTOR_SUSPENDED"
  | "DOCTOR_REJECTED";

export type NotificationCategory =
  | "APPOINTMENT"
  | "REPORT"
  | "PRESCRIPTION"
  | "PAYMENT"
  | "SYSTEM";

export type OutboxStatus = "PENDING" | "PROCESSING" | "DISPATCHED" | "DEAD_LETTER";

export interface NotificationOutboxRecord extends DynamoItem {
  entityKind: "NOTIFICATION_OUTBOX";
  outboxId: string;
  eventType: NotificationOutboxEventType;
  sourceEventKey: string;
  appointmentId?: string;
  patientId?: string;
  doctorId?: string;
  doctorUserId?: string;
  reportId?: string;
  prescriptionId?: string;
  prescriptionVersion?: number;
  appointmentStatus?: AppointmentStatus;
  paymentStatus?: PaymentStatus;
  refundRecommended?: boolean;
  slotDate?: string;
  slotStartTime?: string;
  status: OutboxStatus;
  attempts: number;
  leaseExpiresAt: number;
  nextRetryAt: number;
  lastError?: string;
  occurredAt: string;
  updatedAt: string;
  ttl?: number;
}

export interface NotificationOutboxEventInput {
  outboxId: string;
  eventType: NotificationOutboxEventType;
  sourceEventKey: string;
  appointmentId?: string;
  patientId?: string;
  doctorId?: string;
  doctorUserId?: string;
  reportId?: string;
  prescriptionId?: string;
  prescriptionVersion?: number;
  appointmentStatus?: AppointmentStatus;
  paymentStatus?: PaymentStatus;
  refundRecommended?: boolean;
  slotDate?: string;
  slotStartTime?: string;
  occurredAt: string;
  nowEpoch: number;
}

export interface NotificationRecord extends DynamoItem {
  entityKind: "IN_APP_NOTIFICATION";
  notificationId: string;
  userId: string;
  category: NotificationCategory;
  eventType: NotificationOutboxEventType;
  title: string;
  message: string;
  entityType: "APPOINTMENT" | "REPORT" | "PRESCRIPTION" | "PAYMENT" | "DOCTOR";
  entityId: string;
  appointmentId?: string;
  isRead: boolean;
  readAt?: string;
  sourceEventKey: string;
  createdAt: string;
  updatedAt: string;
  ttl: number;
}

export interface NotificationPointerRecord extends DynamoItem {
  entityKind: "NOTIFICATION_POINTER";
  notificationId: string;
  userId: string;
  targetSk: string;
  isRead: boolean;
  createdAt: string;
  updatedAt: string;
  ttl: number;
}

export interface NotificationSummaryRecord extends DynamoItem {
  entityKind: "NOTIFICATION_SUMMARY";
  userId: string;
  unreadCount: number;
  lastNotificationAt?: string;
  updatedAt: string;
}

export interface NotificationDedupRecord extends DynamoItem {
  entityKind: "NOTIFICATION_DEDUP";
  userId: string;
  sourceEventHash: string;
  createdAt: string;
  ttl: number;
}

export interface WebSocketTicketRecord extends DynamoItem {
  entityKind: "WS_TICKET";
  ticketHash: string;
  userId: string;
  role: UserRole;
  doctorId?: string;
  used: boolean;
  revoked: boolean;
  issuedAt: string;
  expiresAt: number;
  usedAt?: string;
  connectionId?: string;
  ttl: number;
}

export interface WebSocketConnectionRecord extends DynamoItem {
  entityKind: "WS_CONNECTION";
  connectionId: string;
  userId: string;
  role: UserRole;
  doctorId?: string;
  connectedAt: string;
  lastSeenAt: string;
  ttl: number;
}

export function padOutboxEpochSeconds(epochSeconds: number): string {
  return String(Math.max(0, Math.floor(epochSeconds))).padStart(12, "0");
}

export function hashSourceEventKey(sourceEventKey: string): string {
  return createHash("sha256").update(sourceEventKey, "utf8").digest("hex").slice(0, 32);
}

export function hashWebSocketTicket(ticket: string): string {
  return createHash("sha256").update(ticket, "utf8").digest("hex");
}

export function isDynamoConditionFailure(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const candidate = err as { name?: string; code?: string; message?: string };
  return (
    candidate.name === "ConditionalCheckFailedException" ||
    candidate.name === "TransactionCanceledException" ||
    candidate.code === "CONFLICT"
  );
}

/**
 * Pure transaction builder allowing every domain repository to commit a durable outbox event
 * atomically alongside its primary DynamoDB state transition without extra DB calls.
 */
export function buildNotificationOutboxPutOp(
  input: NotificationOutboxEventInput
): TransactOperation {
  const item: NotificationOutboxRecord = {
    PK: `NOTIF_OUTBOX#${input.outboxId}`,
    SK: "META",
    GSI1PK: "NOTIF_OUTBOX#PENDING",
    GSI1SK: `LEASE#${padOutboxEpochSeconds(input.nowEpoch)}#${input.outboxId}`,
    entityKind: "NOTIFICATION_OUTBOX",
    outboxId: input.outboxId,
    eventType: input.eventType,
    sourceEventKey: input.sourceEventKey,
    ...(input.appointmentId ? { appointmentId: input.appointmentId } : {}),
    ...(input.patientId ? { patientId: input.patientId } : {}),
    ...(input.doctorId ? { doctorId: input.doctorId } : {}),
    ...(input.doctorUserId ? { doctorUserId: input.doctorUserId } : {}),
    ...(input.reportId ? { reportId: input.reportId } : {}),
    ...(input.prescriptionId ? { prescriptionId: input.prescriptionId } : {}),
    ...(input.prescriptionVersion !== undefined
      ? { prescriptionVersion: input.prescriptionVersion }
      : {}),
    ...(input.appointmentStatus ? { appointmentStatus: input.appointmentStatus } : {}),
    ...(input.paymentStatus ? { paymentStatus: input.paymentStatus } : {}),
    ...(input.refundRecommended !== undefined
      ? { refundRecommended: input.refundRecommended }
      : {}),
    ...(input.slotDate ? { slotDate: input.slotDate } : {}),
    ...(input.slotStartTime ? { slotStartTime: input.slotStartTime } : {}),
    status: "PENDING",
    attempts: 0,
    leaseExpiresAt: input.nowEpoch,
    nextRetryAt: input.nowEpoch,
    occurredAt: input.occurredAt,
    updatedAt: input.occurredAt,
  };

  return {
    put: {
      item,
      conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
    },
  };
}

export class NotificationRepository {
  constructor(private readonly db: DynamoDbAdapter) {}

  async getOutboxById(outboxId: string): Promise<NotificationOutboxRecord | null> {
    return this.db.get<NotificationOutboxRecord>({
      PK: `NOTIF_OUTBOX#${outboxId}`,
      SK: "META",
    });
  }

  async listDueOutboxEvents(
    nowEpoch: number,
    limit = 25
  ): Promise<NotificationOutboxRecord[]> {
    const res = await this.db.query<NotificationOutboxRecord>({
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk AND GSI1SK BETWEEN :low AND :high",
      expressionAttributeValues: {
        ":pk": "NOTIF_OUTBOX#PENDING",
        ":low": "LEASE#000000000000#",
        ":high": `LEASE#${padOutboxEpochSeconds(nowEpoch)}#~`,
      },
      limit,
      scanIndexForward: true,
    });
    const out: NotificationOutboxRecord[] = [];
    for (const candidate of res.items) {
      const fresh = await this.getOutboxById(candidate.outboxId);
      if (
        fresh &&
        (fresh.status === "PENDING" ||
          (fresh.status === "PROCESSING" && fresh.leaseExpiresAt <= nowEpoch))
      ) {
        out.push(fresh);
      }
    }
    return out;
  }

  async acquireOutboxLease(params: {
    outbox: NotificationOutboxRecord;
    nextLeaseExpiresAt: number;
    nowIso: string;
  }): Promise<NotificationOutboxRecord | null> {
    try {
      return await this.db.update<NotificationOutboxRecord>({
        key: { PK: params.outbox.PK, SK: "META" },
        updateExpression:
          "SET #st = :proc, #lease = :lease, #g1sk = :g1sk, #upd = :upd",
        conditionExpression: "#st = :expSt AND #att = :expAtt AND #lease = :expLease",
        expressionAttributeNames: {
          "#st": "status",
          "#lease": "leaseExpiresAt",
          "#g1sk": "GSI1SK",
          "#upd": "updatedAt",
          "#att": "attempts",
        },
        expressionAttributeValues: {
          ":proc": "PROCESSING",
          ":lease": params.nextLeaseExpiresAt,
          ":g1sk": `LEASE#${padOutboxEpochSeconds(params.nextLeaseExpiresAt)}#${params.outbox.outboxId}`,
          ":upd": params.nowIso,
          ":expSt": params.outbox.status,
          ":expAtt": params.outbox.attempts,
          ":expLease": params.outbox.leaseExpiresAt,
        },
      });
    } catch (err) {
      if (isDynamoConditionFailure(err)) {
        return null;
      }
      throw err;
    }
  }

  async markOutboxDispatched(params: {
    outbox: NotificationOutboxRecord;
    ttl: number;
    nowIso: string;
  }): Promise<void> {
    await this.db.update({
      key: { PK: params.outbox.PK, SK: "META" },
      updateExpression:
        "SET #st = :disp, #upd = :upd, #ttl = :ttl REMOVE #g1pk, #g1sk",
      conditionExpression: "#st = :proc AND #att = :expAtt AND #lease = :expLease",
      expressionAttributeNames: {
        "#st": "status",
        "#upd": "updatedAt",
        "#ttl": "ttl",
        "#g1pk": "GSI1PK",
        "#g1sk": "GSI1SK",
        "#att": "attempts",
        "#lease": "leaseExpiresAt",
      },
      expressionAttributeValues: {
        ":disp": "DISPATCHED",
        ":upd": params.nowIso,
        ":ttl": params.ttl,
        ":proc": "PROCESSING",
        ":expAtt": params.outbox.attempts,
        ":expLease": params.outbox.leaseExpiresAt,
      },
    });
  }

  async renewOutboxBackoffOrDeadLetter(params: {
    outbox: NotificationOutboxRecord;
    nextAttempts: number;
    nextRetryAt: number;
    deadLetter: boolean;
    lastError: string;
    nowIso: string;
  }): Promise<void> {
    const nextStatus: OutboxStatus = params.deadLetter ? "DEAD_LETTER" : "PENDING";
    const gsi1Pk = params.deadLetter
      ? "NOTIF_OUTBOX#DEAD_LETTER"
      : "NOTIF_OUTBOX#PENDING";
    const gsi1Sk = `LEASE#${padOutboxEpochSeconds(params.nextRetryAt)}#${params.outbox.outboxId}`;

    await this.db.update({
      key: { PK: params.outbox.PK, SK: "META" },
      updateExpression:
        "SET #st = :nextSt, #att = :nextAtt, #lease = :nextLease, #nra = :nra, #err = :err, #g1pk = :g1pk, #g1sk = :g1sk, #upd = :upd",
      conditionExpression: "#st = :proc AND #att = :expAtt",
      expressionAttributeNames: {
        "#st": "status",
        "#att": "attempts",
        "#lease": "leaseExpiresAt",
        "#nra": "nextRetryAt",
        "#err": "lastError",
        "#g1pk": "GSI1PK",
        "#g1sk": "GSI1SK",
        "#upd": "updatedAt",
      },
      expressionAttributeValues: {
        ":nextSt": nextStatus,
        ":nextAtt": params.nextAttempts,
        ":nextLease": params.nextRetryAt,
        ":nra": params.nextRetryAt,
        ":err": params.lastError.slice(0, 300),
        ":g1pk": gsi1Pk,
        ":g1sk": gsi1Sk,
        ":upd": params.nowIso,
        ":proc": "PROCESSING",
        ":expAtt": params.outbox.attempts,
      },
    });
  }

  async persistRecipientNotificationAtomic(params: {
    notification: NotificationRecord;
    dedupTtl: number;
  }): Promise<{ created: boolean; summary: NotificationSummaryRecord }> {
    const sourceEventHash = hashSourceEventKey(params.notification.sourceEventKey);
    const dedupItem: NotificationDedupRecord = {
      PK: `NOTIF_DEDUP#${params.notification.userId}#${sourceEventHash}`,
      SK: "META",
      entityKind: "NOTIFICATION_DEDUP",
      userId: params.notification.userId,
      sourceEventHash,
      createdAt: params.notification.createdAt,
      ttl: params.dedupTtl,
    };

    const pointerItem: NotificationPointerRecord = {
      PK: `USER#${params.notification.userId}`,
      SK: `NOTIF_REF#${params.notification.notificationId}`,
      entityKind: "NOTIFICATION_POINTER",
      notificationId: params.notification.notificationId,
      userId: params.notification.userId,
      targetSk: params.notification.SK,
      isRead: false,
      createdAt: params.notification.createdAt,
      updatedAt: params.notification.updatedAt,
      ttl: params.notification.ttl,
    };

    try {
      await this.db.transactWrite([
        {
          put: {
            item: dedupItem,
            conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
          },
        },
        {
          put: {
            item: params.notification,
            conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
          },
        },
        {
          put: {
            item: pointerItem,
            conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
          },
        },
        {
          update: {
            key: { PK: `USER#${params.notification.userId}`, SK: "NOTIF_SUMMARY" },
            updateExpression:
              "SET #ek = :ek, #uid = :uid, #lna = :lna, #upd = :upd ADD #uc :one",
            expressionAttributeNames: {
              "#ek": "entityKind",
              "#uid": "userId",
              "#lna": "lastNotificationAt",
              "#upd": "updatedAt",
              "#uc": "unreadCount",
            },
            expressionAttributeValues: {
              ":ek": "NOTIFICATION_SUMMARY",
              ":uid": params.notification.userId,
              ":lna": params.notification.createdAt,
              ":upd": params.notification.updatedAt,
              ":one": 1,
            },
          },
        },
      ]);

      const summary = (await this.getUnreadSummary(params.notification.userId)) ?? {
        PK: `USER#${params.notification.userId}`,
        SK: "NOTIF_SUMMARY",
        entityKind: "NOTIFICATION_SUMMARY",
        userId: params.notification.userId,
        unreadCount: 1,
        lastNotificationAt: params.notification.createdAt,
        updatedAt: params.notification.updatedAt,
      };
      return { created: true, summary };
    } catch (err) {
      if (isDynamoConditionFailure(err)) {
        const existingSummary = (await this.getUnreadSummary(
          params.notification.userId
        )) ?? {
          PK: `USER#${params.notification.userId}`,
          SK: "NOTIF_SUMMARY",
          entityKind: "NOTIFICATION_SUMMARY",
          userId: params.notification.userId,
          unreadCount: 0,
          updatedAt: params.notification.updatedAt,
        };
        return { created: false, summary: existingSummary };
      }
      throw err;
    }
  }

  async getUnreadSummary(userId: string): Promise<NotificationSummaryRecord | null> {
    return this.db.get<NotificationSummaryRecord>({
      PK: `USER#${userId}`,
      SK: "NOTIF_SUMMARY",
    });
  }

  async getNotificationPointer(
    userId: string,
    notificationId: string
  ): Promise<NotificationPointerRecord | null> {
    return this.db.get<NotificationPointerRecord>({
      PK: `USER#${userId}`,
      SK: `NOTIF_REF#${notificationId}`,
    });
  }

  async getNotificationBySk(
    userId: string,
    sk: string
  ): Promise<NotificationRecord | null> {
    return this.db.get<NotificationRecord>({
      PK: `USER#${userId}`,
      SK: sk,
    });
  }

  async listUserNotifications(params: {
    userId: string;
    unreadOnly?: boolean;
    category?: NotificationCategory;
    sinceIso?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{
    items: NotificationRecord[];
    nextCursor?: string;
    hasMore: boolean;
    pageBudgetExhausted: boolean;
  }> {
    const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {
      ":pk": `USER#${params.userId}`,
    };
    const filters: string[] = [];

    if (params.unreadOnly) {
      names["#rd"] = "isRead";
      values[":rd"] = false;
      filters.push("#rd = :rd");
    }
    if (params.category) {
      names["#cat"] = "category";
      values[":cat"] = params.category;
      filters.push("#cat = :cat");
    }

    let keyConditionExpression = "PK = :pk AND begins_with(SK, :prefix)";
    if (params.sinceIso) {
      values[":lowSk"] = `NOTIF#${params.sinceIso}#`;
      values[":highSk"] = "NOTIF#~";
      keyConditionExpression = "PK = :pk AND SK BETWEEN :lowSk AND :highSk";
    } else {
      values[":prefix"] = "NOTIF#";
    }

    return queryWithFilterPagination<NotificationRecord>(this.db, {
      keyConditionExpression,
      ...(filters.length > 0
        ? { filterExpression: filters.join(" AND "), expressionAttributeNames: names }
        : {}),
      expressionAttributeValues: values,
      limit,
      cursor: params.cursor,
      scanIndexForward: Boolean(params.sinceIso),
    });
  }

  async setReadStateAtomic(params: {
    userId: string;
    notificationId: string;
    desiredRead: boolean;
    nowIso: string;
  }): Promise<{
    notification: NotificationRecord | null;
    unreadCount: number;
    alreadyInState: boolean;
  }> {
    const pointer = await this.getNotificationPointer(params.userId, params.notificationId);
    if (!pointer) {
      return { notification: null, unreadCount: 0, alreadyInState: false };
    }

    const current = await this.getNotificationBySk(params.userId, pointer.targetSk);
    if (!current) {
      return { notification: null, unreadCount: 0, alreadyInState: false };
    }

    if (current.isRead === params.desiredRead) {
      const summary = await this.getUnreadSummary(params.userId);
      return {
        notification: current,
        unreadCount: Math.max(0, summary?.unreadCount ?? 0),
        alreadyInState: true,
      };
    }

    const opposite = !params.desiredRead;
    const notifUpdate = params.desiredRead
      ? {
          updateExpression: "SET #rd = :target, #ra = :now, #upd = :now",
          expressionAttributeNames: { "#rd": "isRead", "#ra": "readAt", "#upd": "updatedAt" },
          expressionAttributeValues: {
            ":target": true,
            ":now": params.nowIso,
            ":exp": opposite,
          },
        }
      : {
          updateExpression: "SET #rd = :target, #upd = :now REMOVE #ra",
          expressionAttributeNames: { "#rd": "isRead", "#upd": "updatedAt", "#ra": "readAt" },
          expressionAttributeValues: {
            ":target": false,
            ":now": params.nowIso,
            ":exp": opposite,
          },
        };

    const summaryDelta = params.desiredRead ? -1 : 1;
    const summaryMinCondition = "#uc >= :minReq";

    try {
      await this.db.transactWrite([
        {
          update: {
            key: { PK: current.PK, SK: current.SK },
            updateExpression: notifUpdate.updateExpression,
            conditionExpression: "attribute_exists(PK) AND #rd = :exp",
            expressionAttributeNames: notifUpdate.expressionAttributeNames,
            expressionAttributeValues: notifUpdate.expressionAttributeValues,
          },
        },
        {
          update: {
            key: { PK: pointer.PK, SK: pointer.SK },
            updateExpression: "SET #rd = :target, #upd = :now",
            conditionExpression: "attribute_exists(PK) AND #rd = :exp",
            expressionAttributeNames: { "#rd": "isRead", "#upd": "updatedAt" },
            expressionAttributeValues: {
              ":target": params.desiredRead,
              ":now": params.nowIso,
              ":exp": opposite,
            },
          },
        },
        {
          update: {
            key: { PK: `USER#${params.userId}`, SK: "NOTIF_SUMMARY" },
            updateExpression: "SET #upd = :now ADD #uc :delta",
            conditionExpression: `attribute_exists(PK) AND ${summaryMinCondition}`,
            expressionAttributeNames: { "#upd": "updatedAt", "#uc": "unreadCount" },
            expressionAttributeValues: {
              ":now": params.nowIso,
              ":delta": summaryDelta,
              ":minReq": params.desiredRead ? 1 : 0,
            },
          },
        },
      ]);
    } catch (err) {
      if (isDynamoConditionFailure(err)) {
        const [latestNotif, latestSummary] = await Promise.all([
          this.getNotificationBySk(params.userId, pointer.targetSk),
          this.getUnreadSummary(params.userId),
        ]);
        if (latestNotif && latestNotif.isRead === params.desiredRead) {
          return {
            notification: latestNotif,
            unreadCount: Math.max(0, latestSummary?.unreadCount ?? 0),
            alreadyInState: true,
          };
        }
      }
      throw err;
    }

    const [updatedNotif, updatedSummary] = await Promise.all([
      this.getNotificationBySk(params.userId, pointer.targetSk),
      this.getUnreadSummary(params.userId),
    ]);

    return {
      notification: updatedNotif!,
      unreadCount: Math.max(0, updatedSummary?.unreadCount ?? 0),
      alreadyInState: false,
    };
  }

  async markAllReadBounded(params: {
    userId: string;
    nowIso: string;
    maxChunks?: number;
  }): Promise<{ updatedCount: number; unreadCount: number; hasMore: boolean }> {
    const maxChunks = Math.max(1, Math.min(params.maxChunks ?? 5, 10));
    let updatedCount = 0;
    let hasMore = false;

    for (let chunk = 0; chunk < maxChunks; chunk += 1) {
      const page = await queryWithFilterPagination<NotificationRecord>(this.db, {
        keyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        filterExpression: "#rd = :false",
        expressionAttributeNames: { "#rd": "isRead" },
        expressionAttributeValues: {
          ":pk": `USER#${params.userId}`,
          ":prefix": "NOTIF#",
          ":false": false,
        },
        limit: 12,
        scanIndexForward: false,
        maxPages: 10,
      });

      if (page.items.length === 0) {
        hasMore = false;
        break;
      }

      const ops: TransactOperation[] = [];
      for (const item of page.items) {
        ops.push(
          {
            update: {
              key: { PK: item.PK, SK: item.SK },
              updateExpression: "SET #rd = :true, #ra = :now, #upd = :now",
              conditionExpression: "attribute_exists(PK) AND #rd = :false",
              expressionAttributeNames: {
                "#rd": "isRead",
                "#ra": "readAt",
                "#upd": "updatedAt",
              },
              expressionAttributeValues: {
                ":true": true,
                ":now": params.nowIso,
                ":false": false,
              },
            },
          },
          {
            update: {
              key: { PK: item.PK, SK: `NOTIF_REF#${item.notificationId}` },
              updateExpression: "SET #rd = :true, #upd = :now",
              conditionExpression: "attribute_exists(PK) AND #rd = :false",
              expressionAttributeNames: { "#rd": "isRead", "#upd": "updatedAt" },
              expressionAttributeValues: {
                ":true": true,
                ":now": params.nowIso,
                ":false": false,
              },
            },
          }
        );
      }

      ops.push({
        update: {
          key: { PK: `USER#${params.userId}`, SK: "NOTIF_SUMMARY" },
          updateExpression: "SET #upd = :now ADD #uc :negCount",
          conditionExpression: "attribute_exists(PK) AND #uc >= :count",
          expressionAttributeNames: { "#upd": "updatedAt", "#uc": "unreadCount" },
          expressionAttributeValues: {
            ":now": params.nowIso,
            ":negCount": -page.items.length,
            ":count": page.items.length,
          },
        },
      });

      try {
        await this.db.transactWrite(ops);
        updatedCount += page.items.length;
      } catch (err) {
        if (!isDynamoConditionFailure(err)) throw err;
        // Re-evaluate remaining unread items cleanly if concurrent read modified a subset
        hasMore = true;
        continue;
      }
      hasMore = page.hasMore;
      if (!page.hasMore) break;
    }

    const summary = await this.getUnreadSummary(params.userId);
    return {
      updatedCount,
      unreadCount: Math.max(0, summary?.unreadCount ?? 0),
      hasMore,
    };
  }

  async createWebSocketTicket(params: {
    rawTicket: string;
    userId: string;
    role: UserRole;
    doctorId?: string;
    nowEpoch: number;
    ttlSeconds?: number;
  }): Promise<WebSocketTicketRecord> {
    const ticketHash = hashWebSocketTicket(params.rawTicket);
    const issuedAt = new Date(params.nowEpoch * 1000).toISOString();
    const record: WebSocketTicketRecord = {
      PK: `WS_TICKET#${ticketHash}`,
      SK: "META",
      GSI1PK: `WS_TICKET_USER#${params.userId}`,
      GSI1SK: `TICKET#${issuedAt}#${ticketHash}`,
      entityKind: "WS_TICKET",
      ticketHash,
      userId: params.userId,
      role: params.role,
      ...(params.doctorId ? { doctorId: params.doctorId } : {}),
      used: false,
      revoked: false,
      issuedAt,
      expiresAt: params.nowEpoch + (params.ttlSeconds ?? 30),
      ttl: params.nowEpoch + 60,
    };

    await this.db.put({
      item: record,
      conditionExpression: "attribute_not_exists(PK)",
    });

    return record;
  }

  async redeemWebSocketTicketAtomically(params: {
    rawTicket: string;
    connectionId: string;
    nowEpoch: number;
  }): Promise<WebSocketTicketRecord | null> {
    const ticketHash = hashWebSocketTicket(params.rawTicket);
    const usedAt = new Date(params.nowEpoch * 1000).toISOString();

    try {
      return await this.db.update<WebSocketTicketRecord>({
        key: { PK: `WS_TICKET#${ticketHash}`, SK: "META" },
        updateExpression: "SET #used = :true, #ua = :ua, #conn = :conn",
        conditionExpression:
          "attribute_exists(PK) AND #used = :false AND #rev = :false AND #exp > :nowEpoch",
        expressionAttributeNames: {
          "#used": "used",
          "#ua": "usedAt",
          "#conn": "connectionId",
          "#rev": "revoked",
          "#exp": "expiresAt",
        },
        expressionAttributeValues: {
          ":true": true,
          ":ua": usedAt,
          ":conn": params.connectionId,
          ":false": false,
          ":nowEpoch": params.nowEpoch,
        },
        returnValues: "ALL_NEW",
      });
    } catch (err) {
      if (isDynamoConditionFailure(err)) {
        return null;
      }
      throw err;
    }
  }

  async revokeUserTickets(userId: string): Promise<number> {
    const res = await this.db.query<WebSocketTicketRecord>({
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk",
      expressionAttributeValues: {
        ":pk": `WS_TICKET_USER#${userId}`,
      },
      limit: 25,
    });
    let revoked = 0;
    for (const item of res.items) {
      if (item.used || item.revoked) continue;
      try {
        await this.db.update({
          key: { PK: item.PK, SK: "META" },
          updateExpression: "SET #rev = :true",
          conditionExpression: "attribute_exists(PK) AND #used = :false",
          expressionAttributeNames: { "#rev": "revoked", "#used": "used" },
          expressionAttributeValues: { ":true": true, ":false": false },
        });
        revoked += 1;
      } catch (err) {
        if (!isDynamoConditionFailure(err)) throw err;
      }
    }
    return revoked;
  }

  async registerConnection(params: {
    connectionId: string;
    userId: string;
    role: UserRole;
    doctorId?: string;
    nowEpoch: number;
    ttlSeconds?: number;
    maxConnectionsPerUser?: number;
  }): Promise<string[]> {
    const nowIso = new Date(params.nowEpoch * 1000).toISOString();
    const ttl = params.nowEpoch + (params.ttlSeconds ?? 7200);
    const maxConn = params.maxConnectionsPerUser ?? 10;

    const existing = await this.listUserConnections(params.userId, params.nowEpoch);
    const evictedConnectionIds: string[] = [];
    if (existing.length >= maxConn) {
      const overflowCount = existing.length - maxConn + 1;
      const toEvict = existing.slice(0, overflowCount);
      for (const oldConn of toEvict) {
        await this.removeConnection(oldConn.connectionId);
        evictedConnectionIds.push(oldConn.connectionId);
      }
    }

    const record: WebSocketConnectionRecord = {
      PK: `WS#${params.connectionId}`,
      SK: "META",
      GSI1PK: `WS_USER#${params.userId}`,
      GSI1SK: `CONN#${nowIso}#${params.connectionId}`,
      entityKind: "WS_CONNECTION",
      connectionId: params.connectionId,
      userId: params.userId,
      role: params.role,
      ...(params.doctorId ? { doctorId: params.doctorId } : {}),
      connectedAt: nowIso,
      lastSeenAt: nowIso,
      ttl,
    };

    await this.db.put({ item: record });
    return evictedConnectionIds;
  }

  async getConnection(connectionId: string): Promise<WebSocketConnectionRecord | null> {
    return this.db.get<WebSocketConnectionRecord>({
      PK: `WS#${connectionId}`,
      SK: "META",
    });
  }

  async refreshConnectionTtl(params: {
    connectionId: string;
    nowEpoch: number;
    ttlSeconds?: number;
  }): Promise<void> {
    const nowIso = new Date(params.nowEpoch * 1000).toISOString();
    const nextTtl = params.nowEpoch + (params.ttlSeconds ?? 7200);
    try {
      await this.db.update({
        key: { PK: `WS#${params.connectionId}`, SK: "META" },
        updateExpression: "SET #ls = :ls, #ttl = :ttl",
        conditionExpression: "attribute_exists(PK)",
        expressionAttributeNames: { "#ls": "lastSeenAt", "#ttl": "ttl" },
        expressionAttributeValues: { ":ls": nowIso, ":ttl": nextTtl },
      });
    } catch (err) {
      if (!isDynamoConditionFailure(err)) throw err;
    }
  }

  async removeConnection(connectionId: string): Promise<void> {
    await this.db.delete({ PK: `WS#${connectionId}`, SK: "META" });
  }

  async listUserConnections(
    userId: string,
    nowEpoch: number
  ): Promise<WebSocketConnectionRecord[]> {
    const res = await this.db.query<WebSocketConnectionRecord>({
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk AND begins_with(GSI1SK, :prefix)",
      expressionAttributeValues: {
        ":pk": `WS_USER#${userId}`,
        ":prefix": "CONN#",
      },
      scanIndexForward: true,
      limit: 25,
    });

    const verified: WebSocketConnectionRecord[] = [];
    for (const candidate of res.items) {
      const base = await this.getConnection(candidate.connectionId);
      if (base && base.userId === userId && base.ttl > nowEpoch) {
        verified.push(base);
      } else if (base && base.ttl <= nowEpoch) {
        await this.removeConnection(base.connectionId);
      }
    }
    return verified;
  }
}
