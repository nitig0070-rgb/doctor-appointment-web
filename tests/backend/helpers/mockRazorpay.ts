import {
  RazorpayUpstreamError,
  standardRazorpayOrderRequestSchema,
  type RazorpayOrderDto,
  type RazorpayPaymentDto,
  type RazorpayProvider,
  type RazorpayRefundDto,
} from "../../../backend/src/providers/razorpayProvider.js";

export class InMemoryRazorpayTestHarness implements RazorpayProvider {
  public readonly keyId: string;
  public readonly ordersById = new Map<string, RazorpayOrderDto>();
  public readonly ordersByReceipt = new Map<string, RazorpayOrderDto>();
  public readonly paymentsById = new Map<string, RazorpayPaymentDto>();
  public readonly refundsByPaymentId = new Map<string, RazorpayRefundDto[]>();
  public readonly refundsByIdempotency = new Map<
    string,
    { payloadKey: string; refund: RazorpayRefundDto }
  >();

  public createOrderCallCount = 0;
  public refundCallCount = 0;
  public captureCallCount = 0;
  public receiptLookupCount = 0;

  public nextCreateOrderFault:
    | "TIMEOUT_BEFORE_CREATE"
    | "TIMEOUT_AFTER_CREATE"
    | "HARD_4XX"
    | null = null;
  public nextRefundFault:
    | "TIMEOUT_AFTER_REMOTE_ACCEPTANCE"
    | "RETURN_PENDING"
    | "HARD_4XX"
    | null = null;
  public captureShouldLeaveAuthorized = false;

  private seq = 1;

  constructor(keyId = "rzp_test_mock_harness_01") {
    this.keyId = keyId;
  }

  seedPayment(dto: RazorpayPaymentDto): void {
    this.paymentsById.set(dto.id, dto);
  }

  async createOrder(input: {
    amountPaise: number;
    currency: "INR";
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<RazorpayOrderDto> {
    standardRazorpayOrderRequestSchema.parse({
      amount: input.amountPaise,
      currency: input.currency,
      receipt: input.receipt,
      partial_payment: false,
      ...(input.notes ? { notes: input.notes } : {}),
    });

    this.createOrderCallCount += 1;

    if (this.nextCreateOrderFault === "TIMEOUT_BEFORE_CREATE") {
      this.nextCreateOrderFault = null;
      throw new RazorpayUpstreamError({
        message: "Gateway timed out before creating order",
        httpStatus: 504,
        retryable: true,
        timedOut: true,
      });
    }

    if (this.nextCreateOrderFault === "HARD_4XX") {
      this.nextCreateOrderFault = null;
      throw new RazorpayUpstreamError({
        message: "Invalid order parameters",
        httpStatus: 400,
        retryable: false,
      });
    }

    const id = `order_rzp_${String(this.seq++).padStart(4, "0")}`;
    const order: RazorpayOrderDto = {
      id,
      entity: "order",
      amount: input.amountPaise,
      amount_paid: 0,
      amount_due: input.amountPaise,
      currency: input.currency,
      receipt: input.receipt,
      status: "created",
      attempts: 0,
    };
    this.ordersById.set(id, order);
    this.ordersByReceipt.set(input.receipt, order);

    if (this.nextCreateOrderFault === "TIMEOUT_AFTER_CREATE") {
      this.nextCreateOrderFault = null;
      throw new RazorpayUpstreamError({
        message: "Gateway timed out after creating order",
        httpStatus: 504,
        retryable: true,
        timedOut: true,
      });
    }

    return structuredClone(order);
  }

  async findOrdersByReceipt(receipt: string): Promise<RazorpayOrderDto[]> {
    this.receiptLookupCount += 1;
    const found = this.ordersByReceipt.get(receipt);
    return found ? [structuredClone(found)] : [];
  }

  async fetchPayment(paymentId: string): Promise<RazorpayPaymentDto> {
    const found = this.paymentsById.get(paymentId);
    if (!found) {
      throw new RazorpayUpstreamError({
        message: "Payment not found",
        httpStatus: 404,
        retryable: false,
      });
    }
    return structuredClone(found);
  }

  async capturePayment(input: {
    paymentId: string;
    amountPaise: number;
    currency: "INR";
  }): Promise<RazorpayPaymentDto> {
    this.captureCallCount += 1;
    const found = this.paymentsById.get(input.paymentId);
    if (!found) {
      throw new RazorpayUpstreamError({
        message: "Payment not found",
        httpStatus: 404,
        retryable: false,
      });
    }
    if (found.status === "captured") {
      throw new RazorpayUpstreamError({
        message: "This payment has already been captured",
        httpStatus: 400,
        retryable: false,
      });
    }
    if (this.captureShouldLeaveAuthorized) {
      return structuredClone(found);
    }
    const updated: RazorpayPaymentDto = {
      ...found,
      status: "captured",
      captured: true,
    };
    this.paymentsById.set(input.paymentId, updated);
    return structuredClone(updated);
  }

  async refundPayment(input: {
    paymentId: string;
    amountPaise: number;
    idempotencyKey: string;
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<RazorpayRefundDto> {
    this.refundCallCount += 1;

    if (this.nextRefundFault === "HARD_4XX") {
      this.nextRefundFault = null;
      throw new RazorpayUpstreamError({
        message: "Refund rejected by bank",
        httpStatus: 400,
        retryable: false,
      });
    }

    const payloadKey = JSON.stringify({
      paymentId: input.paymentId,
      amount: input.amountPaise,
      receipt: input.receipt,
      notes: input.notes ?? {},
    });

    const existing = this.refundsByIdempotency.get(input.idempotencyKey);
    if (existing) {
      if (existing.payloadKey !== payloadKey) {
        throw new RazorpayUpstreamError({
          message: "X-Refund-Idempotency key reused with different payload",
          httpStatus: 400,
          retryable: false,
        });
      }
      return structuredClone(existing.refund);
    }

    const refund: RazorpayRefundDto = {
      id: `rfnd_rzp_${String(this.seq++).padStart(4, "0")}`,
      entity: "refund",
      amount: input.amountPaise,
      currency: "INR",
      payment_id: input.paymentId,
      receipt: input.receipt,
      status: this.nextRefundFault === "RETURN_PENDING" ? "pending" : "processed",
    };

    const list = this.refundsByPaymentId.get(input.paymentId) ?? [];
    list.push(refund);
    this.refundsByPaymentId.set(input.paymentId, list);
    this.refundsByIdempotency.set(input.idempotencyKey, { payloadKey, refund });

    if (this.nextRefundFault === "RETURN_PENDING") {
      this.nextRefundFault = null;
      return structuredClone(refund);
    }

    if (this.nextRefundFault === "TIMEOUT_AFTER_REMOTE_ACCEPTANCE") {
      this.nextRefundFault = null;
      throw new RazorpayUpstreamError({
        message: "Gateway timeout after remote refund acceptance",
        httpStatus: 504,
        retryable: true,
        timedOut: true,
      });
    }

    return structuredClone(refund);
  }

  async fetchPaymentRefunds(paymentId: string): Promise<RazorpayRefundDto[]> {
    return structuredClone(this.refundsByPaymentId.get(paymentId) ?? []);
  }
}
