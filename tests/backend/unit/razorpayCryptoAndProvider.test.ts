import { describe, expect, it, vi } from "vitest";
import {
  buildDeterministicReceipt,
  buildRefundReceipt,
  computeCheckoutSignature,
  computeWebhookSignature,
  HttpRazorpayProvider,
  standardRazorpayOrderRequestSchema,
  timingSafeEqualHex,
  verifyCheckoutSignature,
} from "../../../backend/src/providers/razorpayProvider.js";

describe("Razorpay Crypto, Schema Contract & HttpRazorpayProvider Unit Tests", () => {
  const keySecret = "rzp_test_secret_unit_0123456789abcdef";

  it("generates deterministic <=40-char receipts and validates timing-safe HMAC signatures", () => {
    const longApptId = "appt-12345678-1234-1234-1234-1234567890ab";
    const rcpt0 = buildDeterministicReceipt(longApptId, 0);
    const rcpt0Again = buildDeterministicReceipt(longApptId, 0);
    const rcpt1 = buildDeterministicReceipt(longApptId, 1);

    expect(rcpt0).toBe(rcpt0Again);
    expect(rcpt0).not.toBe(rcpt1);
    expect(rcpt0.length).toBeLessThanOrEqual(40);
    expect(rcpt1.length).toBeLessThanOrEqual(40);
    expect(buildRefundReceipt("rfnd_abc-123").length).toBeLessThanOrEqual(40);
    expect(() => buildDeterministicReceipt(longApptId, -1)).toThrow();

    const sig = computeCheckoutSignature({
      orderId: "order_test_1",
      paymentId: "pay_test_1",
      keySecret,
    });
    expect(
      verifyCheckoutSignature({
        orderId: "order_test_1",
        paymentId: "pay_test_1",
        signature: sig,
        keySecret,
      })
    ).toBe(true);
    expect(
      verifyCheckoutSignature({
        orderId: "order_test_1",
        paymentId: "pay_test_2",
        signature: sig,
        keySecret,
      })
    ).toBe(false);
    expect(timingSafeEqualHex(sig, "zzzz")).toBe(false);
    expect(timingSafeEqualHex(sig, sig.slice(0, 10))).toBe(false);

    const whSig = computeWebhookSignature('{"event":"payment.captured"}', keySecret);
    expect(timingSafeEqualHex(whSig, computeWebhookSignature('{"event": "payment.captured"}', keySecret))).toBe(
      false
    );
  });

  it("enforces strict standard Orders API request contract and rejects unsupported capture fields", () => {
    expect(
      standardRazorpayOrderRequestSchema.safeParse({
        amount: 70000,
        currency: "INR",
        receipt: "rcpt_123_g0",
        partial_payment: false,
        notes: { appointmentId: "appt-1" },
      }).success
    ).toBe(true);

    expect(
      standardRazorpayOrderRequestSchema.safeParse({
        amount: 70000,
        currency: "INR",
        receipt: "rcpt_123_g0",
        partial_payment: false,
        payment: {
          capture: "automatic",
          capture_options: { automatic_expiry_period: 12 },
        },
      }).success
    ).toBe(false);

    expect(
      standardRazorpayOrderRequestSchema.safeParse({
        amount: 70000,
        currency: "INR",
        receipt: "rcpt_123_g0",
        partial_payment: false,
        payment_capture: 1,
      }).success
    ).toBe(false);

    expect(
      standardRazorpayOrderRequestSchema.safeParse({
        amount: 70000,
        currency: "INR",
        receipt: "rcpt_123_g0",
        partial_payment: true,
      }).success
    ).toBe(false);
  });

  it("executes createOrder, receipt lookup, fetch, capture, refund with X-Refund-Idempotency, and sanitizes upstream errors", async () => {
    expect(
      () =>
        new HttpRazorpayProvider({
          keyId: "rzp_live_forbidden_key",
          getKeySecret: () => keySecret,
        })
    ).toThrow();

    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> =
      [];

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const method = init?.method ?? "GET";
      calls.push({
        url: urlStr,
        method,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (urlStr.endsWith("/orders") && method === "POST") {
        return new Response(
          JSON.stringify({
            id: "order_Rzp001",
            entity: "order",
            amount: 70000,
            currency: "INR",
            receipt: "rcpt_1",
            status: "created",
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes("/orders?receipt=")) {
        return new Response(
          JSON.stringify({
            entity: "collection",
            count: 1,
            items: [
              {
                id: "order_Rzp001",
                entity: "order",
                amount: 70000,
                currency: "INR",
                receipt: "rcpt_1",
                status: "created",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (urlStr.endsWith("/payments/pay_Test01") && method === "GET") {
        return new Response(
          JSON.stringify({
            id: "pay_Test01",
            entity: "payment",
            amount: 70000,
            currency: "INR",
            status: "authorized",
            order_id: "order_Rzp001",
          }),
          { status: 200 }
        );
      }
      if (urlStr.endsWith("/payments/pay_Test01/capture") && method === "POST") {
        return new Response(
          JSON.stringify({
            id: "pay_Test01",
            entity: "payment",
            amount: 70000,
            currency: "INR",
            status: "captured",
            order_id: "order_Rzp001",
          }),
          { status: 200 }
        );
      }
      if (urlStr.endsWith("/payments/pay_Test01/refund") && method === "POST") {
        return new Response(
          JSON.stringify({
            id: "rfnd_Test01",
            entity: "refund",
            amount: 35000,
            currency: "INR",
            payment_id: "pay_Test01",
            receipt: "rfnd_local1",
            status: "processed",
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          entity: "collection",
          count: 1,
          items: [
            {
              id: "rfnd_Test01",
              entity: "refund",
              amount: 35000,
              currency: "INR",
              payment_id: "pay_Test01",
              status: "processed",
            },
          ],
        }),
        { status: 200 }
      );
    });

    const provider = new HttpRazorpayProvider({
      keyId: "rzp_test_ProviderKey1",
      getKeySecret: () => keySecret,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const order = await provider.createOrder({
      amountPaise: 70000,
      currency: "INR",
      receipt: "rcpt_1",
      notes: { appointmentId: "appt-1" },
    });
    expect(order.id).toBe("order_Rzp001");
    const sentCreateBody = JSON.parse(calls[0]!.body!) as Record<string, unknown>;
    expect(sentCreateBody).toEqual({
      amount: 70000,
      currency: "INR",
      receipt: "rcpt_1",
      partial_payment: false,
      notes: { appointmentId: "appt-1" },
    });
    expect(sentCreateBody).not.toHaveProperty("payment");
    expect(sentCreateBody).not.toHaveProperty("payment_capture");
    expect(sentCreateBody).not.toHaveProperty("capture_options");

    const foundByReceipt = await provider.findOrdersByReceipt("rcpt_1");
    expect(foundByReceipt[0]?.id).toBe("order_Rzp001");

    const fetched = await provider.fetchPayment("pay_Test01");
    expect(fetched.status).toBe("authorized");

    const captured = await provider.capturePayment({
      paymentId: "pay_Test01",
      amountPaise: 70000,
      currency: "INR",
    });
    expect(captured.status).toBe("captured");

    const refunded = await provider.refundPayment({
      paymentId: "pay_Test01",
      amountPaise: 35000,
      idempotencyKey: "rfnd_local_idem_001",
      receipt: "rfnd_local1",
    });
    expect(refunded.id).toBe("rfnd_Test01");
    expect(calls[4]!.headers["X-Refund-Idempotency"]).toBe("rfnd_local_idem_001");

    const refundsList = await provider.fetchPaymentRefunds("pay_Test01");
    expect(refundsList).toHaveLength(1);

    // Rejects short idempotency key locally before HTTP call
    await expect(
      provider.refundPayment({
        paymentId: "pay_Test01",
        amountPaise: 10000,
        idempotencyKey: "short",
        receipt: "rfnd_short",
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    // Upstream errors (4xx, 5xx, malformed, timeout) must never leak secret or auth headers
    const basicHeader = Buffer.from(`rzp_test_ProviderKey1:${keySecret}`, "utf8").toString(
      "base64"
    );
    const errProvider = (mockFn: typeof fetch) =>
      new HttpRazorpayProvider({
        keyId: "rzp_test_ProviderKey1",
        getKeySecret: () => keySecret,
        fetchFn: mockFn,
      });

    const err400 = await errProvider(
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ error: { code: "BAD_REQUEST_ERROR", description: "Bad order" } }),
            { status: 400 }
          )
      ) as unknown as typeof fetch
    )
      .fetchPayment("pay_Bad01")
      .catch((e: unknown) => e as Error & { retryable?: boolean });
    expect(err400.retryable).toBe(false);
    expect(err400.message).not.toContain(keySecret);
    expect(err400.message).not.toContain(basicHeader);

    const err500 = await errProvider(
      vi.fn(async () => new Response("<html>502</html>", { status: 502 })) as unknown as typeof fetch
    )
      .fetchPayment("pay_Down01")
      .catch((e: unknown) => e as Error & { retryable?: boolean });
    expect(err500.retryable).toBe(true);
    expect(err500.message).not.toContain(keySecret);

    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    const errTimeout = await errProvider(
      vi.fn(async () => {
        throw abortErr;
      }) as unknown as typeof fetch
    )
      .createOrder({ amountPaise: 50000, currency: "INR", receipt: "rcpt_timeout" })
      .catch((e: unknown) => e as Error & { timedOut?: boolean; httpStatus?: number });
    expect(errTimeout.timedOut).toBe(true);
    expect(errTimeout.httpStatus).toBe(504);
    expect(errTimeout.message).not.toContain(keySecret);

    const malformed = errProvider(
      vi.fn(async () => new Response(JSON.stringify({ unexpected: true }), { status: 200 })) as unknown as typeof fetch
    );
    await expect(malformed.fetchPayment("pay_Malformed1")).rejects.toMatchObject({
      httpStatus: 502,
      retryable: false,
    });
  });
});
