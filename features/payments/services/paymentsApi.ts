import { getDefaultApiClient, type WebApiClient } from "../../../lib/api/client";
import type {
  AppointmentPaymentsResponse,
  CreatePaymentOrderResponse,
  PaymentAttemptView,
  PaymentStatus,
  VerifyPaymentResponse,
} from "../../../lib/types/api";
import { generateIdempotencyKey } from "../../../lib/validation/clinic";

export interface RazorpayCheckoutInstance {
  open(): void;
  on(
    event: "payment.failed",
    handler: (response: {
      error?: { code?: string; description?: string; source?: string };
    }) => void
  ): void;
}

export interface RazorpayCheckoutOptions {
  key: string;
  order_id: string;
  amount: number;
  currency: "INR";
  name: string;
  description: string;
  prefill?: { name?: string; email?: string };
  handler: (response: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
  }) => void;
  modal?: { ondismiss?: () => void };
}

declare global {
  interface Window {
    Razorpay?: new (options: RazorpayCheckoutOptions) => RazorpayCheckoutInstance;
  }
}

let razorpayScriptPromise: Promise<void> | null = null;

export function loadRazorpayCheckoutScript(): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Razorpay checkout is only available in browser"));
  }
  if (window.Razorpay) {
    return Promise.resolve();
  }
  if (razorpayScriptPromise) {
    return razorpayScriptPromise;
  }

  razorpayScriptPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://checkout.razorpay.com/v1/checkout.js"]'
    );
    if (existing) {
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener(
        "error",
        () => {
          razorpayScriptPromise = null;
          reject(new Error("Unable to load Razorpay Checkout script"));
        },
        { once: true }
      );
      return;
    }

    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      razorpayScriptPromise = null;
      reject(new Error("Unable to load Razorpay Checkout script"));
    };
    document.head.appendChild(script);
  });

  return razorpayScriptPromise;
}

export function createPaymentsApi(apiClient?: WebApiClient) {
  const api = apiClient ?? getDefaultApiClient();

  return {
    async listAppointmentPayments(
      appointmentId: string,
      params?: { limit?: number; cursor?: string }
    ): Promise<AppointmentPaymentsResponse> {
      return api.get<AppointmentPaymentsResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/payments`,
        { limit: params?.limit ?? 20, cursor: params?.cursor }
      );
    },

    async createPaymentOrder(
      appointmentId: string,
      idempotencyKey = generateIdempotencyKey("pay-ord")
    ): Promise<CreatePaymentOrderResponse> {
      return api.post<CreatePaymentOrderResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/payments/order`,
        {},
        { idempotencyKey }
      );
    },

    async verifyPayment(
      appointmentId: string,
      input: {
        razorpay_order_id: string;
        razorpay_payment_id: string;
        razorpay_signature: string;
      }
    ): Promise<VerifyPaymentResponse> {
      return api.post<VerifyPaymentResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/payments/verify`,
        input
      );
    },

    async recordClientFailure(
      appointmentId: string,
      input: {
        razorpay_order_id: string;
        razorpay_payment_id?: string;
        errorCode?: string;
        errorDescription?: string;
        errorSource?: string;
      },
      idempotencyKey = generateIdempotencyKey("pay-fail")
    ): Promise<{
      attempt: PaymentAttemptView;
      appointmentPaymentStatus: PaymentStatus;
      replayed: boolean;
    }> {
      return api.post(
        `/appointments/${encodeURIComponent(appointmentId)}/payments/fail`,
        input,
        { idempotencyKey }
      );
    },
  };
}
