import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { assertRazorpayTestKeyId } from "../config/env.js";
import { AppError } from "../types/common.js";

const DEFAULT_RAZORPAY_BASE_URL = "https://api.razorpay.com/v1";
const DEFAULT_HTTP_TIMEOUT_MS = 8000;

export interface RazorpayOrderDto {
  id: string;
  entity: "order";
  amount: number;
  amount_paid?: number;
  amount_due?: number;
  currency: string;
  receipt?: string | null;
  status: string;
  attempts?: number;
  created_at?: number;
}

export interface RazorpayPaymentDto {
  id: string;
  entity: "payment";
  amount: number;
  currency: string;
  status: string;
  order_id: string | null;
  captured?: boolean;
  error_code?: string | null;
  error_description?: string | null;
  error_source?: string | null;
  created_at?: number;
}

export interface RazorpayRefundDto {
  id: string;
  entity: "refund";
  amount: number;
  currency: string;
  payment_id: string;
  receipt?: string | null;
  status: string;
  created_at?: number;
}

export class RazorpayUpstreamError extends Error {
  public readonly httpStatus: number;
  public readonly retryable: boolean;
  public readonly timedOut: boolean;
  public readonly razorpayErrorCode?: string;

  constructor(params: {
    message: string;
    httpStatus: number;
    retryable: boolean;
    timedOut?: boolean;
    razorpayErrorCode?: string;
  }) {
    super(params.message);
    this.name = "RazorpayUpstreamError";
    this.httpStatus = params.httpStatus;
    this.retryable = params.retryable;
    this.timedOut = Boolean(params.timedOut);
    this.razorpayErrorCode = params.razorpayErrorCode;
  }
}

export interface RazorpayProvider {
  readonly keyId: string;
  createOrder(input: {
    amountPaise: number;
    currency: "INR";
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<RazorpayOrderDto>;
  findOrdersByReceipt(receipt: string): Promise<RazorpayOrderDto[]>;
  fetchPayment(paymentId: string): Promise<RazorpayPaymentDto>;
  capturePayment(input: {
    paymentId: string;
    amountPaise: number;
    currency: "INR";
  }): Promise<RazorpayPaymentDto>;
  refundPayment(input: {
    paymentId: string;
    amountPaise: number;
    idempotencyKey: string;
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<RazorpayRefundDto>;
  fetchPaymentRefunds(paymentId: string): Promise<RazorpayRefundDto[]>;
}

/**
 * Standard Razorpay Orders API (`POST /v1/orders`) strict request schema.
 * Rejects unsupported capture override blocks (`payment`, `capture_options`, `payment_capture`).
 */
export const standardRazorpayOrderRequestSchema = z
  .object({
    amount: z.number().int().min(5000).max(5000000),
    currency: z.literal("INR"),
    receipt: z.string().trim().min(1).max(40),
    partial_payment: z.literal(false),
    notes: z.record(z.string().max(256)).optional(),
  })
  .strict();

const orderDtoSchema = z.object({
  id: z.string().min(1),
  entity: z.literal("order"),
  amount: z.number().int().nonnegative(),
  amount_paid: z.number().int().nonnegative().optional(),
  amount_due: z.number().int().nonnegative().optional(),
  currency: z.string().min(1),
  receipt: z.string().nullable().optional(),
  status: z.string().min(1),
  attempts: z.number().int().nonnegative().optional(),
  created_at: z.number().int().optional(),
});

const ordersCollectionSchema = z.object({
  entity: z.literal("collection"),
  count: z.number().int().nonnegative().optional(),
  items: z.array(orderDtoSchema),
});

const paymentDtoSchema = z.object({
  id: z.string().min(1),
  entity: z.literal("payment"),
  amount: z.number().int().nonnegative(),
  currency: z.string().min(1),
  status: z.string().min(1),
  order_id: z.string().nullable(),
  captured: z.boolean().optional(),
  error_code: z.string().nullable().optional(),
  error_description: z.string().nullable().optional(),
  error_source: z.string().nullable().optional(),
  created_at: z.number().int().optional(),
});

const refundDtoSchema = z.object({
  id: z.string().min(1),
  entity: z.literal("refund"),
  amount: z.number().int().positive(),
  currency: z.string().min(1),
  payment_id: z.string().min(1),
  receipt: z.string().nullable().optional(),
  status: z.string().min(1),
  created_at: z.number().int().optional(),
});

const refundsCollectionSchema = z.object({
  entity: z.literal("collection"),
  count: z.number().int().nonnegative().optional(),
  items: z.array(refundDtoSchema),
});

export function buildDeterministicReceipt(
  appointmentId: string,
  orderGeneration: number
): string {
  if (!Number.isInteger(orderGeneration) || orderGeneration < 0) {
    throw new AppError(400, "BAD_REQUEST", "Invalid order generation");
  }
  const apptDigest = createHash("sha256")
    .update(appointmentId, "utf8")
    .digest("hex")
    .slice(0, 24);
  const receipt = `rcpt_${apptDigest}_g${orderGeneration}`;
  if (receipt.length > 40) {
    throw new AppError(500, "INTERNAL_ERROR", "Generated receipt exceeds 40 characters");
  }
  return receipt;
}

export function buildRefundReceipt(refundId: string): string {
  const clean = refundId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 34);
  return `rfnd_${clean}`;
}

export function timingSafeEqualHex(expectedHex: string, providedHex: string): boolean {
  const cleanProvided = providedHex.trim().toLowerCase();
  if (!/^[a-f0-9]+$/.test(cleanProvided)) {
    return false;
  }
  const a = Buffer.from(expectedHex.toLowerCase(), "utf8");
  const b = Buffer.from(cleanProvided, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export function computeCheckoutSignature(params: {
  orderId: string;
  paymentId: string;
  keySecret: string;
}): string {
  return createHmac("sha256", params.keySecret)
    .update(`${params.orderId}|${params.paymentId}`, "utf8")
    .digest("hex");
}

export function verifyCheckoutSignature(params: {
  orderId: string;
  paymentId: string;
  signature: string;
  keySecret: string;
}): boolean {
  const expected = computeCheckoutSignature({
    orderId: params.orderId,
    paymentId: params.paymentId,
    keySecret: params.keySecret,
  });
  return timingSafeEqualHex(expected, params.signature);
}

export function computeWebhookSignature(rawBody: Buffer | string, webhookSecret: string): string {
  return createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
}

export function verifyWebhookSignatureWithRotation(params: {
  rawBody: Buffer | string;
  signature: string;
  currentSecret: string;
  previousSecret?: string;
  previousExpiresAtIso?: string;
  nowEpochSeconds?: number;
}): { valid: boolean; matchedSlot?: "current" | "previous" } {
  const expectedCurrent = computeWebhookSignature(params.rawBody, params.currentSecret);
  if (timingSafeEqualHex(expectedCurrent, params.signature)) {
    return { valid: true, matchedSlot: "current" };
  }

  if (params.previousSecret && params.previousExpiresAtIso) {
    const expiresMs = Date.parse(params.previousExpiresAtIso);
    const nowEpoch = params.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
    if (Number.isFinite(expiresMs) && nowEpoch <= Math.floor(expiresMs / 1000)) {
      const expectedPrev = computeWebhookSignature(params.rawBody, params.previousSecret);
      if (timingSafeEqualHex(expectedPrev, params.signature)) {
        return { valid: true, matchedSlot: "previous" };
      }
    }
  }

  return { valid: false };
}

export class HttpRazorpayProvider implements RazorpayProvider {
  public readonly keyId: string;
  private readonly getKeySecret: () => Promise<string> | string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: {
    keyId: string;
    getKeySecret: () => Promise<string> | string;
    baseUrl?: string;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
  }) {
    this.keyId = assertRazorpayTestKeyId(options.keyId);
    this.getKeySecret = options.getKeySecret;
    this.baseUrl = (options.baseUrl ?? DEFAULT_RAZORPAY_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async request<T>(params: {
    method: "GET" | "POST";
    path: string;
    body?: unknown;
    headers?: Record<string, string>;
    schema: z.ZodType<T>;
  }): Promise<T> {
    const keySecret = (await this.getKeySecret()).trim();
    if (!keySecret) {
      throw new AppError(500, "INTERNAL_ERROR", "Razorpay key secret is not configured");
    }

    const authToken = Buffer.from(`${this.keyId}:${keySecret}`, "utf8").toString("base64");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(`${this.baseUrl}${params.path}`, {
        method: params.method,
        headers: {
          Authorization: `Basic ${authToken}`,
          "Content-Type": "application/json",
          ...(params.headers ?? {}),
        },
        ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
        signal: controller.signal,
      });

      const text = await response.text();
      let parsedBody: unknown;
      try {
        parsedBody = text ? (JSON.parse(text) as unknown) : {};
      } catch {
        throw new RazorpayUpstreamError({
          message: "Payment provider returned malformed JSON response",
          httpStatus: response.status || 502,
          retryable: response.status >= 500,
        });
      }

      if (!response.ok) {
        const errInfo = (parsedBody as { error?: { code?: unknown; description?: unknown } })
          ?.error;
        const rzpCode =
          typeof errInfo?.code === "string" ? errInfo.code : undefined;
        const rzpDesc =
          typeof errInfo?.description === "string"
            ? errInfo.description
            : `Payment provider rejected request with HTTP ${response.status}`;

        throw new RazorpayUpstreamError({
          message: rzpDesc,
          httpStatus: response.status,
          retryable: response.status >= 500 || response.status === 429,
          razorpayErrorCode: rzpCode,
        });
      }

      const validated = params.schema.safeParse(parsedBody);
      if (!validated.success) {
        throw new RazorpayUpstreamError({
          message: "Payment provider returned an unexpected response schema",
          httpStatus: 502,
          retryable: false,
        });
      }

      return validated.data;
    } catch (err) {
      if (err instanceof RazorpayUpstreamError || err instanceof AppError) {
        throw err;
      }
      const isAbort =
        typeof err === "object" &&
        err !== null &&
        "name" in err &&
        (err as { name?: unknown }).name === "AbortError";

      throw new RazorpayUpstreamError({
        message: isAbort
          ? "Payment provider request timed out"
          : "Payment provider network error",
        httpStatus: isAbort ? 504 : 502,
        retryable: true,
        timedOut: isAbort,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async createOrder(input: {
    amountPaise: number;
    currency: "INR";
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<RazorpayOrderDto> {
    const validatedPayload = standardRazorpayOrderRequestSchema.parse({
      amount: input.amountPaise,
      currency: input.currency,
      receipt: input.receipt,
      partial_payment: false,
      ...(input.notes ? { notes: input.notes } : {}),
    });

    return this.request({
      method: "POST",
      path: "/orders",
      body: validatedPayload,
      schema: orderDtoSchema,
    });
  }

  async findOrdersByReceipt(receipt: string): Promise<RazorpayOrderDto[]> {
    const cleanReceipt = receipt.trim();
    if (!cleanReceipt || cleanReceipt.length > 40) {
      throw new AppError(400, "BAD_REQUEST", "Invalid Razorpay order receipt");
    }
    const collection = await this.request({
      method: "GET",
      path: `/orders?receipt=${encodeURIComponent(cleanReceipt)}`,
      schema: ordersCollectionSchema,
    });
    return collection.items;
  }

  async fetchPayment(paymentId: string): Promise<RazorpayPaymentDto> {
    if (!/^pay_[A-Za-z0-9]+$/.test(paymentId)) {
      throw new AppError(400, "BAD_REQUEST", "Invalid Razorpay payment ID format");
    }
    return this.request({
      method: "GET",
      path: `/payments/${encodeURIComponent(paymentId)}`,
      schema: paymentDtoSchema,
    });
  }

  async capturePayment(input: {
    paymentId: string;
    amountPaise: number;
    currency: "INR";
  }): Promise<RazorpayPaymentDto> {
    if (!/^pay_[A-Za-z0-9]+$/.test(input.paymentId)) {
      throw new AppError(400, "BAD_REQUEST", "Invalid Razorpay payment ID format");
    }
    return this.request({
      method: "POST",
      path: `/payments/${encodeURIComponent(input.paymentId)}/capture`,
      body: {
        amount: input.amountPaise,
        currency: input.currency,
      },
      schema: paymentDtoSchema,
    });
  }

  async refundPayment(input: {
    paymentId: string;
    amountPaise: number;
    idempotencyKey: string;
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<RazorpayRefundDto> {
    if (!/^pay_[A-Za-z0-9]+$/.test(input.paymentId)) {
      throw new AppError(400, "BAD_REQUEST", "Invalid Razorpay payment ID format");
    }
    if (
      input.idempotencyKey.length < 10 ||
      !/^[a-zA-Z0-9_-]+$/.test(input.idempotencyKey)
    ) {
      throw new AppError(
        400,
        "BAD_REQUEST",
        "X-Refund-Idempotency key must be >= 10 alphanumeric/dash/underscore characters"
      );
    }

    return this.request({
      method: "POST",
      path: `/payments/${encodeURIComponent(input.paymentId)}/refund`,
      headers: {
        "X-Refund-Idempotency": input.idempotencyKey,
      },
      body: {
        amount: input.amountPaise,
        receipt: input.receipt,
        ...(input.notes ? { notes: input.notes } : {}),
      },
      schema: refundDtoSchema,
    });
  }

  async fetchPaymentRefunds(paymentId: string): Promise<RazorpayRefundDto[]> {
    if (!/^pay_[A-Za-z0-9]+$/.test(paymentId)) {
      throw new AppError(400, "BAD_REQUEST", "Invalid Razorpay payment ID format");
    }
    const collection = await this.request({
      method: "GET",
      path: `/payments/${encodeURIComponent(paymentId)}/refunds`,
      schema: refundsCollectionSchema,
    });
    return collection.items;
  }
}
