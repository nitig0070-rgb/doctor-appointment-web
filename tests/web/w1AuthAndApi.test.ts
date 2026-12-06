import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApiClientError, createWebApiClient } from "../../lib/api/client";
import {
  AUTH_SESSION_STORAGE_KEY,
  AuthSessionManager,
  type StorageLike,
} from "../../lib/auth/session";
import { loadWebEnv, resolveApiUrl } from "../../lib/config/env";
import { createAuthApi } from "../../features/auth/services/authApi";

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Stage W1 — Web Env, Session, Auth Flows & Typed API Client", () => {
  it("validates public Web env config and blocks insecure remote http URLs or credentials", () => {
    const devEnv = loadWebEnv({
      apiBaseUrl: "http://localhost:3001///",
      wsEndpoint: "ws://127.0.0.1:4001/",
    });
    assert.equal(devEnv.apiBaseUrl, "http://localhost:3001");
    assert.equal(devEnv.wsEndpoint, "ws://127.0.0.1:4001");
    assert.equal(
      resolveApiUrl(devEnv.apiBaseUrl, "notifications/unread-count"),
      "http://localhost:3001/notifications/unread-count"
    );

    const prodEnv = loadWebEnv({
      apiBaseUrl: "https://api.example.com/prod/",
      wsEndpoint: "wss://ws.example.com/prod/",
    });
    assert.equal(prodEnv.apiBaseUrl, "https://api.example.com/prod");
    assert.equal(prodEnv.wsEndpoint, "wss://ws.example.com/prod");

    assert.throws(() => loadWebEnv({ apiBaseUrl: "" }), /Missing NEXT_PUBLIC_API_BASE_URL/);
    assert.throws(
      () => loadWebEnv({ apiBaseUrl: "http://api.example.com" }),
      /must use https/
    );
    assert.throws(
      () => loadWebEnv({ apiBaseUrl: "https://user:pass@api.example.com" }),
      /credentials/
    );
    assert.throws(
      () => loadWebEnv({ apiBaseUrl: "https://api.example.com", wsEndpoint: "ws://ws.example.com" }),
      /must use wss/
    );
  });

  it("executes OTP registration + login flows, enforces /me as role authority, and never stores passwords or OTPs", async () => {
    const storage = createMemoryStorage();
    const now = 1_700_000_000_000;
    const sessionManager = new AuthSessionManager({ storage, nowMs: () => now });
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown>; auth?: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const parsedBody =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      calls.push({ url, method, body: parsedBody, auth: headers.Authorization });

      if (url.endsWith("/auth/register")) {
        return jsonResponse(
          { status: "CONFIRMATION_REQUIRED", email: "p***@example.com", message: "Sent" },
          201
        );
      }
      if (url.endsWith("/auth/register/confirm")) {
        return jsonResponse({ confirmed: true, role: "PATIENT", nextStep: "LOGIN_WITH_OTP" });
      }
      if (url.endsWith("/auth/register/resend")) {
        return jsonResponse({ cooldownSeconds: 60, message: "Resent" });
      }
      if (url.endsWith("/auth/otp/request")) {
        return jsonResponse({
          challengeId: "11111111-1111-4111-8111-111111111111",
          expiresInSeconds: 300,
          cooldownSeconds: 60,
          message: "Sent",
        });
      }
      if (url.endsWith("/auth/otp/verify")) {
        return jsonResponse({
          accessToken: "acc-token-1",
          idToken: "id-token-1",
          refreshToken: "ref-token-1",
          expiresIn: 3600,
          // Simulate mismatched/tampered login snapshot to verify /me overrides it authoritatively
          user: {
            userId: "usr-1",
            email: "patient@example.com",
            name: "Patient One",
            role: "ADMIN",
          },
        });
      }
      if (url.endsWith("/me")) {
        return jsonResponse({
          userId: "usr-1",
          email: "patient@example.com",
          name: "Patient One",
          role: "PATIENT",
          emailVerified: true,
          approvalStatus: "ACTIVE",
        });
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Unknown route" } }, 404);
    };

    const apiClient = createWebApiClient({
      apiBaseUrl: "https://api.example.com/prod",
      sessionManager,
      fetchImpl: mockFetch,
    });
    const authApi = createAuthApi({ apiClient, sessionManager });

    const reg = await authApi.register({ name: "  Patient One ", email: "PATIENT@Example.com " });
    assert.equal(reg.status, "CONFIRMATION_REQUIRED");
    assert.deepEqual(calls[0]!.body, { name: "Patient One", email: "patient@example.com" });
    assert.equal("role" in calls[0]!.body!, false);

    const conf = await authApi.confirmRegistration({ email: "patient@example.com", code: "123456" });
    assert.equal(conf.confirmed, true);

    const resend = await authApi.resendRegistrationCode({ email: "patient@example.com" });
    assert.equal(resend.cooldownSeconds, 60);

    const reqOtp = await authApi.requestLoginOtp({ email: "patient@example.com" });
    assert.equal(reqOtp.challengeId, "11111111-1111-4111-8111-111111111111");

    const loginRes = await authApi.verifyLoginOtp({
      challengeId: reqOtp.challengeId,
      email: "patient@example.com",
      otp: "654321",
    });

    // Authoritative role from /me overrides tampered user role cleanly
    assert.equal(loginRes.profile.role, "PATIENT");
    assert.equal(sessionManager.getAuthoritativeProfile()?.role, "PATIENT");
    assert.equal(calls.at(-1)?.url, "https://api.example.com/prod/me");
    assert.equal(calls.at(-1)?.auth, "Bearer acc-token-1");

    // Verify stored session contains tokens without OTP or password fields
    const rawStored = storage.getItem(AUTH_SESSION_STORAGE_KEY);
    assert.ok(rawStored);
    assert.equal(rawStored.includes("654321"), false);
    assert.equal(rawStored.includes("password"), false);

    // Tamper sessionStorage role locally -> hydrateSession re-verifies via /me
    const parsed = JSON.parse(rawStored) as { userHint: { role: string } };
    parsed.userHint.role = "ADMIN";
    storage.setItem(AUTH_SESSION_STORAGE_KEY, JSON.stringify(parsed));

    const reloadedManager = new AuthSessionManager({ storage, nowMs: () => now });
    const reloadedClient = createWebApiClient({
      apiBaseUrl: "https://api.example.com/prod",
      sessionManager: reloadedManager,
      fetchImpl: mockFetch,
    });
    const reloadedAuth = createAuthApi({ apiClient: reloadedClient, sessionManager: reloadedManager });
    const hydrated = await reloadedAuth.hydrateSession();
    assert.equal(hydrated?.role, "PATIENT");

    // Safe logout clears both memory & sessionStorage
    reloadedAuth.logout();
    assert.equal(reloadedManager.hasStoredSession(), false);
    assert.equal(reloadedManager.getAuthoritativeProfile(), null);
    assert.equal(storage.getItem(AUTH_SESSION_STORAGE_KEY), null);
  });

  it("coalesces concurrent near-expiry refreshes into a single /auth/refresh call and preserves refreshToken", async () => {
    const storage = createMemoryStorage();
    const now = 1_700_000_000_000;
    const sessionManager = new AuthSessionManager({ storage, nowMs: () => now });
    sessionManager.setLoginSession({
      accessToken: "expiring-access",
      idToken: "expiring-id",
      refreshToken: "sticky-refresh-token",
      expiresIn: 60, // already inside 60s skew window
      user: { userId: "u1", email: "u1@example.com", name: "User One", role: "PATIENT" },
    });

    let refreshCount = 0;
    let protectedCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/auth/refresh")) {
        refreshCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        const body = JSON.parse(String(init?.body)) as { refreshToken: string };
        assert.equal(body.refreshToken, "sticky-refresh-token");
        return jsonResponse({
          accessToken: "fresh-access-2",
          idToken: "fresh-id-2",
          expiresIn: 3600,
        });
      }
      if (url.includes("/notifications")) {
        protectedCount += 1;
        const headers = init?.headers as Record<string, string>;
        assert.equal(headers.Authorization, "Bearer fresh-access-2");
        return jsonResponse({ items: [], unreadCount: 0 });
      }
      return jsonResponse({}, 404);
    };

    const apiClient = createWebApiClient({
      apiBaseUrl: "https://api.example.com/prod",
      sessionManager,
      fetchImpl: mockFetch,
    });

    await Promise.all([
      apiClient.get("/notifications"),
      apiClient.get("/notifications"),
      apiClient.get("/notifications"),
      apiClient.get("/notifications"),
      apiClient.get("/notifications"),
    ]);

    assert.equal(refreshCount, 1);
    assert.equal(protectedCount, 5);
    const persisted = JSON.parse(storage.getItem(AUTH_SESSION_STORAGE_KEY)!) as {
      refreshToken: string;
      accessToken: string;
    };
    assert.equal(persisted.refreshToken, "sticky-refresh-token");
    assert.equal(persisted.accessToken, "fresh-access-2");
  });

  it("handles 401 with single-flight refresh + single retry and stops infinite refresh loops on second 401", async () => {
    const storage = createMemoryStorage();
    const sessionManager = new AuthSessionManager({ storage, nowMs: () => 1_700_000_000_000 });
    sessionManager.setLoginSession({
      accessToken: "stale-access",
      idToken: "stale-id",
      refreshToken: "refresh-tok",
      expiresIn: 3600,
      user: { userId: "u1", email: "u1@example.com", name: "User One", role: "DOCTOR" },
    });

    let refreshCalls = 0;
    let endpointCalls = 0;
    let alwaysFail401 = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/auth/refresh")) {
        refreshCalls += 1;
        return jsonResponse({
          accessToken: `rotated-${refreshCalls}`,
          idToken: `id-${refreshCalls}`,
          expiresIn: 3600,
        });
      }
      endpointCalls += 1;
      const auth = (init?.headers as Record<string, string>).Authorization;
      if (alwaysFail401 || auth === "Bearer stale-access") {
        return jsonResponse(
          { error: { code: "UNAUTHORIZED", message: "Token expired", requestId: "req-401" } },
          401
        );
      }
      return jsonResponse({ ok: true });
    };

    const apiClient = createWebApiClient({
      apiBaseUrl: "https://api.example.com/prod",
      sessionManager,
      fetchImpl: mockFetch,
    });

    // Two concurrent requests hit 401 -> 1 refresh -> 1 retry each -> 200
    const results = await Promise.all([
      apiClient.get<{ ok: boolean }>("/appointments"),
      apiClient.get<{ ok: boolean }>("/notifications/unread-count"),
    ]);
    assert.equal(results[0].ok, true);
    assert.equal(results[1].ok, true);
    assert.equal(refreshCalls, 1);
    assert.equal(endpointCalls, 4);

    // If retry ALSO returns 401, must NOT trigger infinite refresh loops; clears session cleanly
    alwaysFail401 = true;
    await assert.rejects(
      () => apiClient.get("/appointments"),
      (err: unknown) => err instanceof ApiClientError && err.status === 401
    );
    assert.equal(refreshCalls, 2);
    assert.equal(sessionManager.hasStoredSession(), false);
  });

  it("clears expired session when /auth/refresh fails and blocks protected calls without a session", async () => {
    const storage = createMemoryStorage();
    const sessionManager = new AuthSessionManager({ storage, nowMs: () => 1_700_000_000_000 });
    const endedEvents: Array<string | undefined> = [];
    sessionManager.subscribe((e) => {
      if (!e.session) endedEvents.push(e.endReason);
    });

    let networkCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      networkCalls += 1;
      if (String(input).endsWith("/auth/refresh")) {
        return jsonResponse(
          { error: { code: "UNAUTHORIZED", message: "Invalid or expired refresh token" } },
          401
        );
      }
      return jsonResponse({ error: { code: "UNAUTHORIZED", message: "Expired" } }, 401);
    };

    const apiClient = createWebApiClient({
      apiBaseUrl: "https://api.example.com/prod",
      sessionManager,
      fetchImpl: mockFetch,
    });

    // Without session -> immediate 401, zero network calls issued for protected resource
    await assert.rejects(
      () => apiClient.get("/appointments"),
      (err: unknown) => err instanceof ApiClientError && err.status === 401
    );
    assert.equal(networkCalls, 0);

    // With session whose refresh fails -> clears session & emits 'expired'
    sessionManager.setLoginSession({
      accessToken: "bad-access",
      idToken: "bad-id",
      refreshToken: "revoked-refresh",
      expiresIn: 3600,
      user: { userId: "u1", email: "u1@example.com", name: "User One", role: "PATIENT" },
    });

    await assert.rejects(
      () => apiClient.get("/appointments"),
      (err: unknown) => err instanceof ApiClientError && err.status === 401
    );
    assert.equal(sessionManager.hasStoredSession(), false);
    assert.equal(storage.getItem(AUTH_SESSION_STORAGE_KEY), null);
    assert.ok(endedEvents.includes("expired"));
  });

  it("forwards Idempotency-Key, validates bad keys, and classifies API/network/timeout errors", async () => {
    const storage = createMemoryStorage();
    const sessionManager = new AuthSessionManager({ storage, nowMs: () => 1_700_000_000_000 });
    sessionManager.setLoginSession({
      accessToken: "valid-access",
      idToken: "valid-id",
      refreshToken: "valid-refresh",
      expiresIn: 3600,
      user: { userId: "u1", email: "u1@example.com", name: "User One", role: "PATIENT" },
    });

    let mode: "ok" | "rate_limit" | "network" | "timeout" = "ok";
    let seenHeaders: Record<string, string> = {};

    const mockFetch: typeof fetch = async (_input, init) => {
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      if (mode === "rate_limit") {
        return jsonResponse(
          {
            error: {
              code: "TOO_MANY_REQUESTS",
              message: "Rate limit exceeded",
              details: { retryAfterSeconds: 45 },
              requestId: "req-429",
            },
          },
          429
        );
      }
      if (mode === "network") {
        throw new Error("ECONNREFUSED");
      }
      if (mode === "timeout") {
        return await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("Aborted"));
          });
        });
      }
      return jsonResponse({ appointment: { appointmentId: "appt-1" }, replayed: false }, 201);
    };

    const apiClient = createWebApiClient({
      apiBaseUrl: "https://api.example.com/prod",
      sessionManager,
      fetchImpl: mockFetch,
      timeoutMs: 30,
    });

    await apiClient.post(
      "/appointments",
      { doctorId: "doc-1", date: "2026-12-12", startTime: "10:00", reason: "Checkup" },
      { idempotencyKey: "op_12345678-abcd" }
    );
    assert.equal(seenHeaders["Idempotency-Key"], "op_12345678-abcd");
    assert.equal(seenHeaders["Authorization"], "Bearer valid-access");

    await assert.rejects(
      () => apiClient.post("/appointments", {}, { idempotencyKey: "bad key!" }),
      (err: unknown) => err instanceof ApiClientError && err.status === 400
    );

    mode = "rate_limit";
    await assert.rejects(
      () => apiClient.get("/notifications"),
      (err: unknown) =>
        err instanceof ApiClientError &&
        err.status === 429 &&
        err.code === "TOO_MANY_REQUESTS" &&
        err.details?.retryAfterSeconds === 45 &&
        err.requestId === "req-429"
    );

    mode = "network";
    await assert.rejects(
      () => apiClient.get("/notifications"),
      (err: unknown) =>
        err instanceof ApiClientError && err.code === "NETWORK_ERROR" && err.isNetworkError === true
    );

    mode = "timeout";
    await assert.rejects(
      () => apiClient.get("/notifications"),
      (err: unknown) =>
        err instanceof ApiClientError && err.code === "TIMEOUT" && err.isTimeout === true
    );
  });

  it("prevents an in-flight /auth/refresh from resurrecting a session after logout", async () => {
    const storage = createMemoryStorage();
    const sessionManager = new AuthSessionManager({ storage, nowMs: () => 1_700_000_000_000 });
    sessionManager.setLoginSession({
      accessToken: "expiring-access",
      idToken: "expiring-id",
      refreshToken: "refresh-token-1",
      expiresIn: 60, // expiring soon
      user: { userId: "u1", email: "u1@example.com", name: "User One", role: "PATIENT" },
    });

    let resolveRefresh!: (res: Response) => void;
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith("/auth/refresh")) {
        return await new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return jsonResponse({ ok: true });
    };

    const apiClient = createWebApiClient({
      apiBaseUrl: "https://api.example.com/prod",
      sessionManager,
      fetchImpl: mockFetch,
    });

    const pendingCall = apiClient.get("/appointments").catch((err: unknown) => err);
    await new Promise((r) => setTimeout(r, 10));

    // User logs out while /auth/refresh is still pending on the network
    sessionManager.clearSession("manual");
    assert.equal(sessionManager.hasStoredSession(), false);

    // Refresh now finishes late -> must NOT restore tokens or write sessionStorage
    resolveRefresh(
      jsonResponse({ accessToken: "zombie-token", idToken: "zombie-id", expiresIn: 3600 })
    );
    const err = await pendingCall;
    assert.ok(err instanceof ApiClientError && err.status === 401);
    assert.equal(sessionManager.hasStoredSession(), false);
    assert.equal(storage.getItem(AUTH_SESSION_STORAGE_KEY), null);
  });
});
