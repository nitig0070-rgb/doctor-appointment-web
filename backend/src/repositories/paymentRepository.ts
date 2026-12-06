import {
  queryWithFilterPagination,
  type DynamoDbAdapter,
  type DynamoItem,
  type TransactOperation,
} from "./dynamoAdapter.js";
import type { AuditRepository, RecordAuditInput } from "./auditRepository.js";
import type { AppointmentRecord } from "./appointmentRepository.js";
import {
  buildNotificationOutboxPutOp,
  type NotificationOutboxEventInput,
} from "./notificationRepository.js";
import type { AppointmentStatus, PaymentStatus } from "../types/common.js";

export type OrderCreationState =
  | "CREATING"
  | "CREATED"
  | "RECOVERY_EXHAUSTED"
  | "PAID"
  | "EXPIRED";

export type PaymentAttemptStatus = "INITIATED" | "AUTHORIZED" | "CAPTURED" | "FAILED";
export type PaymentAttemptSource =
  | "CHECKOUT_VERIFY"
  | "CLIENT_FAIL"
  | "WEBHOOK"
  | "RECOVERY_WORKER";

export type RefundStatus = "INITIATED" | "PENDING" | "PROCESSED" | "FAILED";

export type WebhookInboxStatus =
  | "PROCESSED"
  | "NOOP_MONOTONIC"
  | "PENDING_RETRY"
  | "DEAD_LETTER";

export interface PaymentOrderRecord extends DynamoItem {
  entityKind: "PAYMENT_ORDER";
  appointmentId: string;
  patientId: string;
  doctorId: string;
  amountPaise: number;
  currency: "INR";
  orderGeneration: number;
  receipt: string;
  orderStatus: OrderCreationState;
  appointmentPaymentStatus: PaymentStatus;
  razorpayOrderId?: string;
  orderExpiresAt?: number;
  capturedAttemptId?: string;
  capturedRazorpayPaymentId?: string;
  capturedAmountPaise: number;
  refundedAmountPaise: number;
  pendingRefundAmountPaise: number;
  activeRefundId?: string;
  refundLeaseExpiresAt?: number;
  leaseExpiresAt: number;
  recoveryAttempts: number;
  refundRecommended?: boolean;
  attemptCount: number;
  latestAttemptId?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentAttemptRecord extends DynamoItem {
  entityKind: "PAYMENT_ATTEMPT";
  attemptId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  razorpayOrderId: string;
  razorpayPaymentId?: string;
  amountPaise: number;
  currency: "INR";
  status: PaymentAttemptStatus;
  source: PaymentAttemptSource;
  failureCode?: string;
  failureDescription?: string;
  failureSource?: string;
  duplicateCaptureNeedsRefund?: boolean;
  createdAt: string;
  updatedAt: string;
  capturedAt?: string;
  failedAt?: string;
}

export interface CapturedPaymentLockRecord extends DynamoItem {
  entityKind: "PAYMENT_CAPTURE_LOCK";
  razorpayPaymentId: string;
  razorpayOrderId: string;
  appointmentId: string;
  attemptId: string;
  amountPaise: number;
  createdAt: string;
}

export interface RefundRecord extends DynamoItem {
  entityKind: "PAYMENT_REFUND";
  refundId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  razorpayPaymentId: string;
  razorpayOrderId: string;
  amountPaise: number;
  currency: "INR";
  reason: string;
  requestedByAdminId: string;
  refundIdempotencyKey: string;
  receipt: string;
  requestPayload: {
    amount: number;
    receipt: string;
    notes: Record<string, string>;
  };
  status: RefundStatus;
  razorpayRefundId?: string;
  leaseExpiresAt: number;
  recoveryAttempts: number;
  exhausted?: boolean;
  failureReason?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  processedAt?: string;
}

export interface RefundRecoveryTaskRecord extends DynamoItem {
  entityKind: "PAYMENT_REFUND_RECOVERY_TASK";
  appointmentId: string;
  refundId: string;
  razorpayPaymentId: string;
  leaseExpiresAt: number;
  createdAt: string;
}

export interface WebhookInboxRecord extends DynamoItem {
  entityKind: "PAYMENT_WEBHOOK_INBOX";
  eventId: string;
  eventType: string;
  signatureSlot: "current" | "previous";
  inboxStatus: WebhookInboxStatus;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  razorpayRefundId?: string;
  amountPaise?: number;
  currency?: string;
  statusInEvent?: string;
  errorCode?: string;
  errorDescription?: string;
  attempts: number;
  nextRetryAt: number;
  leaseExpiresAt: number;
  lastError?: string;
  receivedAt: string;
  updatedAt: string;
  ttl?: number;
}

export function padEpochSeconds(epoch: number): string {
  return String(Math.max(0, Math.floor(epoch))).padStart(12, "0");
}

function buildAppointmentSyncOps(params: {
  appointment: AppointmentRecord;
  nextPaymentStatus: PaymentStatus;
  expectedStatus: AppointmentStatus;
  expectedVersion: number;
  nowIso: string;
}): TransactOperation[] {
  const { appointment, nextPaymentStatus, expectedStatus, expectedVersion, nowIso } = params;
  const nextVer = expectedVersion + 1;

  return [
    {
      update: {
        key: { PK: `APPT#${appointment.appointmentId}`, SK: "META" },
        updateExpression: "SET #ps = :ps, #ver = :nextVer, #upd = :upd",
        conditionExpression: "#st = :expSt AND #ver = :expVer",
        expressionAttributeNames: {
          "#ps": "paymentStatus",
          "#ver": "version",
          "#upd": "updatedAt",
          "#st": "status",
        },
        expressionAttributeValues: {
          ":ps": nextPaymentStatus,
          ":nextVer": nextVer,
          ":upd": nowIso,
          ":expSt": expectedStatus,
          ":expVer": expectedVersion,
        },
      },
    },
    {
      update: {
        key: {
          PK: `DOCTOR#${appointment.doctorId}`,
          SK: `APPT#${appointment.date}#${appointment.appointmentId}`,
        },
        updateExpression: "SET #ps = :ps, #ver = :nextVer, #upd = :upd",
        conditionExpression: "attribute_exists(PK)",
        expressionAttributeNames: {
          "#ps": "paymentStatus",
          "#ver": "version",
          "#upd": "updatedAt",
        },
        expressionAttributeValues: {
          ":ps": nextPaymentStatus,
          ":nextVer": nextVer,
          ":upd": nowIso,
        },
      },
    },
    {
      update: {
        key: {
          PK: `APPT_STATUS#${expectedStatus}`,
          SK: `DATE#${appointment.date}#${appointment.appointmentId}`,
        },
        updateExpression: "SET #ps = :ps",
        conditionExpression: "attribute_exists(PK)",
        expressionAttributeNames: { "#ps": "paymentStatus" },
        expressionAttributeValues: { ":ps": nextPaymentStatus },
      },
    },
  ];
}

export class PaymentRepository {
  constructor(
    private readonly db: DynamoDbAdapter,
    private readonly audit: AuditRepository
  ) {}

  async getPaymentOrder(appointmentId: string): Promise<PaymentOrderRecord | null> {
    return this.db.get<PaymentOrderRecord>({
      PK: `APPT#${appointmentId}`,
      SK: "PAYMENT_ORDER",
    });
  }

  async getPaymentOrderByRazorpayOrderId(
    razorpayOrderId: string
  ): Promise<PaymentOrderRecord | null> {
    const res = await this.db.query<PaymentOrderRecord>({
      indexName: "GSI2",
      keyConditionExpression: "GSI2PK = :pk AND GSI2SK = :sk",
      expressionAttributeValues: {
        ":pk": `RAZORPAY#${razorpayOrderId}`,
        ":sk": "ORDER",
      },
      limit: 1,
    });
    const candidate = res.items[0];
    if (!candidate) return null;
    // Always re-read strongly consistent base record
    return this.getPaymentOrder(candidate.appointmentId);
  }

  async getCapturedPaymentLock(
    razorpayPaymentId: string
  ): Promise<CapturedPaymentLockRecord | null> {
    return this.db.get<CapturedPaymentLockRecord>({
      PK: `RAZORPAY_PAY#${razorpayPaymentId}`,
      SK: "META",
    });
  }

  async getRefundById(
    appointmentId: string,
    refundId: string
  ): Promise<RefundRecord | null> {
    return this.db.get<RefundRecord>({
      PK: `APPT#${appointmentId}`,
      SK: `REFUND#${refundId}`,
    });
  }

  async getRefundByRazorpayRefundId(
    razorpayRefundId: string
  ): Promise<RefundRecord | null> {
    const res = await this.db.query<RefundRecord>({
      indexName: "GSI2",
      keyConditionExpression: "GSI2PK = :pk AND GSI2SK = :sk",
      expressionAttributeValues: {
        ":pk": `RAZORPAY_REFUND#${razorpayRefundId}`,
        ":sk": "META",
      },
      limit: 1,
    });
    const candidate = res.items[0];
    if (!candidate) return null;
    return this.getRefundById(candidate.appointmentId, candidate.refundId);
  }

  async getWebhookInbox(eventId: string): Promise<WebhookInboxRecord | null> {
    return this.db.get<WebhookInboxRecord>({
      PK: `PAYMENT_WEBHOOK#${eventId}`,
      SK: "META",
    });
  }

  async listAttemptsByAppointment(params: {
    appointmentId: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: PaymentAttemptRecord[]; nextCursor?: string; hasMore: boolean }> {
    const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const res = await queryWithFilterPagination<PaymentAttemptRecord>(this.db, {
      keyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      expressionAttributeValues: {
        ":pk": `APPT#${params.appointmentId}`,
        ":prefix": "PAYMENT#",
      },
      scanIndexForward: false,
      limit,
      cursor: params.cursor,
    });
    return {
      items: res.items,
      hasMore: res.hasMore,
      ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
    };
  }

  async listRefundsByAppointment(appointmentId: string): Promise<RefundRecord[]> {
    const res = await queryWithFilterPagination<RefundRecord>(this.db, {
      keyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      expressionAttributeValues: {
        ":pk": `APPT#${appointmentId}`,
        ":prefix": "REFUND#",
      },
      scanIndexForward: false,
      limit: 50,
    });
    return res.items;
  }

  async listAdminPayments(params: {
    status?: string;
    kind?: "ATTEMPT" | "REFUND";
    fromIso?: string;
    toIso?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{
    items: Array<PaymentAttemptRecord | RefundRecord>;
    nextCursor?: string;
    hasMore: boolean;
    pageBudgetExhausted: boolean;
  }> {
    const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {
      ":pk": "PAYMENTS#ALL",
    };
    const filters: string[] = [];

    if (params.status) {
      names["#st"] = "status";
      values[":st"] = params.status;
      filters.push("#st = :st");
    }
    if (params.kind === "ATTEMPT") {
      names["#ek"] = "entityKind";
      values[":ek"] = "PAYMENT_ATTEMPT";
      filters.push("#ek = :ek");
    } else if (params.kind === "REFUND") {
      names["#ek"] = "entityKind";
      values[":ek"] = "PAYMENT_REFUND";
      filters.push("#ek = :ek");
    }
    if (params.fromIso) {
      names["#cr"] = "createdAt";
      values[":fromIso"] = params.fromIso;
      filters.push("#cr >= :fromIso");
    }
    if (params.toIso) {
      names["#cr"] = "createdAt";
      values[":toIso"] = params.toIso;
      filters.push("#cr <= :toIso");
    }

    return queryWithFilterPagination<PaymentAttemptRecord | RefundRecord>(this.db, {
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk",
      ...(filters.length > 0
        ? { filterExpression: filters.join(" AND "), expressionAttributeNames: names }
        : {}),
      expressionAttributeValues: values,
      limit,
      cursor: params.cursor,
      scanIndexForward: false,
    });
  }

  async listDueCreatingOrders(
    nowEpoch: number,
    limit = 25
  ): Promise<PaymentOrderRecord[]> {
    const res = await this.db.query<PaymentOrderRecord>({
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk AND GSI1SK BETWEEN :low AND :high",
      expressionAttributeValues: {
        ":pk": "PAY_ORDER#RECOVERY",
        ":low": "LEASE#000000000000#",
        ":high": `LEASE#${padEpochSeconds(nowEpoch)}#~`,
      },
      limit,
      scanIndexForward: true,
    });
    return res.items;
  }

  async listDueWebhookInbox(
    nowEpoch: number,
    limit = 25
  ): Promise<WebhookInboxRecord[]> {
    const res = await this.db.query<WebhookInboxRecord>({
      indexName: "GSI1",
      keyConditionExpression: "GSI1PK = :pk AND GSI1SK BETWEEN :low AND :high",
      expressionAttributeValues: {
        ":pk": "PAYMENT_WEBHOOK#PENDING",
        ":low": "NEXT#000000000000#",
        ":high": `NEXT#${padEpochSeconds(nowEpoch)}#~`,
      },
      limit,
      scanIndexForward: true,
    });
    return res.items;
  }

  async listDueRefundTasks(
    nowEpoch: number,
    limit = 25
  ): Promise<RefundRecoveryTaskRecord[]> {
    const res = await this.db.query<RefundRecoveryTaskRecord>({
      keyConditionExpression: "PK = :pk AND SK BETWEEN :low AND :high",
      expressionAttributeValues: {
        ":pk": "PAYMENT_RECOVERY#REFUND",
        ":low": "TASK#000000000000#",
        ":high": `TASK#${padEpochSeconds(nowEpoch)}#~`,
      },
      limit,
      scanIndexForward: true,
    });
    return res.items;
  }

  // Tx 1a: Acquire initial canonical PAYMENT_ORDER CREATING lease
  buildAcquireInitialOrderLockOp(params: {
    appointment: AppointmentRecord;
    amountPaise: number;
    receipt: string;
    leaseExpiresAt: number;
    nowIso: string;
  }): { item: PaymentOrderRecord; op: TransactOperation } {
    const item: PaymentOrderRecord = {
      PK: `APPT#${params.appointment.appointmentId}`,
      SK: "PAYMENT_ORDER",
      GSI1PK: "PAY_ORDER#RECOVERY",
      GSI1SK: `LEASE#${padEpochSeconds(params.leaseExpiresAt)}#${params.appointment.appointmentId}`,
      entityKind: "PAYMENT_ORDER",
      appointmentId: params.appointment.appointmentId,
      patientId: params.appointment.patientId,
      doctorId: params.appointment.doctorId,
      amountPaise: params.amountPaise,
      currency: "INR",
      orderGeneration: 0,
      receipt: params.receipt,
      orderStatus: "CREATING",
      appointmentPaymentStatus: params.appointment.paymentStatus,
      capturedAmountPaise: 0,
      refundedAmountPaise: 0,
      pendingRefundAmountPaise: 0,
      leaseExpiresAt: params.leaseExpiresAt,
      recoveryAttempts: 0,
      attemptCount: 0,
      version: 1,
      createdAt: params.nowIso,
      updatedAt: params.nowIso,
    };

    return {
      item,
      op: {
        put: {
          item,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
    };
  }

  async acquireInitialOrderLock(params: {
    appointment: AppointmentRecord;
    amountPaise: number;
    receipt: string;
    leaseExpiresAt: number;
    nowIso: string;
  }): Promise<PaymentOrderRecord> {
    const { item, op } = this.buildAcquireInitialOrderLockOp(params);
    await this.db.transactWrite([op]);
    return item;
  }

  // Tx 1b: Renew CREATING lease for timeout recovery OR expired-order rotation
  async renewOrderCreatingLease(params: {
    appointmentId: string;
    expectedVersion: number;
    expectedOrderStatus: OrderCreationState;
    nextLeaseExpiresAt: number;
    nextOrderGeneration: number;
    nextReceipt: string;
    incrementRecoveryAttempts: boolean;
    expectedRecoveryAttempts: number;
    nowIso: string;
  }): Promise<PaymentOrderRecord> {
    const nextRecovery = params.incrementRecoveryAttempts
      ? params.expectedRecoveryAttempts + 1
      : params.expectedRecoveryAttempts;

    await this.db.transactWrite([
      {
        update: {
          key: { PK: `APPT#${params.appointmentId}`, SK: "PAYMENT_ORDER" },
          updateExpression:
            "SET #ost = :creating, #lease = :lease, #g1pk = :g1pk, #g1sk = :g1sk, #gen = :gen, #rcpt = :rcpt, #ra = :ra, #ver = :nextVer, #upd = :upd",
          conditionExpression:
            "#ver = :expVer AND #ost = :expOst AND #cap = :zero",
          expressionAttributeNames: {
            "#ost": "orderStatus",
            "#lease": "leaseExpiresAt",
            "#g1pk": "GSI1PK",
            "#g1sk": "GSI1SK",
            "#gen": "orderGeneration",
            "#rcpt": "receipt",
            "#ra": "recoveryAttempts",
            "#ver": "version",
            "#upd": "updatedAt",
            "#cap": "capturedAmountPaise",
          },
          expressionAttributeValues: {
            ":creating": "CREATING",
            ":lease": params.nextLeaseExpiresAt,
            ":g1pk": "PAY_ORDER#RECOVERY",
            ":g1sk": `LEASE#${padEpochSeconds(params.nextLeaseExpiresAt)}#${params.appointmentId}`,
            ":gen": params.nextOrderGeneration,
            ":rcpt": params.nextReceipt,
            ":ra": nextRecovery,
            ":nextVer": params.expectedVersion + 1,
            ":upd": params.nowIso,
            ":expVer": params.expectedVersion,
            ":expOst": params.expectedOrderStatus,
            ":zero": 0,
          },
        },
      },
    ]);

    return (await this.getPaymentOrder(params.appointmentId))!;
  }

  async releaseOrderCreatingOnHardFailure(params: {
    appointmentId: string;
    expectedVersion: number;
    fallbackOrderStatus: "EXPIRED" | "RECOVERY_EXHAUSTED";
    nowIso: string;
  }): Promise<void> {
    await this.db.update({
      key: { PK: `APPT#${params.appointmentId}`, SK: "PAYMENT_ORDER" },
      updateExpression:
        "SET #ost = :ost, #ver = :nextVer, #upd = :upd REMOVE #g1pk, #g1sk",
      conditionExpression: "#ver = :expVer AND #ost = :creating",
      expressionAttributeNames: {
        "#ost": "orderStatus",
        "#ver": "version",
        "#upd": "updatedAt",
        "#g1pk": "GSI1PK",
        "#g1sk": "GSI1SK",
      },
      expressionAttributeValues: {
        ":ost": params.fallbackOrderStatus,
        ":nextVer": params.expectedVersion + 1,
        ":upd": params.nowIso,
        ":expVer": params.expectedVersion,
        ":creating": "CREATING",
      },
    });
  }

  // Tx 1c: Activate Razorpay Order (creates or recovers canonical CREATED order + syncs appointment + audit)
  buildActivateOrderOps(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    razorpayOrderId: string;
    orderExpiresAt: number;
    nowIso: string;
    auditInput: RecordAuditInput;
    outboxEvent?: NotificationOutboxEventInput;
  }): TransactOperation[] {
    const ops: TransactOperation[] = [
      {
        update: {
          key: { PK: `APPT#${params.appointment.appointmentId}`, SK: "PAYMENT_ORDER" },
          updateExpression:
            "SET #ost = :created, #aps = :orderCreated, #rzpO = :oid, #exp = :oExp, #g2pk = :g2pk, #g2sk = :g2sk, #ver = :nextOv, #upd = :upd REMOVE #g1pk, #g1sk",
          conditionExpression: "#ver = :expOv AND #ost = :creating",
          expressionAttributeNames: {
            "#ost": "orderStatus",
            "#aps": "appointmentPaymentStatus",
            "#rzpO": "razorpayOrderId",
            "#exp": "orderExpiresAt",
            "#g2pk": "GSI2PK",
            "#g2sk": "GSI2SK",
            "#ver": "version",
            "#upd": "updatedAt",
            "#g1pk": "GSI1PK",
            "#g1sk": "GSI1SK",
          },
          expressionAttributeValues: {
            ":created": "CREATED",
            ":orderCreated": "ORDER_CREATED",
            ":oid": params.razorpayOrderId,
            ":oExp": params.orderExpiresAt,
            ":g2pk": `RAZORPAY#${params.razorpayOrderId}`,
            ":g2sk": "ORDER",
            ":nextOv": params.order.version + 1,
            ":upd": params.nowIso,
            ":expOv": params.order.version,
            ":creating": "CREATING",
          },
        },
      },
      ...buildAppointmentSyncOps({
        appointment: params.appointment,
        nextPaymentStatus: "ORDER_CREATED",
        expectedStatus: params.appointment.status,
        expectedVersion: params.appointment.version,
        nowIso: params.nowIso,
      }),
      this.audit.buildRecordOperation(params.auditInput).operation,
    ];
    if (params.outboxEvent) {
      ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
    }
    return ops;
  }

  async activateOrderTransaction(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    razorpayOrderId: string;
    orderExpiresAt: number;
    nowIso: string;
    auditInput: RecordAuditInput;
    outboxEvent?: NotificationOutboxEventInput;
  }): Promise<PaymentOrderRecord> {
    await this.db.transactWrite(this.buildActivateOrderOps(params));
    return (await this.getPaymentOrder(params.appointment.appointmentId))!;
  }

  // Tx 2: Mark CREATING order recovery exhausted
  buildMarkOrderRecoveryExhaustedOps(params: {
    order: PaymentOrderRecord;
    nowIso: string;
    auditInput: RecordAuditInput;
  }): TransactOperation[] {
    return [
      {
        update: {
          key: { PK: `APPT#${params.order.appointmentId}`, SK: "PAYMENT_ORDER" },
          updateExpression:
            "SET #ost = :exhausted, #ver = :nextVer, #upd = :upd REMOVE #g1pk, #g1sk",
          conditionExpression: "#ver = :expVer AND #ost = :creating",
          expressionAttributeNames: {
            "#ost": "orderStatus",
            "#ver": "version",
            "#upd": "updatedAt",
            "#g1pk": "GSI1PK",
            "#g1sk": "GSI1SK",
          },
          expressionAttributeValues: {
            ":exhausted": "RECOVERY_EXHAUSTED",
            ":nextVer": params.order.version + 1,
            ":upd": params.nowIso,
            ":expVer": params.order.version,
            ":creating": "CREATING",
          },
        },
      },
      this.audit.buildRecordOperation(params.auditInput).operation,
    ];
  }

  async markOrderRecoveryExhausted(params: {
    order: PaymentOrderRecord;
    nowIso: string;
    auditInput: RecordAuditInput;
  }): Promise<void> {
    await this.db.transactWrite(this.buildMarkOrderRecoveryExhaustedOps(params));
  }

  // Tx 3: Record AUTHORIZED attempt without marking appointment PAID
  buildMarkAuthorizedOps(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    attempt: PaymentAttemptRecord;
    nowIso: string;
    auditInput: RecordAuditInput;
    webhookInboxItem?: WebhookInboxRecord;
    outboxEvent?: NotificationOutboxEventInput;
  }): TransactOperation[] {
    const ops: TransactOperation[] = [
      {
        update: {
          key: { PK: `APPT#${params.appointment.appointmentId}`, SK: "PAYMENT_ORDER" },
          updateExpression:
            "SET #aps = :auth, #ac = :nextAc, #la = :la, #ver = :nextOv, #upd = :upd",
          conditionExpression:
            "#ver = :expOv AND #aps = :expAps AND #cap = :zero",
          expressionAttributeNames: {
            "#aps": "appointmentPaymentStatus",
            "#ac": "attemptCount",
            "#la": "latestAttemptId",
            "#ver": "version",
            "#upd": "updatedAt",
            "#cap": "capturedAmountPaise",
          },
          expressionAttributeValues: {
            ":auth": "AUTHORIZED",
            ":nextAc": params.order.attemptCount + 1,
            ":la": params.attempt.attemptId,
            ":nextOv": params.order.version + 1,
            ":upd": params.nowIso,
            ":expOv": params.order.version,
            ":expAps": params.order.appointmentPaymentStatus,
            ":zero": 0,
          },
        },
      },
      {
        put: {
          item: params.attempt,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
      ...buildAppointmentSyncOps({
        appointment: params.appointment,
        nextPaymentStatus: "AUTHORIZED",
        expectedStatus: params.appointment.status,
        expectedVersion: params.appointment.version,
        nowIso: params.nowIso,
      }),
      this.audit.buildRecordOperation(params.auditInput).operation,
    ];

    if (params.webhookInboxItem) {
      ops.push({
        put: {
          item: params.webhookInboxItem,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      });
    }
    if (params.outboxEvent) {
      ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
    }
    return ops;
  }

  async markAuthorizedTransaction(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    attempt: PaymentAttemptRecord;
    nowIso: string;
    auditInput: RecordAuditInput;
    webhookInboxItem?: WebhookInboxRecord;
    outboxEvent?: NotificationOutboxEventInput;
  }): Promise<PaymentOrderRecord> {
    await this.db.transactWrite(this.buildMarkAuthorizedOps(params));
    return (await this.getPaymentOrder(params.appointment.appointmentId))!;
  }

  // Tx 4 & 11: Commit verified payment capture (+ optional late-capture refundRecommended flag + optional webhook inbox)
  buildCommitCaptureOps(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    attempt: PaymentAttemptRecord;
    captureLock: CapturedPaymentLockRecord;
    lateCaptureOnInactiveAppointment: boolean;
    nowIso: string;
    auditInput: RecordAuditInput;
    webhookInboxItem?: WebhookInboxRecord;
    outboxEvent?: NotificationOutboxEventInput;
  }): TransactOperation[] {
    const ops: TransactOperation[] = [
      {
        update: {
          key: { PK: `APPT#${params.appointment.appointmentId}`, SK: "PAYMENT_ORDER" },
          updateExpression: params.lateCaptureOnInactiveAppointment
            ? "SET #ost = :paid, #aps = :paid, #capAtt = :capAtt, #capRzp = :capRzp, #capAmt = :capAmt, #ac = :nextAc, #la = :capAtt, #rr = :true, #ver = :nextOv, #upd = :upd REMOVE #g1pk, #g1sk"
            : "SET #ost = :paid, #aps = :paid, #capAtt = :capAtt, #capRzp = :capRzp, #capAmt = :capAmt, #ac = :nextAc, #la = :capAtt, #ver = :nextOv, #upd = :upd REMOVE #g1pk, #g1sk",
          conditionExpression:
            "#ver = :expOv AND #aps = :expAps AND #cap = :zero",
          expressionAttributeNames: {
            "#ost": "orderStatus",
            "#aps": "appointmentPaymentStatus",
            "#capAtt": "capturedAttemptId",
            "#capRzp": "capturedRazorpayPaymentId",
            "#capAmt": "capturedAmountPaise",
            "#ac": "attemptCount",
            "#la": "latestAttemptId",
            ...(params.lateCaptureOnInactiveAppointment ? { "#rr": "refundRecommended" } : {}),
            "#ver": "version",
            "#upd": "updatedAt",
            "#g1pk": "GSI1PK",
            "#g1sk": "GSI1SK",
            "#cap": "capturedAmountPaise",
          },
          expressionAttributeValues: {
            ":paid": "PAID",
            ":capAtt": params.attempt.attemptId,
            ":capRzp": params.captureLock.razorpayPaymentId,
            ":capAmt": params.captureLock.amountPaise,
            ":nextAc": params.order.attemptCount + 1,
            ...(params.lateCaptureOnInactiveAppointment ? { ":true": true } : {}),
            ":nextOv": params.order.version + 1,
            ":upd": params.nowIso,
            ":expOv": params.order.version,
            ":expAps": params.order.appointmentPaymentStatus,
            ":zero": 0,
          },
        },
      },
      {
        put: {
          item: params.captureLock,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
      {
        put: {
          item: params.attempt,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
      ...buildAppointmentSyncOps({
        appointment: params.appointment,
        nextPaymentStatus: "PAID",
        expectedStatus: params.appointment.status,
        expectedVersion: params.appointment.version,
        nowIso: params.nowIso,
      }),
      this.audit.buildRecordOperation(params.auditInput).operation,
    ];

    if (params.webhookInboxItem) {
      ops.push({
        put: {
          item: params.webhookInboxItem,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      });
    }
    if (params.outboxEvent) {
      ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
    }

    return ops;
  }

  async commitCaptureTransaction(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    attempt: PaymentAttemptRecord;
    captureLock: CapturedPaymentLockRecord;
    lateCaptureOnInactiveAppointment: boolean;
    nowIso: string;
    auditInput: RecordAuditInput;
    webhookInboxItem?: WebhookInboxRecord;
    outboxEvent?: NotificationOutboxEventInput;
  }): Promise<PaymentOrderRecord> {
    await this.db.transactWrite(this.buildCommitCaptureOps(params));
    return (await this.getPaymentOrder(params.appointment.appointmentId))!;
  }

  // Duplicate capture webhook safety: record secondary capture attempt + lock + audit without crediting order twice
  async recordDuplicateCaptureAnomaly(params: {
    attempt: PaymentAttemptRecord;
    captureLock: CapturedPaymentLockRecord;
    auditInput: RecordAuditInput;
    webhookInboxItem: WebhookInboxRecord;
    outboxEvent?: NotificationOutboxEventInput;
  }): Promise<void> {
    const ops: TransactOperation[] = [
      {
        put: {
          item: params.captureLock,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
      {
        put: {
          item: params.attempt,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
      this.audit.buildRecordOperation(params.auditInput).operation,
      {
        put: {
          item: params.webhookInboxItem,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
    ];
    if (params.outboxEvent) {
      ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
    }
    await this.db.transactWrite(ops);
  }

  // Tx 6: Record FAILED payment attempt without closing canonical PAYMENT_ORDER
  buildRecordFailureOps(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    attempt: PaymentAttemptRecord;
    nowIso: string;
    auditInput: RecordAuditInput;
    webhookInboxItem?: WebhookInboxRecord;
    outboxEvent?: NotificationOutboxEventInput;
  }): TransactOperation[] {
    const ops: TransactOperation[] = [
      {
        update: {
          key: { PK: `APPT#${params.appointment.appointmentId}`, SK: "PAYMENT_ORDER" },
          updateExpression:
            "SET #aps = :failed, #ac = :nextAc, #la = :la, #ver = :nextOv, #upd = :upd",
          conditionExpression:
            "#ver = :expOv AND #aps = :expAps AND #cap = :zero",
          expressionAttributeNames: {
            "#aps": "appointmentPaymentStatus",
            "#ac": "attemptCount",
            "#la": "latestAttemptId",
            "#ver": "version",
            "#upd": "updatedAt",
            "#cap": "capturedAmountPaise",
          },
          expressionAttributeValues: {
            ":failed": "FAILED",
            ":nextAc": params.order.attemptCount + 1,
            ":la": params.attempt.attemptId,
            ":nextOv": params.order.version + 1,
            ":upd": params.nowIso,
            ":expOv": params.order.version,
            ":expAps": params.order.appointmentPaymentStatus,
            ":zero": 0,
          },
        },
      },
      {
        put: {
          item: params.attempt,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
      ...buildAppointmentSyncOps({
        appointment: params.appointment,
        nextPaymentStatus: "FAILED",
        expectedStatus: params.appointment.status,
        expectedVersion: params.appointment.version,
        nowIso: params.nowIso,
      }),
      this.audit.buildRecordOperation(params.auditInput).operation,
    ];

    if (params.webhookInboxItem) {
      ops.push({
        put: {
          item: params.webhookInboxItem,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      });
    }
    if (params.outboxEvent) {
      ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
    }
    return ops;
  }

  async recordFailureTransaction(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    attempt: PaymentAttemptRecord;
    nowIso: string;
    auditInput: RecordAuditInput;
    webhookInboxItem?: WebhookInboxRecord;
    outboxEvent?: NotificationOutboxEventInput;
  }): Promise<PaymentOrderRecord> {
    await this.db.transactWrite(this.buildRecordFailureOps(params));
    return (await this.getPaymentOrder(params.appointment.appointmentId))!;
  }

  // Tx 5 helpers: Webhook inbox durable persistence (initial or monotonic noop or pending retry)
  async putWebhookInboxRecord(params: {
    inbox: WebhookInboxRecord;
    auditInput?: RecordAuditInput;
  }): Promise<void> {
    const ops: TransactOperation[] = [
      {
        put: {
          item: params.inbox,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
    ];
    if (params.auditInput) {
      ops.push(this.audit.buildRecordOperation(params.auditInput).operation);
    }
    await this.db.transactWrite(ops);
  }

  async updateWebhookInboxPendingOrDeadLetter(params: {
    inbox: WebhookInboxRecord;
    nextStatus: "PENDING_RETRY" | "DEAD_LETTER";
    nextAttempts: number;
    nextRetryAt: number;
    nextLeaseExpiresAt: number;
    lastError: string;
    nowIso: string;
    ttl?: number;
    auditInput?: RecordAuditInput;
  }): Promise<void> {
    const gsi1Pk =
      params.nextStatus === "DEAD_LETTER"
        ? "PAYMENT_WEBHOOK#DEAD_LETTER"
        : "PAYMENT_WEBHOOK#PENDING";
    const gsi1Sk =
      params.nextStatus === "DEAD_LETTER"
        ? `TS#${params.nowIso}#${params.inbox.eventId}`
        : `NEXT#${padEpochSeconds(params.nextRetryAt)}#${params.inbox.eventId}`;

    const ops: TransactOperation[] = [
      {
        update: {
          key: { PK: params.inbox.PK, SK: "META" },
          updateExpression: params.ttl
            ? "SET #is = :is, #att = :att, #nra = :nra, #le = :le, #err = :err, #g1pk = :g1pk, #g1sk = :g1sk, #upd = :upd, #ttl = :ttl"
            : "SET #is = :is, #att = :att, #nra = :nra, #le = :le, #err = :err, #g1pk = :g1pk, #g1sk = :g1sk, #upd = :upd",
          conditionExpression: "#is = :expIs AND #att = :expAtt",
          expressionAttributeNames: {
            "#is": "inboxStatus",
            "#att": "attempts",
            "#nra": "nextRetryAt",
            "#le": "leaseExpiresAt",
            "#err": "lastError",
            "#g1pk": "GSI1PK",
            "#g1sk": "GSI1SK",
            "#upd": "updatedAt",
            ...(params.ttl ? { "#ttl": "ttl" } : {}),
          },
          expressionAttributeValues: {
            ":is": params.nextStatus,
            ":att": params.nextAttempts,
            ":nra": params.nextRetryAt,
            ":le": params.nextLeaseExpiresAt,
            ":err": params.lastError,
            ":g1pk": gsi1Pk,
            ":g1sk": gsi1Sk,
            ":upd": params.nowIso,
            ...(params.ttl ? { ":ttl": params.ttl } : {}),
            ":expIs": params.inbox.inboxStatus,
            ":expAtt": params.inbox.attempts,
          },
        },
      },
    ];
    if (params.auditInput) {
      ops.push(this.audit.buildRecordOperation(params.auditInput).operation);
    }
    await this.db.transactWrite(ops);
  }

  async resolvePendingWebhookRecord(params: {
    inbox: WebhookInboxRecord;
    finalStatus: "PROCESSED" | "NOOP_MONOTONIC";
    nowIso: string;
    ttl: number;
    additionalOps?: TransactOperation[];
  }): Promise<void> {
    const ops: TransactOperation[] = [
      ...(params.additionalOps ?? []),
      {
        update: {
          key: { PK: params.inbox.PK, SK: "META" },
          updateExpression:
            "SET #is = :fs, #upd = :upd, #ttl = :ttl REMOVE #g1pk, #g1sk",
          conditionExpression: "#is = :expIs AND #att = :expAtt",
          expressionAttributeNames: {
            "#is": "inboxStatus",
            "#upd": "updatedAt",
            "#ttl": "ttl",
            "#g1pk": "GSI1PK",
            "#g1sk": "GSI1SK",
          },
          expressionAttributeValues: {
            ":fs": params.finalStatus,
            ":upd": params.nowIso,
            ":ttl": params.ttl,
            ":expIs": params.inbox.inboxStatus,
            ":expAtt": params.inbox.attempts,
          },
        },
      },
    ];
    await this.db.transactWrite(ops);
  }

  // Tx 7 & 8: Atomic partial or full refund reservation before calling Razorpay
  buildReserveRefundOps(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    refund: RefundRecord;
    recoveryTask: RefundRecoveryTaskRecord;
    nowIso: string;
    auditInput: RecordAuditInput;
    outboxEvent?: NotificationOutboxEventInput;
  }): TransactOperation[] {
    const nextPending = params.order.pendingRefundAmountPaise + params.refund.amountPaise;

    const ops: TransactOperation[] = [
      {
        update: {
          key: { PK: `APPT#${params.appointment.appointmentId}`, SK: "PAYMENT_ORDER" },
          updateExpression:
            "SET #aps = :refundPending, #pend = :nextPend, #actRf = :rfId, #rfLease = :rfLease, #ver = :nextOv, #upd = :upd",
          conditionExpression:
            "#ver = :expOv AND #aps = :expAps AND #pend = :expPend AND #ref = :expRef AND #cap = :expCap",
          expressionAttributeNames: {
            "#aps": "appointmentPaymentStatus",
            "#pend": "pendingRefundAmountPaise",
            "#actRf": "activeRefundId",
            "#rfLease": "refundLeaseExpiresAt",
            "#ver": "version",
            "#upd": "updatedAt",
            "#ref": "refundedAmountPaise",
            "#cap": "capturedAmountPaise",
          },
          expressionAttributeValues: {
            ":refundPending": "REFUND_PENDING",
            ":nextPend": nextPending,
            ":rfId": params.refund.refundId,
            ":rfLease": params.refund.leaseExpiresAt,
            ":nextOv": params.order.version + 1,
            ":upd": params.nowIso,
            ":expOv": params.order.version,
            ":expAps": params.order.appointmentPaymentStatus,
            ":expPend": params.order.pendingRefundAmountPaise,
            ":expRef": params.order.refundedAmountPaise,
            ":expCap": params.order.capturedAmountPaise,
          },
        },
      },
      {
        put: {
          item: params.refund,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
      {
        put: {
          item: params.recoveryTask,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      },
      ...buildAppointmentSyncOps({
        appointment: params.appointment,
        nextPaymentStatus: "REFUND_PENDING",
        expectedStatus: params.appointment.status,
        expectedVersion: params.appointment.version,
        nowIso: params.nowIso,
      }),
      this.audit.buildRecordOperation(params.auditInput).operation,
    ];
    if (params.outboxEvent) {
      ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
    }
    return ops;
  }

  async reserveRefundTransaction(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    refund: RefundRecord;
    recoveryTask: RefundRecoveryTaskRecord;
    nowIso: string;
    auditInput: RecordAuditInput;
    outboxEvent?: NotificationOutboxEventInput;
  }): Promise<{ order: PaymentOrderRecord; refund: RefundRecord }> {
    await this.db.transactWrite(this.buildReserveRefundOps(params));
    return {
      order: (await this.getPaymentOrder(params.appointment.appointmentId))!,
      refund: (await this.getRefundById(
        params.appointment.appointmentId,
        params.refund.refundId
      ))!,
    };
  }

  // Intermediate async state when Razorpay returns status === "pending" (keeps pending reservation intact!)
  async markRefundPendingExternal(params: {
    refund: RefundRecord;
    razorpayRefundId: string;
    previousTaskLeaseExpiresAt: number;
    nextLeaseExpiresAt: number;
    nextRecoveryAttempts: number;
    nowIso: string;
  }): Promise<RefundRecord> {
    const newTask: RefundRecoveryTaskRecord = {
      PK: "PAYMENT_RECOVERY#REFUND",
      SK: `TASK#${padEpochSeconds(params.nextLeaseExpiresAt)}#${params.refund.appointmentId}#${params.refund.refundId}`,
      entityKind: "PAYMENT_REFUND_RECOVERY_TASK",
      appointmentId: params.refund.appointmentId,
      refundId: params.refund.refundId,
      razorpayPaymentId: params.refund.razorpayPaymentId,
      leaseExpiresAt: params.nextLeaseExpiresAt,
      createdAt: params.refund.createdAt,
    };

    const ops: TransactOperation[] = [
      {
        update: {
          key: {
            PK: `APPT#${params.refund.appointmentId}`,
            SK: `REFUND#${params.refund.refundId}`,
          },
          updateExpression:
            "SET #st = :pending, #rzpRf = :rzpRf, #g2pk = :g2pk, #g2sk = :g2sk, #lease = :lease, #ra = :ra, #ver = :nextVer, #upd = :upd",
          conditionExpression: "#ver = :expVer AND #st = :expSt",
          expressionAttributeNames: {
            "#st": "status",
            "#rzpRf": "razorpayRefundId",
            "#g2pk": "GSI2PK",
            "#g2sk": "GSI2SK",
            "#lease": "leaseExpiresAt",
            "#ra": "recoveryAttempts",
            "#ver": "version",
            "#upd": "updatedAt",
          },
          expressionAttributeValues: {
            ":pending": "PENDING",
            ":rzpRf": params.razorpayRefundId,
            ":g2pk": `RAZORPAY_REFUND#${params.razorpayRefundId}`,
            ":g2sk": "META",
            ":lease": params.nextLeaseExpiresAt,
            ":ra": params.nextRecoveryAttempts,
            ":nextVer": params.refund.version + 1,
            ":upd": params.nowIso,
            ":expVer": params.refund.version,
            ":expSt": params.refund.status,
          },
        },
      },
    ];

    if (params.nextLeaseExpiresAt !== params.previousTaskLeaseExpiresAt) {
      ops.push(
        {
          delete: {
            key: {
              PK: "PAYMENT_RECOVERY#REFUND",
              SK: `TASK#${padEpochSeconds(params.previousTaskLeaseExpiresAt)}#${params.refund.appointmentId}#${params.refund.refundId}`,
            },
          },
        },
        {
          put: {
            item: newTask,
            conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
          },
        }
      );
    }

    await this.db.transactWrite(ops);
    return (await this.getRefundById(params.refund.appointmentId, params.refund.refundId))!;
  }

  async renewRefundRecoveryLease(params: {
    refund: RefundRecord;
    previousTaskLeaseExpiresAt: number;
    nextLeaseExpiresAt: number;
    nextRecoveryAttempts: number;
    exhausted: boolean;
    nowIso: string;
    auditInput?: RecordAuditInput;
  }): Promise<void> {
    const ops: TransactOperation[] = [
      {
        update: {
          key: {
            PK: `APPT#${params.refund.appointmentId}`,
            SK: `REFUND#${params.refund.refundId}`,
          },
          updateExpression:
            "SET #lease = :lease, #ra = :ra, #exh = :exh, #ver = :nextVer, #upd = :upd",
          conditionExpression: "#ver = :expVer AND #st = :expSt",
          expressionAttributeNames: {
            "#lease": "leaseExpiresAt",
            "#ra": "recoveryAttempts",
            "#exh": "exhausted",
            "#ver": "version",
            "#upd": "updatedAt",
            "#st": "status",
          },
          expressionAttributeValues: {
            ":lease": params.nextLeaseExpiresAt,
            ":ra": params.nextRecoveryAttempts,
            ":exh": params.exhausted,
            ":nextVer": params.refund.version + 1,
            ":upd": params.nowIso,
            ":expVer": params.refund.version,
            ":expSt": params.refund.status,
          },
        },
      },
    ];

    if (params.exhausted || params.nextLeaseExpiresAt !== params.previousTaskLeaseExpiresAt) {
      ops.push({
        delete: {
          key: {
            PK: "PAYMENT_RECOVERY#REFUND",
            SK: `TASK#${padEpochSeconds(params.previousTaskLeaseExpiresAt)}#${params.refund.appointmentId}#${params.refund.refundId}`,
          },
        },
      });
    }

    if (!params.exhausted && params.nextLeaseExpiresAt !== params.previousTaskLeaseExpiresAt) {
      ops.push({
        put: {
          item: {
            PK: "PAYMENT_RECOVERY#REFUND",
            SK: `TASK#${padEpochSeconds(params.nextLeaseExpiresAt)}#${params.refund.appointmentId}#${params.refund.refundId}`,
            entityKind: "PAYMENT_REFUND_RECOVERY_TASK",
            appointmentId: params.refund.appointmentId,
            refundId: params.refund.refundId,
            razorpayPaymentId: params.refund.razorpayPaymentId,
            leaseExpiresAt: params.nextLeaseExpiresAt,
            createdAt: params.refund.createdAt,
          },
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      });
    }

    if (params.auditInput) {
      ops.push(this.audit.buildRecordOperation(params.auditInput).operation);
    }

    await this.db.transactWrite(ops);
  }

  // Tx 9: Refund success reconciliation (only after Razorpay status === "processed")
  buildFinalizeRefundSuccessOps(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    refund: RefundRecord;
    razorpayRefundId: string;
    taskLeaseExpiresAt: number;
    nowIso: string;
    auditInput: RecordAuditInput;
    webhookInboxItem?: WebhookInboxRecord;
    outboxEvent?: NotificationOutboxEventInput;
  }): TransactOperation[] {
    const nextPending = Math.max(0, params.order.pendingRefundAmountPaise - params.refund.amountPaise);
    const nextRefunded = params.order.refundedAmountPaise + params.refund.amountPaise;
    const nextPaymentStatus: PaymentStatus =
      nextPending > 0
        ? "REFUND_PENDING"
        : nextRefunded >= params.order.capturedAmountPaise
        ? "REFUNDED"
        : "PARTIALLY_REFUNDED";

    const ops: TransactOperation[] = [
      {
        update: {
          key: { PK: `APPT#${params.appointment.appointmentId}`, SK: "PAYMENT_ORDER" },
          updateExpression:
            "SET #aps = :nextAps, #pend = :nextPend, #ref = :nextRef, #ver = :nextOv, #upd = :upd REMOVE #actRf, #rfLease",
          conditionExpression:
            "#ver = :expOv AND #pend = :expPend AND #ref = :expRef",
          expressionAttributeNames: {
            "#aps": "appointmentPaymentStatus",
            "#pend": "pendingRefundAmountPaise",
            "#ref": "refundedAmountPaise",
            "#ver": "version",
            "#upd": "updatedAt",
            "#actRf": "activeRefundId",
            "#rfLease": "refundLeaseExpiresAt",
          },
          expressionAttributeValues: {
            ":nextAps": nextPaymentStatus,
            ":nextPend": nextPending,
            ":nextRef": nextRefunded,
            ":nextOv": params.order.version + 1,
            ":upd": params.nowIso,
            ":expOv": params.order.version,
            ":expPend": params.order.pendingRefundAmountPaise,
            ":expRef": params.order.refundedAmountPaise,
          },
        },
      },
      {
        update: {
          key: {
            PK: `APPT#${params.appointment.appointmentId}`,
            SK: `REFUND#${params.refund.refundId}`,
          },
          updateExpression:
            "SET #st = :proc, #rzpRf = :rzpRf, #g2pk = :g2pk, #g2sk = :g2sk, #pa = :pa, #ver = :nextRv, #upd = :upd",
          conditionExpression: "#ver = :expRv AND #st = :expRfSt",
          expressionAttributeNames: {
            "#st": "status",
            "#rzpRf": "razorpayRefundId",
            "#g2pk": "GSI2PK",
            "#g2sk": "GSI2SK",
            "#pa": "processedAt",
            "#ver": "version",
            "#upd": "updatedAt",
          },
          expressionAttributeValues: {
            ":proc": "PROCESSED",
            ":rzpRf": params.razorpayRefundId,
            ":g2pk": `RAZORPAY_REFUND#${params.razorpayRefundId}`,
            ":g2sk": "META",
            ":pa": params.nowIso,
            ":nextRv": params.refund.version + 1,
            ":upd": params.nowIso,
            ":expRv": params.refund.version,
            ":expRfSt": params.refund.status,
          },
        },
      },
      {
        delete: {
          key: {
            PK: "PAYMENT_RECOVERY#REFUND",
            SK: `TASK#${padEpochSeconds(params.taskLeaseExpiresAt)}#${params.appointment.appointmentId}#${params.refund.refundId}`,
          },
        },
      },
      ...buildAppointmentSyncOps({
        appointment: params.appointment,
        nextPaymentStatus,
        expectedStatus: params.appointment.status,
        expectedVersion: params.appointment.version,
        nowIso: params.nowIso,
      }),
      this.audit.buildRecordOperation(params.auditInput).operation,
    ];

    if (params.webhookInboxItem) {
      ops.push({
        put: {
          item: params.webhookInboxItem,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      });
    }
    if (params.outboxEvent) {
      ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
    }

    return ops;
  }

  async finalizeRefundSuccessTransaction(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    refund: RefundRecord;
    razorpayRefundId: string;
    taskLeaseExpiresAt: number;
    nowIso: string;
    auditInput: RecordAuditInput;
    webhookInboxItem?: WebhookInboxRecord;
    outboxEvent?: NotificationOutboxEventInput;
  }): Promise<{ order: PaymentOrderRecord; refund: RefundRecord }> {
    await this.db.transactWrite(this.buildFinalizeRefundSuccessOps(params));
    return {
      order: (await this.getPaymentOrder(params.appointment.appointmentId))!,
      refund: (await this.getRefundById(
        params.appointment.appointmentId,
        params.refund.refundId
      ))!,
    };
  }

  // Tx 10: Release refund reservation upon confirmed Razorpay failure
  buildReleaseFailedRefundOps(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    refund: RefundRecord;
    taskLeaseExpiresAt: number;
    failureReason: string;
    razorpayRefundId?: string;
    nowIso: string;
    auditInput: RecordAuditInput;
    webhookInboxItem?: WebhookInboxRecord;
    outboxEvent?: NotificationOutboxEventInput;
  }): TransactOperation[] {
    const nextPending = Math.max(0, params.order.pendingRefundAmountPaise - params.refund.amountPaise);
    const restoredPaymentStatus: PaymentStatus =
      nextPending > 0
        ? "REFUND_PENDING"
        : params.order.refundedAmountPaise > 0
        ? "PARTIALLY_REFUNDED"
        : "PAID";

    const ops: TransactOperation[] = [
      {
        update: {
          key: { PK: `APPT#${params.appointment.appointmentId}`, SK: "PAYMENT_ORDER" },
          updateExpression:
            "SET #aps = :restoredAps, #pend = :nextPend, #ver = :nextOv, #upd = :upd REMOVE #actRf, #rfLease",
          conditionExpression:
            "#ver = :expOv AND #pend = :expPend AND #ref = :expRef",
          expressionAttributeNames: {
            "#aps": "appointmentPaymentStatus",
            "#pend": "pendingRefundAmountPaise",
            "#ver": "version",
            "#upd": "updatedAt",
            "#actRf": "activeRefundId",
            "#rfLease": "refundLeaseExpiresAt",
            "#ref": "refundedAmountPaise",
          },
          expressionAttributeValues: {
            ":restoredAps": restoredPaymentStatus,
            ":nextPend": nextPending,
            ":nextOv": params.order.version + 1,
            ":upd": params.nowIso,
            ":expOv": params.order.version,
            ":expPend": params.order.pendingRefundAmountPaise,
            ":expRef": params.order.refundedAmountPaise,
          },
        },
      },
      {
        update: {
          key: {
            PK: `APPT#${params.appointment.appointmentId}`,
            SK: `REFUND#${params.refund.refundId}`,
          },
          updateExpression: params.razorpayRefundId
            ? "SET #st = :failed, #fr = :fr, #rzpRf = :rzpRf, #ver = :nextRv, #upd = :upd"
            : "SET #st = :failed, #fr = :fr, #ver = :nextRv, #upd = :upd",
          conditionExpression: "#ver = :expRv AND #st = :expRfSt",
          expressionAttributeNames: {
            "#st": "status",
            "#fr": "failureReason",
            ...(params.razorpayRefundId ? { "#rzpRf": "razorpayRefundId" } : {}),
            "#ver": "version",
            "#upd": "updatedAt",
          },
          expressionAttributeValues: {
            ":failed": "FAILED",
            ":fr": params.failureReason,
            ...(params.razorpayRefundId ? { ":rzpRf": params.razorpayRefundId } : {}),
            ":nextRv": params.refund.version + 1,
            ":upd": params.nowIso,
            ":expRv": params.refund.version,
            ":expRfSt": params.refund.status,
          },
        },
      },
      {
        delete: {
          key: {
            PK: "PAYMENT_RECOVERY#REFUND",
            SK: `TASK#${padEpochSeconds(params.taskLeaseExpiresAt)}#${params.appointment.appointmentId}#${params.refund.refundId}`,
          },
        },
      },
      ...buildAppointmentSyncOps({
        appointment: params.appointment,
        nextPaymentStatus: restoredPaymentStatus,
        expectedStatus: params.appointment.status,
        expectedVersion: params.appointment.version,
        nowIso: params.nowIso,
      }),
      this.audit.buildRecordOperation(params.auditInput).operation,
    ];

    if (params.webhookInboxItem) {
      ops.push({
        put: {
          item: params.webhookInboxItem,
          conditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
        },
      });
    }
    if (params.outboxEvent) {
      ops.push(buildNotificationOutboxPutOp(params.outboxEvent));
    }

    return ops;
  }

  async releaseFailedRefundTransaction(params: {
    appointment: AppointmentRecord;
    order: PaymentOrderRecord;
    refund: RefundRecord;
    taskLeaseExpiresAt: number;
    failureReason: string;
    razorpayRefundId?: string;
    nowIso: string;
    auditInput: RecordAuditInput;
    webhookInboxItem?: WebhookInboxRecord;
    outboxEvent?: NotificationOutboxEventInput;
  }): Promise<{ order: PaymentOrderRecord; refund: RefundRecord }> {
    await this.db.transactWrite(this.buildReleaseFailedRefundOps(params));
    return {
      order: (await this.getPaymentOrder(params.appointment.appointmentId))!,
      refund: (await this.getRefundById(
        params.appointment.appointmentId,
        params.refund.refundId
      ))!,
    };
  }
}
