import type { APIGatewayProxyEvent } from "aws-lambda";
import { z } from "zod";
import { parseJsonBody, type RouteDefinition } from "../middleware/http.js";
import { extractClientIp } from "../middleware/rateLimit.js";
import type { PaymentService } from "../services/paymentService.js";
import { AppError } from "../types/common.js";

const MAX_WEBHOOK_BYTES = 128 * 1024;
const anyObjectSchema = z.record(z.unknown());

function getHeaderCaseInsensitive(
  headers: APIGatewayProxyEvent["headers"],
  target: string
): string | undefined {
  if (!headers) return undefined;
  const lower = target.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string") {
      return v;
    }
  }
  return undefined;
}

function getIdempotencyKeyHeader(
  headers: APIGatewayProxyEvent["headers"]
): string | undefined {
  return getHeaderCaseInsensitive(headers, "Idempotency-Key");
}

function extractRawBodyBytes(event: APIGatewayProxyEvent): Buffer {
  const raw = event.body ?? "";
  const buf = event.isBase64Encoded
    ? Buffer.from(raw, "base64")
    : Buffer.from(raw, "utf8");
  if (buf.byteLength > MAX_WEBHOOK_BYTES) {
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "Webhook payload exceeds maximum size");
  }
  return buf;
}

export function createPaymentRoutes(paymentService: PaymentService): RouteDefinition[] {
  return [
    {
      method: "POST",
      path: "/appointments/:apptId/payments/order",
      authRequired: true,
      handler: async (ctx) => {
        const body = ctx.event.body ? parseJsonBody(ctx.event, anyObjectSchema) : {};
        const result = await paymentService.createOrder(
          ctx.user!,
          ctx.params.apptId!,
          body,
          {
            idempotencyKey: getIdempotencyKeyHeader(ctx.event.headers),
            ipAddress: extractClientIp(ctx.event),
            requestId: ctx.requestId,
          }
        );
        return {
          statusCode: result.reusedOrder || result.replayed ? 200 : 201,
          body: result,
        };
      },
    },
    {
      method: "POST",
      path: "/appointments/:apptId/payments/verify",
      authRequired: true,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await paymentService.verifyPayment(
          ctx.user!,
          ctx.params.apptId!,
          body,
          {
            ipAddress: extractClientIp(ctx.event),
            requestId: ctx.requestId,
          }
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "POST",
      path: "/appointments/:apptId/payments/fail",
      authRequired: true,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await paymentService.recordClientFailure(
          ctx.user!,
          ctx.params.apptId!,
          body,
          {
            idempotencyKey: getIdempotencyKeyHeader(ctx.event.headers),
            ipAddress: extractClientIp(ctx.event),
            requestId: ctx.requestId,
          }
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "POST",
      path: "/appointments/:apptId/payments/refund",
      authRequired: true,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await paymentService.initiateRefund(
          ctx.user!,
          ctx.params.apptId!,
          body,
          {
            idempotencyKey: getIdempotencyKeyHeader(ctx.event.headers),
            ipAddress: extractClientIp(ctx.event),
            requestId: ctx.requestId,
          }
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "POST",
      path: "/appointments/:apptId/payments/refund/:refundId/reconcile",
      authRequired: true,
      handler: async (ctx) => {
        const result = await paymentService.reconcileRefund(
          ctx.user!,
          ctx.params.apptId!,
          ctx.params.refundId!,
          {
            ipAddress: extractClientIp(ctx.event),
            requestId: ctx.requestId,
          }
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "POST",
      path: "/payments/webhook",
      authRequired: false,
      handler: async (ctx) => {
        const rawBody = extractRawBodyBytes(ctx.event);
        const signatureHeader = getHeaderCaseInsensitive(
          ctx.event.headers,
          "X-Razorpay-Signature"
        );
        const eventIdHeader = getHeaderCaseInsensitive(
          ctx.event.headers,
          "x-razorpay-event-id"
        );

        const result = await paymentService.handleWebhook({
          rawBody,
          signatureHeader,
          eventIdHeader,
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/appointments/:apptId/payments",
      authRequired: true,
      handler: async (ctx) => {
        const result = await paymentService.listAppointmentPayments(
          ctx.user!,
          ctx.params.apptId!,
          ctx.query
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/admin/payments",
      authRequired: true,
      handler: async (ctx) => {
        const result = await paymentService.listAdminPayments(ctx.user!, ctx.query);
        return { statusCode: 200, body: result };
      },
    },
  ];
}
