import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AppSecrets, SecretsLoader } from "../config/secrets.js";
import { requireRole } from "../middleware/auth.js";
import type { RateLimiter } from "../middleware/rateLimit.js";
import {
  buildDeterministicReceipt,
  buildRefundReceipt,
  RazorpayUpstreamError,
  verifyCheckoutSignature,
  verifyWebhookSignatureWithRotation,
  type RazorpayOrderDto,
  type RazorpayProvider,
} from "../providers/razorpayProvider.js";
import type {
  AppointmentRecord,
  AppointmentRepository,
} from "../repositories/appointmentRepository.js";
import type { AuditRepository } from "../repositories/auditRepository.js";
import type { IdempotencyService } from "../repositories/idempotencyRepository.js";
import type { NotificationOutboxEventInput } from "../repositories/notificationRepository.js";
import {
  padEpochSeconds,
  type PaymentAttemptRecord,
  type PaymentOrderRecord,
  type PaymentRepository,
  type RefundRecord,
  type WebhookInboxRecord,
} from "../repositories/paymentRepository.js";
import { safeTextSchema } from "../security/sanitize.js";
import {
  AppError,
  type AppointmentStatus,
  type AuthenticatedUser,
  type PaymentStatus,
} from "../types/common.js";
import { parseStrictCalendarDate } from "../utils/time.js";
import type { DoctorService } from "./doctorService.js";

const ORDER_TTL_SECONDS = 30 * 60;
const CREATING_LEASE_SECONDS = 30;
const REFUND_LEASE_SECONDS = 30;
const WEBHOOK_LEASE_SECONDS = 30;
const WEBHOOK_TTL_SECONDS = 7 * 24 * 60 * 60;
const RECOVERY_BATCH_SIZE = 25;
const MAX_ORDER_RECOVERY_ATTEMPTS = 5;
const MAX_WEBHOOK_RETRIES = 8;
const MAX_REFUND_RECOVERY_ATTEMPTS = 8;

const createOrderBodySchema = z.object({}).strict();

const verifyPaymentBodySchema = z
  .object({
    razorpay_order_id: z.string().trim().min(1).max(64),
    razorpay_payment_id: z
      .string()
      .trim()
      .regex(/^pay_[A-Za-z0-9]+$/, "Invalid Razorpay payment ID"),
    razorpay_signature: z.string().trim().min(16).max(256),
  })
  .strict();

const failPaymentBodySchema = z
  .object({
    razorpay_order_id: z.string().trim().min(1).max(64),
    razorpay_payment_id: z
      .string()
      .trim()
      .regex(/^pay_[A-Za-z0-9]+$/)
      .optional(),
    errorCode: safeTextSchema({ field: "errorCode", min: 1, max: 64 }).optional(),
    errorDescription: safeTextSchema({
      field: "errorDescription",
      min: 1,
      max: 250,
    }).optional(),
    errorSource: safeTextSchema({ field: "errorSource", min: 1, max: 64 }).optional(),
  })
  .strict();

const refundBodySchema = z
  .object({
    reason: safeTextSchema({ field: "reason", min: 3, max: 300 }),
    amountPaise: z.number().int().min(100).max(5000000).optional(),
  })
  .strict();

const listApptPaymentsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).optional(),
    cursor: z.string().trim().max(1024).optional(),
  })
  .strict();

const listAdminPaymentsQuerySchema = z
  .object({
    status: z.string().trim().min(1).max(32).optional(),
    kind: z.enum(["ATTEMPT", "REFUND"]).optional(),
    from: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    cursor: z.string().trim().max(1024).optional(),
  })
  .strict();

const webhookEnvelopeSchema = z.object({
  event: z.string().min(1).max(64),
  payload: z.object({
    payment: z
      .object({
        entity: z.object({
          id: z.string().min(1),
          order_id: z.string().min(1).nullable().optional(),
          amount: z.number().int().nonnegative(),
          currency: z.string().min(1),
          status: z.string().min(1),
          error_code: z.string().nullable().optional(),
          error_description: z.string().nullable().optional(),
        }),
      })
      .optional(),
    refund: z
      .object({
        entity: z.object({
          id: z.string().min(1),
          payment_id: z.string().min(1),
          amount: z.number().int().positive(),
          currency: z.string().min(1),
          status: z.string().min(1),
        }),
      })
      .optional(),
  }),
});

export interface SanitizedPaymentOrderView {
  appointmentId: string;
  orderGeneration: number;
  razorpayOrderId?: string;
  receipt: string;
  amountPaise: number;
  currency: "INR";
  orderStatus: PaymentOrderRecord["orderStatus"];
  appointmentPaymentStatus: PaymentStatus;
  capturedAmountPaise: number;
  refundedAmountPaise: number;
  pendingRefundAmountPaise: number;
  refundRecommended?: boolean;
  attemptCount: number;
  orderExpiresAt?: number;
  createdAt: string;
  updatedAt: string;
}

export interface SanitizedPaymentAttemptView {
  attemptId: string;
  appointmentId: string;
  razorpayOrderId: string;
  razorpayPaymentId?: string;
  amountPaise: number;
  currency: "INR";
  status: PaymentAttemptRecord["status"];
  source: PaymentAttemptRecord["source"];
  failureCode?: string;
  failureDescription?: string;
  failureSource?: string;
  duplicateCaptureNeedsRefund?: boolean;
  createdAt: string;
  capturedAt?: string;
  failedAt?: string;
}

export interface SanitizedRefundView {
  refundId: string;
  appointmentId: string;
  razorpayPaymentId: string;
  razorpayRefundId?: string;
  amountPaise: number;
  currency: "INR";
  reason: string;
  status: RefundRecord["status"];
  exhausted?: boolean;
  failureReason?: string;
  createdAt: string;
  processedAt?: string;
}

export interface PaymentChangedEvent {
  action:
    | "PAYMENT_ORDER_CREATED"
    | "PAYMENT_AUTHORIZED"
    | "PAYMENT_CAPTURED"
    | "PAYMENT_CAPTURED_ON_INACTIVE_APPOINTMENT"
    | "PAYMENT_FAILED"
    | "PAYMENT_REFUND_INITIATED"
    | "PAYMENT_REFUND_COMPLETED"
    | "PAYMENT_REFUND_FAILED";
  appointmentId: string;
  patientId: string;
  doctorId: string;
  appointmentStatus: AppointmentStatus;
  paymentStatus: PaymentStatus;
  refundRecommended?: boolean;
}

export interface PaymentRecoverySweepResult {
  webhooksProcessed: number;
  webhooksRetried: number;
  webhooksDeadLettered: number;
  ordersRecovered: number;
  ordersExhausted: number;
  refundsReconciled: number;
  refundsFailed: number;
  refundsExhausted: number;
}

function toOrderView(order: PaymentOrderRecord): SanitizedPaymentOrderView {
  return {
    appointmentId: order.appointmentId,
    orderGeneration: order.orderGeneration,
    ...(order.razorpayOrderId ? { razorpayOrderId: order.razorpayOrderId } : {}),
    receipt: order.receipt,
    amountPaise: order.amountPaise,
    currency: order.currency,
    orderStatus: order.orderStatus,
    appointmentPaymentStatus: order.appointmentPaymentStatus,
    capturedAmountPaise: order.capturedAmountPaise,
    refundedAmountPaise: order.refundedAmountPaise,
    pendingRefundAmountPaise: order.pendingRefundAmountPaise,
    ...(order.refundRecommended ? { refundRecommended: order.refundRecommended } : {}),
    attemptCount: order.attemptCount,
    ...(order.orderExpiresAt ? { orderExpiresAt: order.orderExpiresAt } : {}),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

function toAttemptView(attempt: PaymentAttemptRecord): SanitizedPaymentAttemptView {
  return {
    attemptId: attempt.attemptId,
    appointmentId: attempt.appointmentId,
    razorpayOrderId: attempt.razorpayOrderId,
    ...(attempt.razorpayPaymentId ? { razorpayPaymentId: attempt.razorpayPaymentId } : {}),
    amountPaise: attempt.amountPaise,
    currency: attempt.currency,
    status: attempt.status,
    source: attempt.source,
    ...(attempt.failureCode ? { failureCode: attempt.failureCode } : {}),
    ...(attempt.failureDescription
      ? { failureDescription: attempt.failureDescription }
      : {}),
    ...(attempt.failureSource ? { failureSource: attempt.failureSource } : {}),
    ...(attempt.duplicateCaptureNeedsRefund
      ? { duplicateCaptureNeedsRefund: attempt.duplicateCaptureNeedsRefund }
      : {}),
    createdAt: attempt.createdAt,
    ...(attempt.capturedAt ? { capturedAt: attempt.capturedAt } : {}),
    ...(attempt.failedAt ? { failedAt: attempt.failedAt } : {}),
  };
}

function toRefundView(refund: RefundRecord): SanitizedRefundView {
  return {
    refundId: refund.refundId,
    appointmentId: refund.appointmentId,
    razorpayPaymentId: refund.razorpayPaymentId,
    ...(refund.razorpayRefundId ? { razorpayRefundId: refund.razorpayRefundId } : {}),
    amountPaise: refund.amountPaise,
    currency: refund.currency,
    reason: refund.reason,
    status: refund.status,
    ...(refund.exhausted ? { exhausted: refund.exhausted } : {}),
    ...(refund.failureReason ? { failureReason: refund.failureReason } : {}),
    createdAt: refund.createdAt,
    ...(refund.processedAt ? { processedAt: refund.processedAt } : {}),
  };
}

function resolveImmutableFeePaise(appointment: AppointmentRecord): number {
  const feeInr = appointment.consultationFeeInr;
  if (!Number.isInteger(feeInr) || feeInr < 50 || feeInr > 50000) {
    throw new AppError(
      409,
      "CONFLICT",
      "Appointment fee snapshot is missing or invalid; backfill required before payment"
    );
  }
  const paise = feeInr * 100;
  if (!Number.isSafeInteger(paise)) {
    throw new AppError(409, "CONFLICT", "Invalid appointment fee amount");
  }
  return paise;
}

function isProtectedNonFailedState(status: PaymentStatus): boolean {
  return (
    status === "AUTHORIZED" ||
    status === "PAID" ||
    status === "REFUND_PENDING" ||
    status === "PARTIALLY_REFUNDED" ||
    status === "REFUNDED"
  );
}

function isConflictOrCancelled(err: unknown): boolean {
  if (!(err instanceof AppError)) return false;
  return err.code === "CONFLICT";
}

function assertValidRazorpayOrderDto(
  dto: RazorpayOrderDto,
  expectedAmountPaise: number,
  expectedReceipt: string
): void {
  if (
    !dto.id.startsWith("order_") ||
    dto.amount !== expectedAmountPaise ||
    dto.currency !== "INR" ||
    (dto.receipt && dto.receipt !== expectedReceipt)
  ) {
    throw new AppError(
      409,
      "CONFLICT",
      "Razorpay order response did not match stored appointment snapshot"
    );
  }
}

export class PaymentService {
  constructor(
    private readonly deps: {
      payments: PaymentRepository;
      appointments: AppointmentRepository;
      doctorService: DoctorService;
      audits: AuditRepository;
      idempotency: IdempotencyService;
      razorpay: RazorpayProvider;
      secretsLoader: SecretsLoader;
      rateLimiter?: RateLimiter;
      nowSeconds?: () => number;
      onPaymentChanged?: (event: PaymentChangedEvent) => Promise<void>;
      onNotificationOutboxCreated?: (outboxId: string) => Promise<void>;
    }
  ) {}

  private nowEpoch(): number {
    return this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000);
  }

  private nowIso(epoch = this.nowEpoch()): string {
    return new Date(epoch * 1000).toISOString();
  }

  private async emitOutboxSafely(outboxId?: string): Promise<void> {
    if (!outboxId || !this.deps.onNotificationOutboxCreated) return;
    try {
      await this.deps.onNotificationOutboxCreated(outboxId);
    } catch {
      // Outbox event is durably persisted; recovery worker will dispatch it
    }
  }

  private async emitChanged(
    event: PaymentChangedEvent,
    outboxId?: string
  ): Promise<void> {
    if (this.deps.onPaymentChanged) {
      await this.deps.onPaymentChanged(event);
    }
    await this.emitOutboxSafely(outboxId);
  }

  private async getSecrets(): Promise<AppSecrets> {
    return this.deps.secretsLoader.getSecrets();
  }

  async createOrder(
    caller: AuthenticatedUser,
    appointmentId: string,
    rawBody: unknown,
    meta: { idempotencyKey?: string; ipAddress: string; requestId: string }
  ): Promise<{
    paymentOrder: SanitizedPaymentOrderView;
    checkout: {
      keyId: string;
      orderId: string;
      amountPaise: number;
      currency: "INR";
      receipt: string;
      appointmentId: string;
    };
    reusedOrder: boolean;
    replayed: boolean;
  }> {
    requireRole(caller, ["PATIENT"]);
    createOrderBodySchema.parse(rawBody ?? {});

    if (this.deps.rateLimiter) {
      await this.deps.rateLimiter.enforce({
        policy: { scope: "payment_order", maxRequests: 20, windowSeconds: 60 },
        identifier: caller.userId,
        nowSeconds: this.nowEpoch(),
      });
    }

    const outcome = await this.deps.idempotency.execute<{
      paymentOrder: SanitizedPaymentOrderView;
      checkout: {
        keyId: string;
        orderId: string;
        amountPaise: number;
        currency: "INR";
        receipt: string;
        appointmentId: string;
      };
      reusedOrder: boolean;
    }>({
      userId: caller.userId,
      operationId: meta.idempotencyKey,
      method: "POST",
      path: `/appointments/${appointmentId}/payments/order`,
      body: {},
      statusCode: 201,
      run: async () => {
        const nowEpoch = this.nowEpoch();
        const nowIso = this.nowIso(nowEpoch);

        const appointment = await this.deps.appointments.getById(appointmentId);
        if (!appointment) {
          throw new AppError(404, "NOT_FOUND", "Appointment not found");
        }
        if (appointment.patientId !== caller.userId) {
          throw new AppError(
            403,
            "FORBIDDEN",
            "Cannot initiate payment for another patient's appointment"
          );
        }
        if (appointment.status !== "PENDING" && appointment.status !== "CONFIRMED") {
          throw new AppError(
            409,
            "CONFLICT",
            `Cannot create payment order when appointment is ${appointment.status}`
          );
        }

        const expectedAmountPaise = resolveImmutableFeePaise(appointment);
        let order = await this.deps.payments.getPaymentOrder(appointmentId);

        if (order) {
          if (
            order.capturedAmountPaise > 0 ||
            isProtectedNonFailedState(order.appointmentPaymentStatus) ||
            order.orderStatus === "PAID"
          ) {
            throw new AppError(
              409,
              "CONFLICT",
              "Payment is already authorized, paid, or refunded for this appointment"
            );
          }

          if (
            order.orderStatus === "CREATED" &&
            order.razorpayOrderId &&
            (order.orderExpiresAt ?? 0) > nowEpoch
          ) {
            return {
              paymentOrder: toOrderView(order),
              checkout: {
                keyId: this.deps.razorpay.keyId,
                orderId: order.razorpayOrderId,
                amountPaise: order.amountPaise,
                currency: order.currency,
                receipt: order.receipt,
                appointmentId,
              },
              reusedOrder: true,
            };
          }

          if (order.orderStatus === "CREATING") {
            if (order.leaseExpiresAt > nowEpoch) {
              throw new AppError(
                409,
                "CONFLICT",
                "Payment order creation is currently in progress; retry shortly"
              );
            }

            if (order.recoveryAttempts >= MAX_ORDER_RECOVERY_ATTEMPTS) {
              await this.deps.payments.markOrderRecoveryExhausted({
                order,
                nowIso,
                auditInput: {
                  actorId: caller.userId,
                  actorRole: caller.role,
                  action: "PAYMENT_ORDER_RECOVERY_EXHAUSTED",
                  entityType: "PAYMENT_ORDER",
                  entityId: appointmentId,
                  after: {
                    orderGeneration: order.orderGeneration,
                    recoveryAttempts: order.recoveryAttempts,
                  },
                  ipAddress: meta.ipAddress,
                  requestId: meta.requestId,
                  now: new Date(nowIso),
                },
              });
              throw new AppError(
                409,
                "CONFLICT",
                "Order creation recovery attempts exhausted"
              );
            }

            // Renew lease on SAME receipt & orderGeneration first (never mint duplicate receipt while outcome uncertain)
            order = await this.deps.payments.renewOrderCreatingLease({
              appointmentId,
              expectedVersion: order.version,
              expectedOrderStatus: "CREATING",
              nextLeaseExpiresAt: nowEpoch + CREATING_LEASE_SECONDS,
              nextOrderGeneration: order.orderGeneration,
              nextReceipt: order.receipt,
              incrementRecoveryAttempts: true,
              expectedRecoveryAttempts: order.recoveryAttempts,
              nowIso,
            });

            let existingRemote: RazorpayOrderDto[];
            try {
              existingRemote = await this.deps.razorpay.findOrdersByReceipt(order.receipt);
            } catch (err) {
              if (err instanceof RazorpayUpstreamError) {
                throw new AppError(
                  502,
                  "INTERNAL_ERROR",
                  "Payment gateway unavailable while recovering order"
                );
              }
              throw err;
            }
            if (existingRemote.length > 0) {
              const recoveredDto = existingRemote[0]!;
              assertValidRazorpayOrderDto(recoveredDto, order.amountPaise, order.receipt);
              const recOutbox: NotificationOutboxEventInput = {
                outboxId: `obx_pay_ord_${appointmentId}_g${order.orderGeneration}`,
                eventType: "PAYMENT_ORDER_CREATED",
                sourceEventKey: `PAYMENT_ORDER_CREATED:${appointmentId}:g${order.orderGeneration}`,
                appointmentId,
                patientId: appointment.patientId,
                doctorId: appointment.doctorId,
                appointmentStatus: appointment.status,
                paymentStatus: "ORDER_CREATED",
                occurredAt: nowIso,
                nowEpoch,
              };
              const activated = await this.deps.payments.activateOrderTransaction({
                appointment,
                order,
                razorpayOrderId: recoveredDto.id,
                orderExpiresAt: nowEpoch + ORDER_TTL_SECONDS,
                nowIso,
                auditInput: {
                  actorId: caller.userId,
                  actorRole: caller.role,
                  action: "PAYMENT_ORDER_RECOVERED",
                  entityType: "PAYMENT_ORDER",
                  entityId: appointmentId,
                  after: {
                    razorpayOrderId: recoveredDto.id,
                    orderGeneration: order.orderGeneration,
                    amountPaise: order.amountPaise,
                  },
                  ipAddress: meta.ipAddress,
                  requestId: meta.requestId,
                  now: new Date(nowIso),
                },
                outboxEvent: recOutbox,
              });

              await this.emitChanged(
                {
                  action: "PAYMENT_ORDER_CREATED",
                  appointmentId,
                  patientId: appointment.patientId,
                  doctorId: appointment.doctorId,
                  appointmentStatus: appointment.status,
                  paymentStatus: "ORDER_CREATED",
                },
                recOutbox.outboxId
              );

              return {
                paymentOrder: toOrderView(activated),
                checkout: {
                  keyId: this.deps.razorpay.keyId,
                  orderId: recoveredDto.id,
                  amountPaise: activated.amountPaise,
                  currency: activated.currency,
                  receipt: activated.receipt,
                  appointmentId,
                },
                reusedOrder: true,
              };
            }
          } else {
            // Prior order expired or exhausted -> permitted to rotate generation
            const nextGen = order.orderGeneration + 1;
            const nextReceipt = buildDeterministicReceipt(appointmentId, nextGen);
            order = await this.deps.payments.renewOrderCreatingLease({
              appointmentId,
              expectedVersion: order.version,
              expectedOrderStatus: order.orderStatus,
              nextLeaseExpiresAt: nowEpoch + CREATING_LEASE_SECONDS,
              nextOrderGeneration: nextGen,
              nextReceipt,
              incrementRecoveryAttempts: false,
              expectedRecoveryAttempts: order.recoveryAttempts,
              nowIso,
            });
          }
        } else {
          const initialReceipt = buildDeterministicReceipt(appointmentId, 0);
          order = await this.deps.payments.acquireInitialOrderLock({
            appointment,
            amountPaise: expectedAmountPaise,
            receipt: initialReceipt,
            leaseExpiresAt: nowEpoch + CREATING_LEASE_SECONDS,
            nowIso,
          });
        }

        // Before calling external POST /orders on recovery retries, check existing receipt once more if needed
        let rzpOrder: RazorpayOrderDto;
        try {
          rzpOrder = await this.deps.razorpay.createOrder({
            amountPaise: order.amountPaise,
            currency: "INR",
            receipt: order.receipt,
            notes: {
              appointmentId: appointment.appointmentId,
              patientId: appointment.patientId,
            },
          });
        } catch (err) {
          if (
            err instanceof RazorpayUpstreamError &&
            !err.retryable &&
            !err.timedOut &&
            err.httpStatus >= 400 &&
            err.httpStatus < 500
          ) {
            await this.deps.payments.releaseOrderCreatingOnHardFailure({
              appointmentId,
              expectedVersion: order.version,
              fallbackOrderStatus: "EXPIRED",
              nowIso,
            });
            throw new AppError(400, "BAD_REQUEST", err.message);
          }
          // Timeout or 5xx keeps CREATING lease durable so retry / recovery worker reconciles via GET /orders?receipt=
          throw new AppError(
            502,
            "INTERNAL_ERROR",
            "Payment gateway temporarily unavailable during order creation; please retry"
          );
        }

        assertValidRazorpayOrderDto(rzpOrder, order.amountPaise, order.receipt);

        const freshOutbox: NotificationOutboxEventInput = {
          outboxId: `obx_pay_ord_${appointmentId}_g${order.orderGeneration}`,
          eventType: "PAYMENT_ORDER_CREATED",
          sourceEventKey: `PAYMENT_ORDER_CREATED:${appointmentId}:g${order.orderGeneration}`,
          appointmentId,
          patientId: appointment.patientId,
          doctorId: appointment.doctorId,
          appointmentStatus: appointment.status,
          paymentStatus: "ORDER_CREATED",
          occurredAt: nowIso,
          nowEpoch,
        };

        const activated = await this.deps.payments.activateOrderTransaction({
          appointment,
          order,
          razorpayOrderId: rzpOrder.id,
          orderExpiresAt: nowEpoch + ORDER_TTL_SECONDS,
          nowIso,
          auditInput: {
            actorId: caller.userId,
            actorRole: caller.role,
            action: "PAYMENT_ORDER_CREATED",
            entityType: "PAYMENT_ORDER",
            entityId: appointmentId,
            after: {
              razorpayOrderId: rzpOrder.id,
              orderGeneration: order.orderGeneration,
              amountPaise: activatedAmountOrExpected(order),
              currency: "INR",
            },
            ipAddress: meta.ipAddress,
            requestId: meta.requestId,
            now: new Date(nowIso),
          },
          outboxEvent: freshOutbox,
        });

        await this.emitChanged(
          {
            action: "PAYMENT_ORDER_CREATED",
            appointmentId,
            patientId: appointment.patientId,
            doctorId: appointment.doctorId,
            appointmentStatus: appointment.status,
            paymentStatus: "ORDER_CREATED",
          },
          freshOutbox.outboxId
        );

        return {
          paymentOrder: toOrderView(activated),
          checkout: {
            keyId: this.deps.razorpay.keyId,
            orderId: rzpOrder.id,
            amountPaise: activated.amountPaise,
            currency: activated.currency,
            receipt: activated.receipt,
            appointmentId,
          },
          reusedOrder: false,
        };
      },
    });

    return { ...outcome.result, replayed: outcome.replayed };
  }

  async verifyPayment(
    caller: AuthenticatedUser,
    appointmentId: string,
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<{
    paymentOrder: SanitizedPaymentOrderView;
    appointmentPaymentStatus: PaymentStatus;
    alreadyPaid: boolean;
  }> {
    requireRole(caller, ["PATIENT"]);
    const input = verifyPaymentBodySchema.parse(rawBody);

    if (this.deps.rateLimiter) {
      await this.deps.rateLimiter.enforce({
        policy: { scope: "payment_verify", maxRequests: 30, windowSeconds: 60 },
        identifier: caller.userId,
        nowSeconds: this.nowEpoch(),
      });
    }

    const nowEpoch = this.nowEpoch();
    const nowIso = this.nowIso(nowEpoch);

    const appointment = await this.deps.appointments.getById(appointmentId);
    if (!appointment) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }
    if (appointment.patientId !== caller.userId) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Cannot verify payment for another patient's appointment"
      );
    }

    const order = await this.deps.payments.getPaymentOrder(appointmentId);
    if (!order || !order.razorpayOrderId) {
      throw new AppError(404, "NOT_FOUND", "Payment order not found for appointment");
    }
    if (order.razorpayOrderId !== input.razorpay_order_id) {
      throw new AppError(
        409,
        "CONFLICT",
        "Provided Razorpay order ID does not match appointment payment order"
      );
    }

    if (order.capturedRazorpayPaymentId === input.razorpay_payment_id) {
      return {
        paymentOrder: toOrderView(order),
        appointmentPaymentStatus: order.appointmentPaymentStatus,
        alreadyPaid: true,
      };
    }

    if (
      order.capturedAmountPaise > 0 ||
      Boolean(order.capturedRazorpayPaymentId)
    ) {
      throw new AppError(
        409,
        "CONFLICT",
        "Appointment already has a captured payment"
      );
    }

    if (appointment.status === "REJECTED" || appointment.status === "CANCELLED") {
      throw new AppError(
        409,
        "CONFLICT",
        `Cannot verify payment when appointment is ${appointment.status}`
      );
    }

    const existingCaptureLock = await this.deps.payments.getCapturedPaymentLock(
      input.razorpay_payment_id
    );
    if (existingCaptureLock && existingCaptureLock.appointmentId !== appointmentId) {
      throw new AppError(
        409,
        "CONFLICT",
        "Razorpay payment ID is already bound to another appointment"
      );
    }

    const secrets = await this.getSecrets();
    const sigValid = verifyCheckoutSignature({
      orderId: order.razorpayOrderId,
      paymentId: input.razorpay_payment_id,
      signature: input.razorpay_signature,
      keySecret: secrets.razorpayKeySecret,
    });

    if (!sigValid) {
      await this.deps.audits.record({
        actorId: caller.userId,
        actorRole: caller.role,
        action: "PAYMENT_SIGNATURE_INVALID",
        entityType: "PAYMENT_ORDER",
        entityId: appointmentId,
        after: {
          razorpayOrderId: order.razorpayOrderId,
          razorpayPaymentId: input.razorpay_payment_id,
          razorpay_signature: input.razorpay_signature,
        },
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        now: new Date(nowIso),
      });
      throw new AppError(400, "BAD_REQUEST", "Invalid Razorpay payment signature");
    }

    let rzpPayment;
    try {
      rzpPayment = await this.deps.razorpay.fetchPayment(input.razorpay_payment_id);
    } catch (err) {
      if (err instanceof RazorpayUpstreamError && !err.retryable) {
        throw new AppError(409, "CONFLICT", err.message);
      }
      throw new AppError(
        502,
        "INTERNAL_ERROR",
        "Unable to verify payment status with payment gateway"
      );
    }

    if (
      rzpPayment.order_id !== order.razorpayOrderId ||
      rzpPayment.amount !== order.amountPaise ||
      rzpPayment.currency !== order.currency
    ) {
      await this.deps.audits.record({
        actorId: caller.userId,
        actorRole: caller.role,
        action: "PAYMENT_VERIFICATION_MISMATCH",
        entityType: "PAYMENT_ORDER",
        entityId: appointmentId,
        after: {
          expectedOrderId: order.razorpayOrderId,
          actualOrderId: rzpPayment.order_id,
          expectedAmountPaise: order.amountPaise,
          actualAmountPaise: rzpPayment.amount,
          currency: rzpPayment.currency,
        },
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        now: new Date(nowIso),
      });
      throw new AppError(
        409,
        "CONFLICT",
        "Fetched Razorpay payment details do not match appointment order"
      );
    }

    if (rzpPayment.status === "authorized") {
      try {
        rzpPayment = await this.deps.razorpay.capturePayment({
          paymentId: rzpPayment.id,
          amountPaise: order.amountPaise,
          currency: "INR",
        });
      } catch (err) {
        if (err instanceof RazorpayUpstreamError && err.httpStatus === 400) {
          rzpPayment = await this.deps.razorpay.fetchPayment(input.razorpay_payment_id);
        } else if (!(err instanceof RazorpayUpstreamError)) {
          throw err;
        }
      }

      if (rzpPayment.status === "authorized") {
        if (order.appointmentPaymentStatus !== "AUTHORIZED") {
          const attemptId = `att-${randomUUID()}`;
          await this.deps.payments.markAuthorizedTransaction({
            appointment,
            order,
            attempt: {
              PK: `APPT#${appointmentId}`,
              SK: `PAYMENT#${nowIso}#${attemptId}`,
              GSI1PK: "PAYMENTS#ALL",
              GSI1SK: `CREATED#${nowIso}#${attemptId}`,
              entityKind: "PAYMENT_ATTEMPT",
              attemptId,
              appointmentId,
              patientId: appointment.patientId,
              doctorId: appointment.doctorId,
              razorpayOrderId: order.razorpayOrderId,
              razorpayPaymentId: rzpPayment.id,
              amountPaise: order.amountPaise,
              currency: "INR",
              status: "AUTHORIZED",
              source: "CHECKOUT_VERIFY",
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            nowIso,
            auditInput: {
              actorId: caller.userId,
              actorRole: caller.role,
              action: "PAYMENT_AUTHORIZED",
              entityType: "PAYMENT_ORDER",
              entityId: appointmentId,
              after: {
                razorpayOrderId: order.razorpayOrderId,
                razorpayPaymentId: rzpPayment.id,
                amountPaise: order.amountPaise,
              },
              ipAddress: meta.ipAddress,
              requestId: meta.requestId,
              now: new Date(nowIso),
            },
          });
          await this.emitChanged({
            action: "PAYMENT_AUTHORIZED",
            appointmentId,
            patientId: appointment.patientId,
            doctorId: appointment.doctorId,
            appointmentStatus: appointment.status,
            paymentStatus: "AUTHORIZED",
          });
        }
        throw new AppError(
          409,
          "CONFLICT",
          "Payment is authorized but not yet captured"
        );
      }
    }

    if (rzpPayment.status === "failed") {
      if (order.appointmentPaymentStatus === "ORDER_CREATED") {
        const attemptId = `att-${randomUUID()}`;
        const failOutbox: NotificationOutboxEventInput = {
          outboxId: `obx_pay_fail_${attemptId}`,
          eventType: "PAYMENT_FAILED",
          sourceEventKey: `PAYMENT_FAILED:${attemptId}`,
          appointmentId,
          patientId: appointment.patientId,
          doctorId: appointment.doctorId,
          appointmentStatus: appointment.status,
          paymentStatus: "FAILED",
          occurredAt: nowIso,
          nowEpoch,
        };
        await this.deps.payments.recordFailureTransaction({
          appointment,
          order,
          attempt: {
            PK: `APPT#${appointmentId}`,
            SK: `PAYMENT#${nowIso}#${attemptId}`,
            GSI1PK: "PAYMENTS#ALL",
            GSI1SK: `CREATED#${nowIso}#${attemptId}`,
            entityKind: "PAYMENT_ATTEMPT",
            attemptId,
            appointmentId,
            patientId: appointment.patientId,
            doctorId: appointment.doctorId,
            razorpayOrderId: order.razorpayOrderId,
            razorpayPaymentId: rzpPayment.id,
            amountPaise: order.amountPaise,
            currency: "INR",
            status: "FAILED",
            source: "CHECKOUT_VERIFY",
            ...(rzpPayment.error_code ? { failureCode: rzpPayment.error_code } : {}),
            ...(rzpPayment.error_description
              ? { failureDescription: rzpPayment.error_description }
              : {}),
            createdAt: nowIso,
            updatedAt: nowIso,
            failedAt: nowIso,
          },
          nowIso,
          auditInput: {
            actorId: caller.userId,
            actorRole: caller.role,
            action: "PAYMENT_FAILED",
            entityType: "PAYMENT_ORDER",
            entityId: appointmentId,
            after: {
              razorpayOrderId: order.razorpayOrderId,
              razorpayPaymentId: rzpPayment.id,
              reason: rzpPayment.error_description ?? "Payment failed at gateway",
            },
            ipAddress: meta.ipAddress,
            requestId: meta.requestId,
            now: new Date(nowIso),
          },
          outboxEvent: failOutbox,
        });
        await this.emitOutboxSafely(failOutbox.outboxId);
      }
      throw new AppError(409, "CONFLICT", "Payment failed at Razorpay gateway");
    }

    if (rzpPayment.status !== "captured") {
      throw new AppError(
        409,
        "CONFLICT",
        `Payment is in state '${rzpPayment.status}' and cannot be marked paid`
      );
    }

    const attemptId = `att-${randomUUID()}`;
    const capOutbox: NotificationOutboxEventInput = {
      outboxId: `obx_pay_cap_${rzpPayment.id}`,
      eventType: "PAYMENT_CAPTURED",
      sourceEventKey: `PAYMENT_CAPTURED:${rzpPayment.id}`,
      appointmentId,
      patientId: appointment.patientId,
      doctorId: appointment.doctorId,
      appointmentStatus: appointment.status,
      paymentStatus: "PAID",
      occurredAt: nowIso,
      nowEpoch,
    };
    const attempt: PaymentAttemptRecord = {
      PK: `APPT#${appointmentId}`,
      SK: `PAYMENT#${nowIso}#${attemptId}`,
      GSI1PK: "PAYMENTS#ALL",
      GSI1SK: `CREATED#${nowIso}#${attemptId}`,
      entityKind: "PAYMENT_ATTEMPT",
      attemptId,
      appointmentId,
      patientId: appointment.patientId,
      doctorId: appointment.doctorId,
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: rzpPayment.id,
      amountPaise: order.amountPaise,
      currency: "INR",
      status: "CAPTURED",
      source: "CHECKOUT_VERIFY",
      createdAt: nowIso,
      updatedAt: nowIso,
      capturedAt: nowIso,
    };

    try {
      const updatedOrder = await this.deps.payments.commitCaptureTransaction({
        appointment,
        order,
        attempt,
        captureLock: {
          PK: `RAZORPAY_PAY#${rzpPayment.id}`,
          SK: "META",
          entityKind: "PAYMENT_CAPTURE_LOCK",
          razorpayPaymentId: rzpPayment.id,
          razorpayOrderId: order.razorpayOrderId,
          appointmentId,
          attemptId,
          amountPaise: order.amountPaise,
          createdAt: nowIso,
        },
        lateCaptureOnInactiveAppointment: false,
        nowIso,
        auditInput: {
          actorId: caller.userId,
          actorRole: caller.role,
          action: "PAYMENT_CAPTURED",
          entityType: "PAYMENT_ORDER",
          entityId: appointmentId,
          after: {
            attemptId,
            razorpayOrderId: order.razorpayOrderId,
            razorpayPaymentId: rzpPayment.id,
            amountPaise: order.amountPaise,
            verificationMethod: "CHECKOUT_VERIFY",
          },
          ipAddress: meta.ipAddress,
          requestId: meta.requestId,
          now: new Date(nowIso),
        },
        outboxEvent: capOutbox,
      });

      await this.emitChanged(
        {
          action: "PAYMENT_CAPTURED",
          appointmentId,
          patientId: appointment.patientId,
          doctorId: appointment.doctorId,
          appointmentStatus: appointment.status,
          paymentStatus: "PAID",
        },
        capOutbox.outboxId
      );

      return {
        paymentOrder: toOrderView(updatedOrder),
        appointmentPaymentStatus: updatedOrder.appointmentPaymentStatus,
        alreadyPaid: false,
      };
    } catch (err) {
      if (isConflictOrCancelled(err)) {
        const latest = await this.deps.payments.getPaymentOrder(appointmentId);
        if (latest?.capturedRazorpayPaymentId === input.razorpay_payment_id) {
          return {
            paymentOrder: toOrderView(latest),
            appointmentPaymentStatus: latest.appointmentPaymentStatus,
            alreadyPaid: true,
          };
        }
        throw new AppError(
          409,
          "CONFLICT",
          "Payment state changed concurrently; retry or refresh status"
        );
      }
      throw err;
    }
  }

  async recordClientFailure(
    caller: AuthenticatedUser,
    appointmentId: string,
    rawBody: unknown,
    meta: { idempotencyKey?: string; ipAddress: string; requestId: string }
  ): Promise<{
    attempt: SanitizedPaymentAttemptView;
    appointmentPaymentStatus: PaymentStatus;
    replayed: boolean;
  }> {
    requireRole(caller, ["PATIENT"]);
    const input = failPaymentBodySchema.parse(rawBody);

    if (this.deps.rateLimiter) {
      await this.deps.rateLimiter.enforce({
        policy: { scope: "payment_fail", maxRequests: 30, windowSeconds: 60 },
        identifier: caller.userId,
        nowSeconds: this.nowEpoch(),
      });
    }

    const outcome = await this.deps.idempotency.execute<{
      attempt: SanitizedPaymentAttemptView;
      appointmentPaymentStatus: PaymentStatus;
    }>({
      userId: caller.userId,
      operationId: meta.idempotencyKey,
      method: "POST",
      path: `/appointments/${appointmentId}/payments/fail`,
      body: input,
      statusCode: 200,
      run: async () => {
        const nowEpoch = this.nowEpoch();
        const nowIso = this.nowIso(nowEpoch);

        const appointment = await this.deps.appointments.getById(appointmentId);
        if (!appointment) {
          throw new AppError(404, "NOT_FOUND", "Appointment not found");
        }
        if (appointment.patientId !== caller.userId) {
          throw new AppError(
            403,
            "FORBIDDEN",
            "Cannot modify another patient's payment"
          );
        }

        const order = await this.deps.payments.getPaymentOrder(appointmentId);
        if (!order || order.razorpayOrderId !== input.razorpay_order_id) {
          throw new AppError(404, "NOT_FOUND", "Matching payment order not found");
        }

        if (
          order.capturedAmountPaise > 0 ||
          isProtectedNonFailedState(order.appointmentPaymentStatus)
        ) {
          throw new AppError(
            409,
            "CONFLICT",
            `Cannot record failure when payment is ${order.appointmentPaymentStatus}`
          );
        }

        if (
          order.appointmentPaymentStatus !== "ORDER_CREATED" &&
          order.appointmentPaymentStatus !== "FAILED"
        ) {
          throw new AppError(
            409,
            "CONFLICT",
            `Cannot record failure when payment order status is ${order.appointmentPaymentStatus}`
          );
        }

        const attemptId = `att-${randomUUID()}`;
        const clientFailOutbox: NotificationOutboxEventInput = {
          outboxId: `obx_pay_fail_${attemptId}`,
          eventType: "PAYMENT_FAILED",
          sourceEventKey: `PAYMENT_FAILED:${attemptId}`,
          appointmentId,
          patientId: appointment.patientId,
          doctorId: appointment.doctorId,
          appointmentStatus: appointment.status,
          paymentStatus: "FAILED",
          occurredAt: nowIso,
          nowEpoch,
        };
        const attempt: PaymentAttemptRecord = {
          PK: `APPT#${appointmentId}`,
          SK: `PAYMENT#${nowIso}#${attemptId}`,
          GSI1PK: "PAYMENTS#ALL",
          GSI1SK: `CREATED#${nowIso}#${attemptId}`,
          entityKind: "PAYMENT_ATTEMPT",
          attemptId,
          appointmentId,
          patientId: appointment.patientId,
          doctorId: appointment.doctorId,
          razorpayOrderId: input.razorpay_order_id,
          ...(input.razorpay_payment_id
            ? { razorpayPaymentId: input.razorpay_payment_id }
            : {}),
          amountPaise: order.amountPaise,
          currency: "INR",
          status: "FAILED",
          source: "CLIENT_FAIL",
          ...(input.errorCode ? { failureCode: input.errorCode } : {}),
          ...(input.errorDescription
            ? { failureDescription: input.errorDescription }
            : {}),
          ...(input.errorSource ? { failureSource: input.errorSource } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
          failedAt: nowIso,
        };

        await this.deps.payments.recordFailureTransaction({
          appointment,
          order,
          attempt,
          nowIso,
          auditInput: {
            actorId: caller.userId,
            actorRole: caller.role,
            action: "PAYMENT_FAILED",
            entityType: "PAYMENT_ORDER",
            entityId: appointmentId,
            after: {
              attemptId,
              razorpayOrderId: input.razorpay_order_id,
              source: "CLIENT_FAIL",
              ...(input.errorCode ? { errorCode: input.errorCode } : {}),
            },
            ipAddress: meta.ipAddress,
            requestId: meta.requestId,
            now: new Date(nowIso),
          },
          outboxEvent: clientFailOutbox,
        });

        await this.emitChanged(
          {
            action: "PAYMENT_FAILED",
            appointmentId,
            patientId: appointment.patientId,
            doctorId: appointment.doctorId,
            appointmentStatus: appointment.status,
            paymentStatus: "FAILED",
          },
          clientFailOutbox.outboxId
        );

        return {
          attempt: toAttemptView(attempt),
          appointmentPaymentStatus: "FAILED",
        };
      },
    });

    return { ...outcome.result, replayed: outcome.replayed };
  }

  async initiateRefund(
    caller: AuthenticatedUser,
    appointmentId: string,
    rawBody: unknown,
    meta: { idempotencyKey?: string; ipAddress: string; requestId: string }
  ): Promise<{
    refund: SanitizedRefundView;
    paymentOrder: SanitizedPaymentOrderView;
    appointmentPaymentStatus: PaymentStatus;
    replayed: boolean;
  }> {
    requireRole(caller, ["ADMIN"]);
    const input = refundBodySchema.parse(rawBody);

    if (this.deps.rateLimiter) {
      await this.deps.rateLimiter.enforce({
        policy: { scope: "payment_refund", maxRequests: 30, windowSeconds: 60 },
        identifier: caller.userId,
        nowSeconds: this.nowEpoch(),
      });
    }

    const outcome = await this.deps.idempotency.execute<{
      refund: SanitizedRefundView;
      paymentOrder: SanitizedPaymentOrderView;
      appointmentPaymentStatus: PaymentStatus;
    }>({
      userId: caller.userId,
      operationId: meta.idempotencyKey,
      method: "POST",
      path: `/appointments/${appointmentId}/payments/refund`,
      body: input,
      statusCode: 200,
      run: async () => {
        const nowEpoch = this.nowEpoch();
        const nowIso = this.nowIso(nowEpoch);

        const appointment = await this.deps.appointments.getById(appointmentId);
        if (!appointment) {
          throw new AppError(404, "NOT_FOUND", "Appointment not found");
        }
        const order = await this.deps.payments.getPaymentOrder(appointmentId);
        if (!order) {
          throw new AppError(404, "NOT_FOUND", "Payment order not found for appointment");
        }
        if (
          order.capturedAmountPaise <= 0 ||
          !order.capturedRazorpayPaymentId ||
          (order.appointmentPaymentStatus !== "PAID" &&
            order.appointmentPaymentStatus !== "PARTIALLY_REFUNDED")
        ) {
          throw new AppError(
            409,
            "CONFLICT",
            `Cannot initiate refund when payment status is ${order.appointmentPaymentStatus}`
          );
        }

        const remainingRefundable =
          order.capturedAmountPaise -
          order.refundedAmountPaise -
          order.pendingRefundAmountPaise;
        if (remainingRefundable <= 0) {
          throw new AppError(409, "CONFLICT", "No remaining refundable balance");
        }

        const requestedAmount = input.amountPaise ?? remainingRefundable;
        if (requestedAmount <= 0 || requestedAmount > remainingRefundable) {
          throw new AppError(
            409,
            "CONFLICT",
            "Requested refund amount exceeds remaining captured balance"
          );
        }

        const refundId = `rfnd_${randomUUID()}`;
        const receipt = buildRefundReceipt(refundId);
        const requestPayload = {
          amount: requestedAmount,
          receipt,
          notes: {
            appointmentId,
            refundId,
            reason: input.reason,
          },
        };
        const leaseExpiresAt = nowEpoch + REFUND_LEASE_SECONDS;

        const rfInitOutbox: NotificationOutboxEventInput = {
          outboxId: `obx_rf_init_${refundId}`,
          eventType: "PAYMENT_REFUND_INITIATED",
          sourceEventKey: `PAYMENT_REFUND_INITIATED:${refundId}`,
          appointmentId,
          patientId: appointment.patientId,
          doctorId: appointment.doctorId,
          appointmentStatus: appointment.status,
          paymentStatus: "REFUND_PENDING",
          occurredAt: nowIso,
          nowEpoch,
        };

        const reserved = await this.deps.payments.reserveRefundTransaction({
          appointment,
          order,
          refund: {
            PK: `APPT#${appointmentId}`,
            SK: `REFUND#${refundId}`,
            GSI1PK: "PAYMENTS#ALL",
            GSI1SK: `REFUND#${nowIso}#${refundId}`,
            entityKind: "PAYMENT_REFUND",
            refundId,
            appointmentId,
            patientId: appointment.patientId,
            doctorId: appointment.doctorId,
            razorpayPaymentId: order.capturedRazorpayPaymentId,
            razorpayOrderId: order.razorpayOrderId!,
            amountPaise: requestedAmount,
            currency: "INR",
            reason: input.reason,
            requestedByAdminId: caller.userId,
            refundIdempotencyKey: refundId,
            receipt,
            requestPayload,
            status: "INITIATED",
            leaseExpiresAt,
            recoveryAttempts: 0,
            version: 1,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          recoveryTask: {
            PK: "PAYMENT_RECOVERY#REFUND",
            SK: `TASK#${padEpochSeconds(leaseExpiresAt)}#${appointmentId}#${refundId}`,
            entityKind: "PAYMENT_REFUND_RECOVERY_TASK",
            appointmentId,
            refundId,
            razorpayPaymentId: order.capturedRazorpayPaymentId,
            leaseExpiresAt,
            createdAt: nowIso,
          },
          nowIso,
          auditInput: {
            actorId: caller.userId,
            actorRole: caller.role,
            action: "PAYMENT_REFUND_INITIATED",
            entityType: "PAYMENT_REFUND",
            entityId: refundId,
            after: {
              appointmentId,
              refundId,
              amountPaise: requestedAmount,
              razorpayPaymentId: order.capturedRazorpayPaymentId,
              reason: input.reason,
            },
            ipAddress: meta.ipAddress,
            requestId: meta.requestId,
            now: new Date(nowIso),
          },
          outboxEvent: rfInitOutbox,
        });

        await this.emitChanged(
          {
            action: "PAYMENT_REFUND_INITIATED",
            appointmentId,
            patientId: appointment.patientId,
            doctorId: appointment.doctorId,
            appointmentStatus: appointment.status,
            paymentStatus: "REFUND_PENDING",
          },
          rfInitOutbox.outboxId
        );

        // Phase 2: Invoke Razorpay with X-Refund-Idempotency matching durable local refund
        try {
          const rzpRefund = await this.deps.razorpay.refundPayment({
            paymentId: order.capturedRazorpayPaymentId,
            amountPaise: requestedAmount,
            idempotencyKey: refundId,
            receipt,
            notes: requestPayload.notes,
          });

          if (
            rzpRefund.payment_id !== order.capturedRazorpayPaymentId ||
            rzpRefund.amount !== requestedAmount ||
            rzpRefund.currency !== "INR"
          ) {
            throw new AppError(
              409,
              "CONFLICT",
              "Razorpay refund response mismatch; retained pending for reconciliation"
            );
          }

          if (rzpRefund.status === "processed") {
            const rfNextPending = Math.max(
              0,
              reserved.order.pendingRefundAmountPaise - reserved.refund.amountPaise
            );
            const rfNextRefunded =
              reserved.order.refundedAmountPaise + reserved.refund.amountPaise;
            const rfDonePaymentStatus: PaymentStatus =
              rfNextPending > 0
                ? "REFUND_PENDING"
                : rfNextRefunded >= reserved.order.capturedAmountPaise
                ? "REFUNDED"
                : "PARTIALLY_REFUNDED";
            const rfDoneOutbox: NotificationOutboxEventInput = {
              outboxId: `obx_rf_done_${refundId}`,
              eventType: "PAYMENT_REFUND_COMPLETED",
              sourceEventKey: `PAYMENT_REFUND_COMPLETED:${refundId}`,
              appointmentId,
              patientId: appointment.patientId,
              doctorId: appointment.doctorId,
              appointmentStatus: appointment.status,
              paymentStatus: rfDonePaymentStatus,
              occurredAt: nowIso,
              nowEpoch,
            };

            const finalized = await this.deps.payments.finalizeRefundSuccessTransaction({
              appointment: (await this.deps.appointments.getById(appointmentId))!,
              order: reserved.order,
              refund: reserved.refund,
              razorpayRefundId: rzpRefund.id,
              taskLeaseExpiresAt: leaseExpiresAt,
              nowIso,
              auditInput: {
                actorId: caller.userId,
                actorRole: caller.role,
                action: "PAYMENT_REFUND_COMPLETED",
                entityType: "PAYMENT_REFUND",
                entityId: refundId,
                after: {
                  appointmentId,
                  refundId,
                  razorpayRefundId: rzpRefund.id,
                  amountPaise: requestedAmount,
                },
                ipAddress: meta.ipAddress,
                requestId: meta.requestId,
                now: new Date(nowIso),
              },
              outboxEvent: rfDoneOutbox,
            });

            await this.emitChanged(
              {
                action: "PAYMENT_REFUND_COMPLETED",
                appointmentId,
                patientId: appointment.patientId,
                doctorId: appointment.doctorId,
                appointmentStatus: appointment.status,
                paymentStatus: finalized.order.appointmentPaymentStatus,
              },
              rfDoneOutbox.outboxId
            );

            return {
              refund: toRefundView(finalized.refund),
              paymentOrder: toOrderView(finalized.order),
              appointmentPaymentStatus: finalized.order.appointmentPaymentStatus,
            };
          }

          if (rzpRefund.status === "pending") {
            const pendingRefund = await this.deps.payments.markRefundPendingExternal({
              refund: reserved.refund,
              razorpayRefundId: rzpRefund.id,
              previousTaskLeaseExpiresAt: leaseExpiresAt,
              nextLeaseExpiresAt: nowEpoch + REFUND_LEASE_SECONDS,
              nextRecoveryAttempts: reserved.refund.recoveryAttempts,
              nowIso,
            });

            return {
              refund: toRefundView(pendingRefund),
              paymentOrder: toOrderView(reserved.order),
              appointmentPaymentStatus: reserved.order.appointmentPaymentStatus,
            };
          }

          // status === "failed"
          const rfFailPending = Math.max(
            0,
            reserved.order.pendingRefundAmountPaise - reserved.refund.amountPaise
          );
          const rfFailStatus: PaymentStatus =
            rfFailPending > 0
              ? "REFUND_PENDING"
              : reserved.order.refundedAmountPaise > 0
              ? "PARTIALLY_REFUNDED"
              : "PAID";
          const rfFailOutbox: NotificationOutboxEventInput = {
            outboxId: `obx_rf_fail_${refundId}`,
            eventType: "PAYMENT_REFUND_FAILED",
            sourceEventKey: `PAYMENT_REFUND_FAILED:${refundId}`,
            appointmentId,
            patientId: appointment.patientId,
            doctorId: appointment.doctorId,
            appointmentStatus: appointment.status,
            paymentStatus: rfFailStatus,
            occurredAt: nowIso,
            nowEpoch,
          };

          const released = await this.deps.payments.releaseFailedRefundTransaction({
            appointment: (await this.deps.appointments.getById(appointmentId))!,
            order: reserved.order,
            refund: reserved.refund,
            taskLeaseExpiresAt: leaseExpiresAt,
            failureReason: `Razorpay refund status: ${rzpRefund.status}`,
            razorpayRefundId: rzpRefund.id,
            nowIso,
            auditInput: {
              actorId: caller.userId,
              actorRole: caller.role,
              action: "PAYMENT_REFUND_FAILED",
              entityType: "PAYMENT_REFUND",
              entityId: refundId,
              after: { appointmentId, refundId, razorpayRefundId: rzpRefund.id },
              ipAddress: meta.ipAddress,
              requestId: meta.requestId,
              now: new Date(nowIso),
            },
            outboxEvent: rfFailOutbox,
          });

          await this.emitChanged(
            {
              action: "PAYMENT_REFUND_FAILED",
              appointmentId,
              patientId: appointment.patientId,
              doctorId: appointment.doctorId,
              appointmentStatus: appointment.status,
              paymentStatus: released.order.appointmentPaymentStatus,
            },
            rfFailOutbox.outboxId
          );

          throw new AppError(409, "CONFLICT", "Razorpay rejected refund request");
        } catch (err) {
          if (err instanceof RazorpayUpstreamError) {
            if (!err.timedOut && !err.retryable && err.httpStatus >= 400 && err.httpStatus < 500) {
              const rf4xxPending = Math.max(
                0,
                reserved.order.pendingRefundAmountPaise - reserved.refund.amountPaise
              );
              const rf4xxStatus: PaymentStatus =
                rf4xxPending > 0
                  ? "REFUND_PENDING"
                  : reserved.order.refundedAmountPaise > 0
                  ? "PARTIALLY_REFUNDED"
                  : "PAID";
              const rf4xxOutbox: NotificationOutboxEventInput = {
                outboxId: `obx_rf_fail_${refundId}`,
                eventType: "PAYMENT_REFUND_FAILED",
                sourceEventKey: `PAYMENT_REFUND_FAILED:${refundId}`,
                appointmentId,
                patientId: appointment.patientId,
                doctorId: appointment.doctorId,
                appointmentStatus: appointment.status,
                paymentStatus: rf4xxStatus,
                occurredAt: nowIso,
                nowEpoch,
              };
              const released = await this.deps.payments.releaseFailedRefundTransaction({
                appointment: (await this.deps.appointments.getById(appointmentId))!,
                order: reserved.order,
                refund: reserved.refund,
                taskLeaseExpiresAt: leaseExpiresAt,
                failureReason: err.message,
                nowIso,
                auditInput: {
                  actorId: caller.userId,
                  actorRole: caller.role,
                  action: "PAYMENT_REFUND_FAILED",
                  entityType: "PAYMENT_REFUND",
                  entityId: refundId,
                  after: { appointmentId, refundId, error: err.message },
                  ipAddress: meta.ipAddress,
                  requestId: meta.requestId,
                  now: new Date(nowIso),
                },
                outboxEvent: rf4xxOutbox,
              });
              await this.emitChanged(
                {
                  action: "PAYMENT_REFUND_FAILED",
                  appointmentId,
                  patientId: appointment.patientId,
                  doctorId: appointment.doctorId,
                  appointmentStatus: appointment.status,
                  paymentStatus: released.order.appointmentPaymentStatus,
                },
                rf4xxOutbox.outboxId
              );
              throw new AppError(409, "CONFLICT", err.message);
            }

            // Timeout, 5xx, or 409 in-progress: keep reservation intact & return pending reconciliation state
            return {
              refund: toRefundView(reserved.refund),
              paymentOrder: toOrderView(reserved.order),
              appointmentPaymentStatus: reserved.order.appointmentPaymentStatus,
            };
          }
          throw err;
        }
      },
    });

    return { ...outcome.result, replayed: outcome.replayed };
  }

  async reconcileRefund(
    caller: AuthenticatedUser,
    appointmentId: string,
    refundId: string,
    meta: { ipAddress: string; requestId: string }
  ): Promise<{
    refund: SanitizedRefundView;
    paymentOrder: SanitizedPaymentOrderView;
    appointmentPaymentStatus: PaymentStatus;
  }> {
    requireRole(caller, ["ADMIN"]);
    const outcome = await this.reconcileSingleRefund(appointmentId, refundId, {
      actorId: caller.userId,
      actorRole: caller.role,
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      bypassLease: true,
    });
    return {
      refund: toRefundView(outcome.refund),
      paymentOrder: toOrderView(outcome.order),
      appointmentPaymentStatus: outcome.order.appointmentPaymentStatus,
    };
  }

  private async reconcileSingleRefund(
    appointmentId: string,
    refundId: string,
    actor: {
      actorId: string;
      actorRole: AuthenticatedUser["role"] | "SYSTEM";
      ipAddress?: string;
      requestId: string;
      bypassLease?: boolean;
    }
  ): Promise<{
    outcome: "FINALIZED" | "FAILED" | "STILL_PENDING" | "EXHAUSTED";
    order: PaymentOrderRecord;
    refund: RefundRecord;
  }> {
    const nowEpoch = this.nowEpoch();
    const nowIso = this.nowIso(nowEpoch);

    const [appointment, order, refund] = await Promise.all([
      this.deps.appointments.getById(appointmentId),
      this.deps.payments.getPaymentOrder(appointmentId),
      this.deps.payments.getRefundById(appointmentId, refundId),
    ]);

    if (!appointment || !order || !refund) {
      throw new AppError(404, "NOT_FOUND", "Refund record not found");
    }
    if (refund.status === "PROCESSED") {
      return { outcome: "FINALIZED", order, refund };
    }
    if (refund.status === "FAILED") {
      return { outcome: "FAILED", order, refund };
    }
    if (!actor.bypassLease && refund.leaseExpiresAt > nowEpoch) {
      return { outcome: "STILL_PENDING", order, refund };
    }
    if (refund.exhausted) {
      return { outcome: "EXHAUSTED", order, refund };
    }

    // Check remote refunds for the payment first before ever re-issuing POST /refund
    const remoteRefunds = await this.deps.razorpay.fetchPaymentRefunds(
      refund.razorpayPaymentId
    );
    let matched = remoteRefunds.find(
      (r) =>
        (refund.razorpayRefundId && r.id === refund.razorpayRefundId) ||
        r.receipt === refund.receipt
    );

    if (!matched && refund.status === "INITIATED") {
      // Re-submit with IDENTICAL X-Refund-Idempotency and identical persisted payload
      try {
        matched = await this.deps.razorpay.refundPayment({
          paymentId: refund.razorpayPaymentId,
          amountPaise: refund.requestPayload.amount,
          idempotencyKey: refund.refundIdempotencyKey,
          receipt: refund.requestPayload.receipt,
          notes: refund.requestPayload.notes,
        });
      } catch (err) {
        if (
          err instanceof RazorpayUpstreamError &&
          !err.retryable &&
          !err.timedOut &&
          err.httpStatus >= 400 &&
          err.httpStatus < 500
        ) {
          const released = await this.deps.payments.releaseFailedRefundTransaction({
            appointment,
            order,
            refund,
            taskLeaseExpiresAt: refund.leaseExpiresAt,
            failureReason: err.message,
            nowIso,
            auditInput: {
              actorId: actor.actorId,
              actorRole: actor.actorRole,
              action: "PAYMENT_REFUND_FAILED",
              entityType: "PAYMENT_REFUND",
              entityId: refund.refundId,
              after: { appointmentId, refundId: refund.refundId, error: err.message },
              ipAddress: actor.ipAddress,
              requestId: actor.requestId,
              now: new Date(nowIso),
            },
          });
          await this.emitChanged({
            action: "PAYMENT_REFUND_FAILED",
            appointmentId,
            patientId: appointment.patientId,
            doctorId: appointment.doctorId,
            appointmentStatus: appointment.status,
            paymentStatus: released.order.appointmentPaymentStatus,
          });
          return { outcome: "FAILED", ...released };
        }
      }
    }

    if (matched?.status === "processed") {
      const recDonePending = Math.max(
        0,
        order.pendingRefundAmountPaise - refund.amountPaise
      );
      const recDoneRefunded = order.refundedAmountPaise + refund.amountPaise;
      const recDoneStatus: PaymentStatus =
        recDonePending > 0
          ? "REFUND_PENDING"
          : recDoneRefunded >= order.capturedAmountPaise
          ? "REFUNDED"
          : "PARTIALLY_REFUNDED";
      const recDoneOutbox: NotificationOutboxEventInput = {
        outboxId: `obx_rf_done_${refund.refundId}`,
        eventType: "PAYMENT_REFUND_COMPLETED",
        sourceEventKey: `PAYMENT_REFUND_COMPLETED:${refund.refundId}`,
        appointmentId,
        patientId: appointment.patientId,
        doctorId: appointment.doctorId,
        appointmentStatus: appointment.status,
        paymentStatus: recDoneStatus,
        occurredAt: nowIso,
        nowEpoch,
      };
      const finalized = await this.deps.payments.finalizeRefundSuccessTransaction({
        appointment,
        order,
        refund,
        razorpayRefundId: matched.id,
        taskLeaseExpiresAt: refund.leaseExpiresAt,
        nowIso,
        auditInput: {
          actorId: actor.actorId,
          actorRole: actor.actorRole,
          action: "PAYMENT_REFUND_COMPLETED",
          entityType: "PAYMENT_REFUND",
          entityId: refund.refundId,
          after: {
            appointmentId,
            refundId: refund.refundId,
            razorpayRefundId: matched.id,
            amountPaise: refund.amountPaise,
            reconciled: true,
          },
          ipAddress: actor.ipAddress,
          requestId: actor.requestId,
          now: new Date(nowIso),
        },
        outboxEvent: recDoneOutbox,
      });
      await this.emitChanged(
        {
          action: "PAYMENT_REFUND_COMPLETED",
          appointmentId,
          patientId: appointment.patientId,
          doctorId: appointment.doctorId,
          appointmentStatus: appointment.status,
          paymentStatus: finalized.order.appointmentPaymentStatus,
        },
        recDoneOutbox.outboxId
      );
      return { outcome: "FINALIZED", ...finalized };
    }

    if (matched?.status === "failed") {
      const recFailPending = Math.max(
        0,
        order.pendingRefundAmountPaise - refund.amountPaise
      );
      const recFailStatus: PaymentStatus =
        recFailPending > 0
          ? "REFUND_PENDING"
          : order.refundedAmountPaise > 0
          ? "PARTIALLY_REFUNDED"
          : "PAID";
      const recFailOutbox: NotificationOutboxEventInput = {
        outboxId: `obx_rf_fail_${refund.refundId}`,
        eventType: "PAYMENT_REFUND_FAILED",
        sourceEventKey: `PAYMENT_REFUND_FAILED:${refund.refundId}`,
        appointmentId,
        patientId: appointment.patientId,
        doctorId: appointment.doctorId,
        appointmentStatus: appointment.status,
        paymentStatus: recFailStatus,
        occurredAt: nowIso,
        nowEpoch,
      };
      const released = await this.deps.payments.releaseFailedRefundTransaction({
        appointment,
        order,
        refund,
        taskLeaseExpiresAt: refund.leaseExpiresAt,
        failureReason: "Razorpay refund failed",
        razorpayRefundId: matched.id,
        nowIso,
        auditInput: {
          actorId: actor.actorId,
          actorRole: actor.actorRole,
          action: "PAYMENT_REFUND_FAILED",
          entityType: "PAYMENT_REFUND",
          entityId: refund.refundId,
          after: {
            appointmentId,
            refundId: refund.refundId,
            razorpayRefundId: matched.id,
          },
          ipAddress: actor.ipAddress,
          requestId: actor.requestId,
          now: new Date(nowIso),
        },
        outboxEvent: recFailOutbox,
      });
      await this.emitChanged(
        {
          action: "PAYMENT_REFUND_FAILED",
          appointmentId,
          patientId: appointment.patientId,
          doctorId: appointment.doctorId,
          appointmentStatus: appointment.status,
          paymentStatus: released.order.appointmentPaymentStatus,
        },
        recFailOutbox.outboxId
      );
      return { outcome: "FAILED", ...released };
    }

    if (matched && matched.status === "pending" && refund.status === "INITIATED") {
      const nextAttempts = refund.recoveryAttempts + 1;
      const updatedRefund = await this.deps.payments.markRefundPendingExternal({
        refund,
        razorpayRefundId: matched.id,
        previousTaskLeaseExpiresAt: refund.leaseExpiresAt,
        nextLeaseExpiresAt: nowEpoch + REFUND_LEASE_SECONDS * Math.pow(2, nextAttempts),
        nextRecoveryAttempts: nextAttempts,
        nowIso,
      });
      return { outcome: "STILL_PENDING", order, refund: updatedRefund };
    }

    const nextAttempts = refund.recoveryAttempts + 1;
    const exhausted = nextAttempts >= MAX_REFUND_RECOVERY_ATTEMPTS;
    await this.deps.payments.renewRefundRecoveryLease({
      refund,
      previousTaskLeaseExpiresAt: refund.leaseExpiresAt,
      nextLeaseExpiresAt: nowEpoch + REFUND_LEASE_SECONDS * Math.pow(2, nextAttempts),
      nextRecoveryAttempts: nextAttempts,
      exhausted,
      nowIso,
      ...(exhausted
        ? {
            auditInput: {
              actorId: actor.actorId,
              actorRole: actor.actorRole,
              action: "PAYMENT_REFUND_RECOVERY_EXHAUSTED",
              entityType: "PAYMENT_REFUND",
              entityId: refund.refundId,
              after: {
                appointmentId,
                refundId: refund.refundId,
                recoveryAttempts: nextAttempts,
              },
              ipAddress: actor.ipAddress,
              requestId: actor.requestId,
              now: new Date(nowIso),
            },
          }
        : {}),
    });

    return {
      outcome: exhausted ? "EXHAUSTED" : "STILL_PENDING",
      order,
      refund: (await this.deps.payments.getRefundById(appointmentId, refundId))!,
    };
  }

  async handleWebhook(params: {
    rawBody: Buffer;
    signatureHeader?: string;
    eventIdHeader?: string;
    ipAddress: string;
    requestId: string;
  }): Promise<{
    received: true;
    eventId: string;
    status: "PROCESSED" | "ALREADY_PROCESSED" | "PENDING_RETRY";
    signatureSlot?: "current" | "previous";
  }> {
    if (this.deps.rateLimiter) {
      await this.deps.rateLimiter.enforce({
        policy: { scope: "payment_webhook", maxRequests: 120, windowSeconds: 60 },
        identifier: params.ipAddress,
        nowSeconds: this.nowEpoch(),
      });
    }

    const nowEpoch = this.nowEpoch();
    const nowIso = this.nowIso(nowEpoch);

    const signature = params.signatureHeader?.trim() ?? "";
    const eventId = params.eventIdHeader?.trim() ?? "";
    if (!signature) {
      throw new AppError(401, "UNAUTHORIZED", "Missing X-Razorpay-Signature header");
    }
    if (!eventId || eventId.length > 128) {
      throw new AppError(400, "BAD_REQUEST", "Missing or invalid x-razorpay-event-id header");
    }

    const secrets = await this.getSecrets();
    const sigCheck = verifyWebhookSignatureWithRotation({
      rawBody: params.rawBody,
      signature,
      currentSecret: secrets.razorpayWebhookSecret,
      previousSecret: secrets.razorpayWebhookSecretPrevious,
      previousExpiresAtIso: secrets.razorpayWebhookSecretPreviousExpiresAt,
      nowEpochSeconds: nowEpoch,
    });

    if (!sigCheck.valid || !sigCheck.matchedSlot) {
      await this.deps.audits.record({
        actorId: "SYSTEM",
        actorRole: "SYSTEM",
        action: "PAYMENT_WEBHOOK_SIGNATURE_INVALID",
        entityType: "PAYMENT_WEBHOOK",
        entityId: eventId,
        after: { eventId },
        ipAddress: params.ipAddress,
        requestId: params.requestId,
        now: new Date(nowIso),
      });
      throw new AppError(401, "UNAUTHORIZED", "Invalid webhook signature");
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(params.rawBody.toString("utf8")) as unknown;
    } catch {
      throw new AppError(400, "BAD_REQUEST", "Malformed webhook JSON body");
    }

    const envelope = webhookEnvelopeSchema.parse(parsedJson);
    const existingInbox = await this.deps.payments.getWebhookInbox(eventId);
    if (existingInbox) {
      return {
        received: true,
        eventId,
        status:
          existingInbox.inboxStatus === "PENDING_RETRY"
            ? "PENDING_RETRY"
            : "ALREADY_PROCESSED",
        signatureSlot: sigCheck.matchedSlot,
      };
    }

    const payEntity = envelope.payload.payment?.entity;
    const rfEntity = envelope.payload.refund?.entity;

    const baseInbox: WebhookInboxRecord = {
      PK: `PAYMENT_WEBHOOK#${eventId}`,
      SK: "META",
      entityKind: "PAYMENT_WEBHOOK_INBOX",
      eventId,
      eventType: envelope.event,
      signatureSlot: sigCheck.matchedSlot,
      inboxStatus: "PROCESSED",
      ...(payEntity?.order_id ? { razorpayOrderId: payEntity.order_id } : {}),
      ...(payEntity?.id ? { razorpayPaymentId: payEntity.id } : {}),
      ...(rfEntity?.id ? { razorpayRefundId: rfEntity.id } : {}),
      ...(rfEntity?.payment_id && !payEntity?.id
        ? { razorpayPaymentId: rfEntity.payment_id }
        : {}),
      ...(payEntity
        ? {
            amountPaise: payEntity.amount,
            currency: payEntity.currency,
            statusInEvent: payEntity.status,
          }
        : rfEntity
        ? {
            amountPaise: rfEntity.amount,
            currency: rfEntity.currency,
            statusInEvent: rfEntity.status,
          }
        : {}),
      ...(payEntity?.error_code ? { errorCode: payEntity.error_code } : {}),
      ...(payEntity?.error_description
        ? { errorDescription: payEntity.error_description }
        : {}),
      attempts: 0,
      nextRetryAt: 0,
      leaseExpiresAt: 0,
      receivedAt: nowIso,
      updatedAt: nowIso,
      ttl: nowEpoch + WEBHOOK_TTL_SECONDS,
    };

    const applied = await this.applyWebhookEventAtomically({
      inbox: baseInbox,
      isPendingRetryMode: false,
      nowEpoch,
      nowIso,
      ipAddress: params.ipAddress,
      requestId: params.requestId,
    });

    if (applied.status === "PENDING_RETRY") {
      // Persist durable inbox item BEFORE returning 200 OK
      const pendingRecord: WebhookInboxRecord = {
        ...baseInbox,
        GSI1PK: "PAYMENT_WEBHOOK#PENDING",
        GSI1SK: `NEXT#${padEpochSeconds(nowEpoch + 30)}#${eventId}`,
        inboxStatus: "PENDING_RETRY",
        nextRetryAt: nowEpoch + 30,
        lastError: applied.reason,
      };
      delete pendingRecord.ttl;
      try {
        await this.deps.payments.putWebhookInboxRecord({ inbox: pendingRecord });
      } catch (err) {
        if (isConflictOrCancelled(err)) {
          return {
            received: true,
            eventId,
            status: "ALREADY_PROCESSED",
            signatureSlot: sigCheck.matchedSlot,
          };
        }
        throw err;
      }
      return {
        received: true,
        eventId,
        status: "PENDING_RETRY",
        signatureSlot: sigCheck.matchedSlot,
      };
    }

    return {
      received: true,
      eventId,
      status: applied.status === "ALREADY_PROCESSED" ? "ALREADY_PROCESSED" : "PROCESSED",
      signatureSlot: sigCheck.matchedSlot,
    };
  }

  private async applyWebhookEventAtomically(params: {
    inbox: WebhookInboxRecord;
    isPendingRetryMode: boolean;
    nowEpoch: number;
    nowIso: string;
    ipAddress?: string;
    requestId: string;
  }): Promise<{
    status: "PROCESSED" | "NOOP_MONOTONIC" | "ALREADY_PROCESSED" | "PENDING_RETRY";
    reason?: string;
  }> {
    const { inbox, nowEpoch, nowIso } = params;
    const ttl = nowEpoch + WEBHOOK_TTL_SECONDS;

    const persistTerminal = async (
      finalStatus: "PROCESSED" | "NOOP_MONOTONIC",
      additionalOps?: Parameters<PaymentRepository["resolvePendingWebhookRecord"]>[0]["additionalOps"]
    ) => {
      if (params.isPendingRetryMode) {
        await this.deps.payments.resolvePendingWebhookRecord({
          inbox,
          finalStatus,
          nowIso,
          ttl,
          additionalOps,
        });
      } else if (!additionalOps) {
        await this.deps.payments.putWebhookInboxRecord({
          inbox: { ...inbox, inboxStatus: finalStatus, ttl },
        });
      }
    };

    try {
      if (
        inbox.eventType === "payment.captured" ||
        inbox.eventType === "order.paid" ||
        inbox.eventType === "payment.authorized" ||
        inbox.eventType === "payment.failed"
      ) {
        if (!inbox.razorpayOrderId || !inbox.razorpayPaymentId) {
          await persistTerminal("NOOP_MONOTONIC");
          return { status: "PROCESSED" };
        }

        const order = await this.deps.payments.getPaymentOrderByRazorpayOrderId(
          inbox.razorpayOrderId
        );
        if (!order || order.orderStatus === "CREATING") {
          return {
            status: "PENDING_RETRY",
            reason: order
              ? "Order creation still in CREATING lease"
              : "Order not yet visible in local repository",
          };
        }

        const appointment = await this.deps.appointments.getById(order.appointmentId);
        if (!appointment) {
          return { status: "PENDING_RETRY", reason: "Appointment missing" };
        }

        if (
          inbox.amountPaise !== undefined &&
          (inbox.amountPaise !== order.amountPaise || inbox.currency !== order.currency)
        ) {
          await persistTerminal("NOOP_MONOTONIC");
          return { status: "PROCESSED" };
        }

        if (inbox.eventType === "payment.failed") {
          if (
            order.capturedAmountPaise > 0 ||
            isProtectedNonFailedState(order.appointmentPaymentStatus)
          ) {
            await persistTerminal("NOOP_MONOTONIC");
            return { status: "NOOP_MONOTONIC" };
          }
          const attemptId = `att-${randomUUID()}`;
          const whFailOutbox: NotificationOutboxEventInput = {
            outboxId: `obx_pay_fail_${attemptId}`,
            eventType: "PAYMENT_FAILED",
            sourceEventKey: `PAYMENT_FAILED:${attemptId}`,
            appointmentId: order.appointmentId,
            patientId: order.patientId,
            doctorId: order.doctorId,
            appointmentStatus: appointment.status,
            paymentStatus: "FAILED",
            occurredAt: nowIso,
            nowEpoch,
          };
          const attempt: PaymentAttemptRecord = {
            PK: `APPT#${order.appointmentId}`,
            SK: `PAYMENT#${nowIso}#${attemptId}`,
            GSI1PK: "PAYMENTS#ALL",
            GSI1SK: `CREATED#${nowIso}#${attemptId}`,
            entityKind: "PAYMENT_ATTEMPT",
            attemptId,
            appointmentId: order.appointmentId,
            patientId: order.patientId,
            doctorId: order.doctorId,
            razorpayOrderId: inbox.razorpayOrderId,
            razorpayPaymentId: inbox.razorpayPaymentId,
            amountPaise: order.amountPaise,
            currency: "INR",
            status: "FAILED",
            source: params.isPendingRetryMode ? "RECOVERY_WORKER" : "WEBHOOK",
            ...(inbox.errorCode ? { failureCode: inbox.errorCode } : {}),
            ...(inbox.errorDescription
              ? { failureDescription: inbox.errorDescription }
              : {}),
            createdAt: nowIso,
            updatedAt: nowIso,
            failedAt: nowIso,
          };

          const auditInput = {
            actorId: "SYSTEM",
            actorRole: "SYSTEM" as const,
            action: "PAYMENT_FAILED",
            entityType: "PAYMENT_ORDER",
            entityId: order.appointmentId,
            after: {
              eventId: inbox.eventId,
              razorpayPaymentId: inbox.razorpayPaymentId,
              source: "WEBHOOK",
            },
            ipAddress: params.ipAddress,
            requestId: params.requestId,
            now: new Date(nowIso),
          };

          if (params.isPendingRetryMode) {
            await persistTerminal(
              "PROCESSED",
              this.deps.payments.buildRecordFailureOps({
                appointment,
                order,
                attempt,
                nowIso,
                auditInput,
                outboxEvent: whFailOutbox,
              })
            );
          } else {
            await this.deps.payments.recordFailureTransaction({
              appointment,
              order,
              attempt,
              nowIso,
              auditInput,
              webhookInboxItem: { ...inbox, inboxStatus: "PROCESSED", ttl },
              outboxEvent: whFailOutbox,
            });
          }

          await this.emitChanged(
            {
              action: "PAYMENT_FAILED",
              appointmentId: order.appointmentId,
              patientId: appointment.patientId,
              doctorId: appointment.doctorId,
              appointmentStatus: appointment.status,
              paymentStatus: "FAILED",
            },
            whFailOutbox.outboxId
          );
          return { status: "PROCESSED" };
        }

        if (inbox.eventType === "payment.authorized") {
          if (
            order.capturedAmountPaise > 0 ||
            isProtectedNonFailedState(order.appointmentPaymentStatus)
          ) {
            await persistTerminal("NOOP_MONOTONIC");
            return { status: "NOOP_MONOTONIC" };
          }
          const attemptId = `att-${randomUUID()}`;
          const whAuthOutbox: NotificationOutboxEventInput = {
            outboxId: `obx_pay_auth_${inbox.razorpayPaymentId}`,
            eventType: "PAYMENT_AUTHORIZED",
            sourceEventKey: `PAYMENT_AUTHORIZED:${inbox.razorpayPaymentId}`,
            appointmentId: order.appointmentId,
            patientId: order.patientId,
            doctorId: order.doctorId,
            appointmentStatus: appointment.status,
            paymentStatus: "AUTHORIZED",
            occurredAt: nowIso,
            nowEpoch,
          };
          const attempt: PaymentAttemptRecord = {
            PK: `APPT#${order.appointmentId}`,
            SK: `PAYMENT#${nowIso}#${attemptId}`,
            GSI1PK: "PAYMENTS#ALL",
            GSI1SK: `CREATED#${nowIso}#${attemptId}`,
            entityKind: "PAYMENT_ATTEMPT",
            attemptId,
            appointmentId: order.appointmentId,
            patientId: order.patientId,
            doctorId: order.doctorId,
            razorpayOrderId: inbox.razorpayOrderId,
            razorpayPaymentId: inbox.razorpayPaymentId,
            amountPaise: order.amountPaise,
            currency: "INR",
            status: "AUTHORIZED",
            source: params.isPendingRetryMode ? "RECOVERY_WORKER" : "WEBHOOK",
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          const auditInput = {
            actorId: "SYSTEM",
            actorRole: "SYSTEM" as const,
            action: "PAYMENT_AUTHORIZED",
            entityType: "PAYMENT_ORDER",
            entityId: order.appointmentId,
            after: {
              eventId: inbox.eventId,
              razorpayPaymentId: inbox.razorpayPaymentId,
            },
            ipAddress: params.ipAddress,
            requestId: params.requestId,
            now: new Date(nowIso),
          };
          if (params.isPendingRetryMode) {
            await persistTerminal(
              "PROCESSED",
              this.deps.payments.buildMarkAuthorizedOps({
                appointment,
                order,
                attempt,
                nowIso,
                auditInput,
                outboxEvent: whAuthOutbox,
              })
            );
          } else {
            await this.deps.payments.markAuthorizedTransaction({
              appointment,
              order,
              attempt,
              nowIso,
              auditInput,
              webhookInboxItem: { ...inbox, inboxStatus: "PROCESSED", ttl },
              outboxEvent: whAuthOutbox,
            });
          }
          await this.emitChanged(
            {
              action: "PAYMENT_AUTHORIZED",
              appointmentId: order.appointmentId,
              patientId: appointment.patientId,
              doctorId: appointment.doctorId,
              appointmentStatus: appointment.status,
              paymentStatus: "AUTHORIZED",
            },
            whAuthOutbox.outboxId
          );
          return { status: "PROCESSED" };
        }

        // payment.captured / order.paid
        if (order.capturedRazorpayPaymentId === inbox.razorpayPaymentId) {
          await persistTerminal("NOOP_MONOTONIC");
          return { status: "NOOP_MONOTONIC" };
        }

        if (order.capturedAmountPaise > 0 && order.capturedRazorpayPaymentId) {
          // Secondary duplicate capture on already-PAID order: preserve record + alert Admin, do not double credit
          const dupAttemptId = `att-${randomUUID()}`;
          const dupOutbox: NotificationOutboxEventInput = {
            outboxId: `obx_pay_dup_${inbox.razorpayPaymentId}`,
            eventType: "PAYMENT_DUPLICATE_CAPTURE_DETECTED",
            sourceEventKey: `PAYMENT_DUPLICATE_CAPTURE:${inbox.razorpayPaymentId}`,
            appointmentId: order.appointmentId,
            patientId: order.patientId,
            doctorId: order.doctorId,
            appointmentStatus: appointment.status,
            paymentStatus: "PAID",
            occurredAt: nowIso,
            nowEpoch,
          };
          await this.deps.payments.recordDuplicateCaptureAnomaly({
            attempt: {
              PK: `APPT#${order.appointmentId}`,
              SK: `PAYMENT#${nowIso}#${dupAttemptId}`,
              GSI1PK: "PAYMENTS#ALL",
              GSI1SK: `CREATED#${nowIso}#${dupAttemptId}`,
              entityKind: "PAYMENT_ATTEMPT",
              attemptId: dupAttemptId,
              appointmentId: order.appointmentId,
              patientId: order.patientId,
              doctorId: order.doctorId,
              razorpayOrderId: inbox.razorpayOrderId,
              razorpayPaymentId: inbox.razorpayPaymentId,
              amountPaise: order.amountPaise,
              currency: "INR",
              status: "CAPTURED",
              source: "WEBHOOK",
              duplicateCaptureNeedsRefund: true,
              createdAt: nowIso,
              updatedAt: nowIso,
              capturedAt: nowIso,
            },
            captureLock: {
              PK: `RAZORPAY_PAY#${inbox.razorpayPaymentId}`,
              SK: "META",
              entityKind: "PAYMENT_CAPTURE_LOCK",
              razorpayPaymentId: inbox.razorpayPaymentId,
              razorpayOrderId: inbox.razorpayOrderId,
              appointmentId: order.appointmentId,
              attemptId: dupAttemptId,
              amountPaise: order.amountPaise,
              createdAt: nowIso,
            },
            auditInput: {
              actorId: "SYSTEM",
              actorRole: "SYSTEM",
              action: "PAYMENT_DUPLICATE_CAPTURE_DETECTED",
              entityType: "PAYMENT_ORDER",
              entityId: order.appointmentId,
              after: {
                eventId: inbox.eventId,
                existingPaymentId: order.capturedRazorpayPaymentId,
                duplicatePaymentId: inbox.razorpayPaymentId,
              },
              ipAddress: params.ipAddress,
              requestId: params.requestId,
              now: new Date(nowIso),
            },
            webhookInboxItem: { ...inbox, inboxStatus: "PROCESSED", ttl },
            outboxEvent: dupOutbox,
          });
          await this.emitOutboxSafely(dupOutbox.outboxId);
          return { status: "PROCESSED" };
        }

        const isInactiveAppt =
          appointment.status === "REJECTED" || appointment.status === "CANCELLED";
        const capAttemptId = `att-${randomUUID()}`;
        const whCapOutbox: NotificationOutboxEventInput = {
          outboxId: `obx_pay_cap_${inbox.razorpayPaymentId}`,
          eventType: isInactiveAppt
            ? "PAYMENT_CAPTURED_ON_INACTIVE_APPOINTMENT"
            : "PAYMENT_CAPTURED",
          sourceEventKey: `PAYMENT_CAPTURED:${inbox.razorpayPaymentId}`,
          appointmentId: order.appointmentId,
          patientId: order.patientId,
          doctorId: order.doctorId,
          appointmentStatus: appointment.status,
          paymentStatus: "PAID",
          ...(isInactiveAppt ? { refundRecommended: true } : {}),
          occurredAt: nowIso,
          nowEpoch,
        };
        const attempt: PaymentAttemptRecord = {
          PK: `APPT#${order.appointmentId}`,
          SK: `PAYMENT#${nowIso}#${capAttemptId}`,
          GSI1PK: "PAYMENTS#ALL",
          GSI1SK: `CREATED#${nowIso}#${capAttemptId}`,
          entityKind: "PAYMENT_ATTEMPT",
          attemptId: capAttemptId,
          appointmentId: order.appointmentId,
          patientId: order.patientId,
          doctorId: order.doctorId,
          razorpayOrderId: inbox.razorpayOrderId,
          razorpayPaymentId: inbox.razorpayPaymentId,
          amountPaise: order.amountPaise,
          currency: "INR",
          status: "CAPTURED",
          source: params.isPendingRetryMode ? "RECOVERY_WORKER" : "WEBHOOK",
          createdAt: nowIso,
          updatedAt: nowIso,
          capturedAt: nowIso,
        };
        const captureLock = {
          PK: `RAZORPAY_PAY#${inbox.razorpayPaymentId}`,
          SK: "META",
          entityKind: "PAYMENT_CAPTURE_LOCK" as const,
          razorpayPaymentId: inbox.razorpayPaymentId,
          razorpayOrderId: inbox.razorpayOrderId,
          appointmentId: order.appointmentId,
          attemptId: capAttemptId,
          amountPaise: order.amountPaise,
          createdAt: nowIso,
        };
        const auditInput = {
          actorId: "SYSTEM",
          actorRole: "SYSTEM" as const,
          action: isInactiveAppt
            ? "PAYMENT_CAPTURED_ON_INACTIVE_APPOINTMENT"
            : "PAYMENT_CAPTURED",
          entityType: "PAYMENT_ORDER",
          entityId: order.appointmentId,
          after: {
            eventId: inbox.eventId,
            attemptId: capAttemptId,
            razorpayOrderId: inbox.razorpayOrderId,
            razorpayPaymentId: inbox.razorpayPaymentId,
            amountPaise: order.amountPaise,
            appointmentStatus: appointment.status,
            ...(isInactiveAppt ? { refundRecommended: true } : {}),
          },
          ipAddress: params.ipAddress,
          requestId: params.requestId,
          now: new Date(nowIso),
        };

        if (params.isPendingRetryMode) {
          await persistTerminal(
            "PROCESSED",
            this.deps.payments.buildCommitCaptureOps({
              appointment,
              order,
              attempt,
              captureLock,
              lateCaptureOnInactiveAppointment: isInactiveAppt,
              nowIso,
              auditInput,
              outboxEvent: whCapOutbox,
            })
          );
        } else {
          await this.deps.payments.commitCaptureTransaction({
            appointment,
            order,
            attempt,
            captureLock,
            lateCaptureOnInactiveAppointment: isInactiveAppt,
            nowIso,
            auditInput,
            webhookInboxItem: { ...inbox, inboxStatus: "PROCESSED", ttl },
            outboxEvent: whCapOutbox,
          });
        }

        await this.emitChanged(
          {
            action: isInactiveAppt
              ? "PAYMENT_CAPTURED_ON_INACTIVE_APPOINTMENT"
              : "PAYMENT_CAPTURED",
            appointmentId: order.appointmentId,
            patientId: appointment.patientId,
            doctorId: appointment.doctorId,
            appointmentStatus: appointment.status,
            paymentStatus: "PAID",
            ...(isInactiveAppt ? { refundRecommended: true } : {}),
          },
          whCapOutbox.outboxId
        );
        return { status: "PROCESSED" };
      }

      if (inbox.eventType === "refund.processed" || inbox.eventType === "refund.failed") {
        if (!inbox.razorpayRefundId || !inbox.razorpayPaymentId) {
          await persistTerminal("NOOP_MONOTONIC");
          return { status: "PROCESSED" };
        }

        let refund = await this.deps.payments.getRefundByRazorpayRefundId(
          inbox.razorpayRefundId
        );
        if (!refund) {
          const capLock = await this.deps.payments.getCapturedPaymentLock(
            inbox.razorpayPaymentId
          );
          if (!capLock) {
            // Out-of-order: refund webhook arrived before payment.captured!
            return {
              status: "PENDING_RETRY",
              reason: "Payment capture not yet recorded for refund event",
            };
          }
          const ord = await this.deps.payments.getPaymentOrder(capLock.appointmentId);
          if (ord?.activeRefundId) {
            refund = await this.deps.payments.getRefundById(
              capLock.appointmentId,
              ord.activeRefundId
            );
          }
        }

        if (!refund) {
          return {
            status: "PENDING_RETRY",
            reason: "Matching refund intent not found yet",
          };
        }

        if (refund.status === "PROCESSED" || refund.status === "FAILED") {
          await persistTerminal("NOOP_MONOTONIC");
          return { status: "NOOP_MONOTONIC" };
        }

        const [appointment, order] = await Promise.all([
          this.deps.appointments.getById(refund.appointmentId),
          this.deps.payments.getPaymentOrder(refund.appointmentId),
        ]);
        if (!appointment || !order) {
          return { status: "PENDING_RETRY", reason: "Refund order missing" };
        }

        if (inbox.eventType === "refund.processed") {
          const whRfDonePending = Math.max(
            0,
            order.pendingRefundAmountPaise - refund.amountPaise
          );
          const whRfDoneRefunded = order.refundedAmountPaise + refund.amountPaise;
          const whRfDoneStatus: PaymentStatus =
            whRfDonePending > 0
              ? "REFUND_PENDING"
              : whRfDoneRefunded >= order.capturedAmountPaise
              ? "REFUNDED"
              : "PARTIALLY_REFUNDED";
          const whRfDoneOutbox: NotificationOutboxEventInput = {
            outboxId: `obx_rf_done_${refund.refundId}`,
            eventType: "PAYMENT_REFUND_COMPLETED",
            sourceEventKey: `PAYMENT_REFUND_COMPLETED:${refund.refundId}`,
            appointmentId: refund.appointmentId,
            patientId: appointment.patientId,
            doctorId: appointment.doctorId,
            appointmentStatus: appointment.status,
            paymentStatus: whRfDoneStatus,
            occurredAt: nowIso,
            nowEpoch,
          };
          const auditInput = {
            actorId: "SYSTEM",
            actorRole: "SYSTEM" as const,
            action: "PAYMENT_REFUND_COMPLETED",
            entityType: "PAYMENT_REFUND",
            entityId: refund.refundId,
            after: {
              eventId: inbox.eventId,
              refundId: refund.refundId,
              razorpayRefundId: inbox.razorpayRefundId,
              amountPaise: refund.amountPaise,
            },
            ipAddress: params.ipAddress,
            requestId: params.requestId,
            now: new Date(nowIso),
          };
          if (params.isPendingRetryMode) {
            await persistTerminal(
              "PROCESSED",
              this.deps.payments.buildFinalizeRefundSuccessOps({
                appointment,
                order,
                refund,
                razorpayRefundId: inbox.razorpayRefundId,
                taskLeaseExpiresAt: refund.leaseExpiresAt,
                nowIso,
                auditInput,
                outboxEvent: whRfDoneOutbox,
              })
            );
          } else {
            await this.deps.payments.finalizeRefundSuccessTransaction({
              appointment,
              order,
              refund,
              razorpayRefundId: inbox.razorpayRefundId,
              taskLeaseExpiresAt: refund.leaseExpiresAt,
              nowIso,
              auditInput,
              webhookInboxItem: { ...inbox, inboxStatus: "PROCESSED", ttl },
              outboxEvent: whRfDoneOutbox,
            });
          }
          const latestOrder = (await this.deps.payments.getPaymentOrder(
            refund.appointmentId
          ))!;
          await this.emitChanged(
            {
              action: "PAYMENT_REFUND_COMPLETED",
              appointmentId: refund.appointmentId,
              patientId: appointment.patientId,
              doctorId: appointment.doctorId,
              appointmentStatus: appointment.status,
              paymentStatus: latestOrder.appointmentPaymentStatus,
            },
            whRfDoneOutbox.outboxId
          );
          return { status: "PROCESSED" };
        }

        const whRfFailPending = Math.max(
          0,
          order.pendingRefundAmountPaise - refund.amountPaise
        );
        const whRfFailStatus: PaymentStatus =
          whRfFailPending > 0
            ? "REFUND_PENDING"
            : order.refundedAmountPaise > 0
            ? "PARTIALLY_REFUNDED"
            : "PAID";
        const whRfFailOutbox: NotificationOutboxEventInput = {
          outboxId: `obx_rf_fail_${refund.refundId}`,
          eventType: "PAYMENT_REFUND_FAILED",
          sourceEventKey: `PAYMENT_REFUND_FAILED:${refund.refundId}`,
          appointmentId: refund.appointmentId,
          patientId: appointment.patientId,
          doctorId: appointment.doctorId,
          appointmentStatus: appointment.status,
          paymentStatus: whRfFailStatus,
          occurredAt: nowIso,
          nowEpoch,
        };
        const auditInput = {
          actorId: "SYSTEM",
          actorRole: "SYSTEM" as const,
          action: "PAYMENT_REFUND_FAILED",
          entityType: "PAYMENT_REFUND",
          entityId: refund.refundId,
          after: {
            eventId: inbox.eventId,
            refundId: refund.refundId,
            razorpayRefundId: inbox.razorpayRefundId,
          },
          ipAddress: params.ipAddress,
          requestId: params.requestId,
          now: new Date(nowIso),
        };
        if (params.isPendingRetryMode) {
          await persistTerminal(
            "PROCESSED",
            this.deps.payments.buildReleaseFailedRefundOps({
              appointment,
              order,
              refund,
              taskLeaseExpiresAt: refund.leaseExpiresAt,
              failureReason: "Razorpay webhook reported refund.failed",
              razorpayRefundId: inbox.razorpayRefundId,
              nowIso,
              auditInput,
              outboxEvent: whRfFailOutbox,
            })
          );
        } else {
          await this.deps.payments.releaseFailedRefundTransaction({
            appointment,
            order,
            refund,
            taskLeaseExpiresAt: refund.leaseExpiresAt,
            failureReason: "Razorpay webhook reported refund.failed",
            razorpayRefundId: inbox.razorpayRefundId,
            nowIso,
            auditInput,
            webhookInboxItem: { ...inbox, inboxStatus: "PROCESSED", ttl },
            outboxEvent: whRfFailOutbox,
          });
        }
        const latestOrder = (await this.deps.payments.getPaymentOrder(
          refund.appointmentId
        ))!;
        await this.emitChanged(
          {
            action: "PAYMENT_REFUND_FAILED",
            appointmentId: refund.appointmentId,
            patientId: appointment.patientId,
            doctorId: appointment.doctorId,
            appointmentStatus: appointment.status,
            paymentStatus: latestOrder.appointmentPaymentStatus,
          },
          whRfFailOutbox.outboxId
        );
        return { status: "PROCESSED" };
      }

      // Unhandled benign event type -> mark PROCESSED cleanly
      await persistTerminal("PROCESSED");
      return { status: "PROCESSED" };
    } catch (err) {
      if (isConflictOrCancelled(err)) {
        const currentInbox = await this.deps.payments.getWebhookInbox(inbox.eventId);
        if (currentInbox && !params.isPendingRetryMode) {
          return { status: "ALREADY_PROCESSED" };
        }
        return {
          status: "PENDING_RETRY",
          reason: "Concurrent transaction conflict during webhook application",
        };
      }
      throw err;
    }
  }

  async runRecoverySweep(): Promise<PaymentRecoverySweepResult> {
    const result: PaymentRecoverySweepResult = {
      webhooksProcessed: 0,
      webhooksRetried: 0,
      webhooksDeadLettered: 0,
      ordersRecovered: 0,
      ordersExhausted: 0,
      refundsReconciled: 0,
      refundsFailed: 0,
      refundsExhausted: 0,
    };

    const nowEpoch = this.nowEpoch();
    const nowIso = this.nowIso(nowEpoch);

    // 1. Recover expired CREATING order leases via GET /orders?receipt=
    const dueOrders = await this.deps.payments.listDueCreatingOrders(
      nowEpoch,
      RECOVERY_BATCH_SIZE
    );
    for (const staleOrder of dueOrders) {
      if (staleOrder.leaseExpiresAt > nowEpoch || staleOrder.orderStatus !== "CREATING") {
        continue;
      }
      if (staleOrder.recoveryAttempts >= MAX_ORDER_RECOVERY_ATTEMPTS) {
        try {
          await this.deps.payments.markOrderRecoveryExhausted({
            order: staleOrder,
            nowIso,
            auditInput: {
              actorId: "SYSTEM",
              actorRole: "SYSTEM",
              action: "PAYMENT_ORDER_RECOVERY_EXHAUSTED",
              entityType: "PAYMENT_ORDER",
              entityId: staleOrder.appointmentId,
              after: {
                recoveryAttempts: staleOrder.recoveryAttempts,
                orderGeneration: staleOrder.orderGeneration,
              },
              requestId: `recovery-ord-${staleOrder.appointmentId}`,
              now: new Date(nowIso),
            },
          });
          result.ordersExhausted += 1;
        } catch {
          // Concurrent update skipped cleanly
        }
        continue;
      }

      try {
        const renewed = await this.deps.payments.renewOrderCreatingLease({
          appointmentId: staleOrder.appointmentId,
          expectedVersion: staleOrder.version,
          expectedOrderStatus: "CREATING",
          nextLeaseExpiresAt: nowEpoch + CREATING_LEASE_SECONDS,
          nextOrderGeneration: staleOrder.orderGeneration,
          nextReceipt: staleOrder.receipt,
          incrementRecoveryAttempts: true,
          expectedRecoveryAttempts: staleOrder.recoveryAttempts,
          nowIso,
        });
        const remote = await this.deps.razorpay.findOrdersByReceipt(renewed.receipt);
        const found = remote[0];
        const appt = await this.deps.appointments.getById(renewed.appointmentId);
        if (found && appt) {
          assertValidRazorpayOrderDto(found, renewed.amountPaise, renewed.receipt);
          await this.deps.payments.activateOrderTransaction({
            appointment: appt,
            order: renewed,
            razorpayOrderId: found.id,
            orderExpiresAt: nowEpoch + ORDER_TTL_SECONDS,
            nowIso,
            auditInput: {
              actorId: "SYSTEM",
              actorRole: "SYSTEM",
              action: "PAYMENT_ORDER_RECOVERED",
              entityType: "PAYMENT_ORDER",
              entityId: renewed.appointmentId,
              after: {
                razorpayOrderId: found.id,
                orderGeneration: renewed.orderGeneration,
              },
              requestId: `recovery-ord-${renewed.appointmentId}`,
              now: new Date(nowIso),
            },
          });
          result.ordersRecovered += 1;
        }
      } catch {
        // Retry next tick cleanly until MAX_ORDER_RECOVERY_ATTEMPTS
      }
    }

    // 2. Retry durable PENDING_RETRY webhook inbox items (bounded exponential backoff -> DEAD_LETTER)
    const dueWebhooks = await this.deps.payments.listDueWebhookInbox(
      nowEpoch,
      RECOVERY_BATCH_SIZE
    );
    for (const item of dueWebhooks) {
      if (
        item.inboxStatus !== "PENDING_RETRY" ||
        item.nextRetryAt > nowEpoch ||
        item.leaseExpiresAt > nowEpoch
      ) {
        continue;
      }

      const outcome = await this.applyWebhookEventAtomically({
        inbox: item,
        isPendingRetryMode: true,
        nowEpoch,
        nowIso,
        requestId: `recovery-wh-${item.eventId}`,
      });

      if (outcome.status === "PROCESSED" || outcome.status === "NOOP_MONOTONIC") {
        result.webhooksProcessed += 1;
        continue;
      }

      const nextAttempts = item.attempts + 1;
      const exhausted = nextAttempts >= MAX_WEBHOOK_RETRIES;
      const backoff = Math.min(1800, 30 * Math.pow(2, nextAttempts));

      try {
        await this.deps.payments.updateWebhookInboxPendingOrDeadLetter({
          inbox: item,
          nextStatus: exhausted ? "DEAD_LETTER" : "PENDING_RETRY",
          nextAttempts,
          nextRetryAt: exhausted ? 0 : nowEpoch + backoff,
          nextLeaseExpiresAt: exhausted ? 0 : nowEpoch + WEBHOOK_LEASE_SECONDS,
          lastError: outcome.reason ?? "Pending precondition",
          nowIso,
          ...(exhausted ? { ttl: nowEpoch + WEBHOOK_TTL_SECONDS } : {}),
          ...(exhausted
            ? {
                auditInput: {
                  actorId: "SYSTEM",
                  actorRole: "SYSTEM",
                  action: "PAYMENT_WEBHOOK_DEAD_LETTERED",
                  entityType: "PAYMENT_WEBHOOK",
                  entityId: item.eventId,
                  after: {
                    eventId: item.eventId,
                    eventType: item.eventType,
                    attempts: nextAttempts,
                    reason: outcome.reason ?? "Retry limit reached",
                  },
                  requestId: `recovery-wh-${item.eventId}`,
                  now: new Date(nowIso),
                },
              }
            : {}),
        });
        if (exhausted) {
          result.webhooksDeadLettered += 1;
        } else {
          result.webhooksRetried += 1;
        }
      } catch {
        // Concurrent worker skip
      }
    }

    // 3. Reconcile due refund recovery tasks
    const dueRefunds = await this.deps.payments.listDueRefundTasks(
      nowEpoch,
      RECOVERY_BATCH_SIZE
    );
    for (const task of dueRefunds) {
      if (task.leaseExpiresAt > nowEpoch) continue;
      try {
        const res = await this.reconcileSingleRefund(task.appointmentId, task.refundId, {
          actorId: "SYSTEM",
          actorRole: "SYSTEM",
          requestId: `recovery-rfnd-${task.refundId}`,
          bypassLease: false,
        });
        if (res.outcome === "FINALIZED") result.refundsReconciled += 1;
        else if (res.outcome === "FAILED") result.refundsFailed += 1;
        else if (res.outcome === "EXHAUSTED") result.refundsExhausted += 1;
      } catch {
        // Leave task for next tick
      }
    }

    return result;
  }

  async listAppointmentPayments(
    caller: AuthenticatedUser,
    appointmentId: string,
    rawQuery: Record<string, string>
  ): Promise<{
    order: SanitizedPaymentOrderView | null;
    attempts: SanitizedPaymentAttemptView[];
    refunds: SanitizedRefundView[];
    nextCursor?: string;
    hasMore: boolean;
  }> {
    const query = listApptPaymentsQuerySchema.parse(rawQuery);
    const appointment = await this.deps.appointments.getById(appointmentId);
    if (!appointment) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }

    if (caller.role === "PATIENT") {
      if (appointment.patientId !== caller.userId) {
        throw new AppError(
          403,
          "FORBIDDEN",
          "Cannot view payments for another patient's appointment"
        );
      }
    } else if (caller.role === "DOCTOR") {
      const doctor = await this.deps.doctorService.requireApprovedDoctor(caller);
      if (appointment.doctorId !== doctor.doctorId) {
        throw new AppError(
          403,
          "FORBIDDEN",
          "Cannot view payments for another doctor's appointment"
        );
      }
    } else {
      requireRole(caller, ["ADMIN"]);
    }

    const [order, attemptsPage, refunds] = await Promise.all([
      this.deps.payments.getPaymentOrder(appointmentId),
      this.deps.payments.listAttemptsByAppointment({
        appointmentId,
        limit: query.limit,
        cursor: query.cursor,
      }),
      this.deps.payments.listRefundsByAppointment(appointmentId),
    ]);

    return {
      order: order ? toOrderView(order) : null,
      attempts: attemptsPage.items.map(toAttemptView),
      refunds: refunds.map(toRefundView),
      ...(attemptsPage.nextCursor ? { nextCursor: attemptsPage.nextCursor } : {}),
      hasMore: attemptsPage.hasMore,
    };
  }

  async listAdminPayments(
    caller: AuthenticatedUser,
    rawQuery: Record<string, string>
  ): Promise<{
    items: Array<SanitizedPaymentAttemptView | SanitizedRefundView>;
    nextCursor?: string;
    hasMore: boolean;
    pageBudgetExhausted: boolean;
  }> {
    requireRole(caller, ["ADMIN"]);
    const query = listAdminPaymentsQuerySchema.parse(rawQuery);
    if (query.from) parseStrictCalendarDate(query.from);
    if (query.to) parseStrictCalendarDate(query.to);
    if (query.from && query.to && query.from > query.to) {
      throw new AppError(400, "BAD_REQUEST", "'from' date cannot be after 'to' date");
    }

    const res = await this.deps.payments.listAdminPayments({
      status: query.status,
      kind: query.kind,
      ...(query.from ? { fromIso: `${query.from}T00:00:00.000Z` } : {}),
      ...(query.to ? { toIso: `${query.to}T23:59:59.999Z` } : {}),
      limit: query.limit,
      cursor: query.cursor,
    });

    return {
      items: res.items.map((item) =>
        item.entityKind === "PAYMENT_REFUND"
          ? toRefundView(item as RefundRecord)
          : toAttemptView(item as PaymentAttemptRecord)
      ),
      ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
      hasMore: res.hasMore,
      pageBudgetExhausted: res.pageBudgetExhausted,
    };
  }
}

function activatedAmountOrExpected(order: PaymentOrderRecord): number {
  return order.amountPaise;
}
