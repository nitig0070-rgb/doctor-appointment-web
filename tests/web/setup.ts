import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { getDefaultSessionManager } from "../../lib/auth/session";

process.env.NEXT_PUBLIC_API_BASE_URL ??= "http://localhost:3001";
process.env.NEXT_PUBLIC_WS_ENDPOINT ??= "ws://127.0.0.1:4001";

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  getDefaultSessionManager().clearSession("manual");
  delete (window as { Razorpay?: unknown }).Razorpay;
});
