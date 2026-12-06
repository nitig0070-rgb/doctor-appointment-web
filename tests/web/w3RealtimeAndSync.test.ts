import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApiClientError, createWebApiClient } from "../../lib/api/client";
import { AuthSessionManager, type StorageLike } from "../../lib/auth/session";
import {
  computeReconnectDelayMs,
  parseWsInboundFrame,
  RealtimeWsClient,
  WS_HEARTBEAT_INTERVAL_MS,
  WS_RECONNECT_DELAYS_MS,
  type WebSocketLike,
} from "../../lib/realtime/wsClient";
import type {
  SanitizedNotificationView,
  WsConnectionState,
  WsInboundFrame,
} from "../../lib/types/api";
import {
  createNotificationsApi,
  mergeNotificationItems,
} from "../../features/notifications/services/notificationsApi";

function createMemoryStorage(): StorageLike {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

function createFakeTimerHarness() {
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();

  return {
    timers,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number);
    },
    runMatching(ms: number) {
      for (const [id, entry] of Array.from(timers.entries())) {
        if (entry.ms === ms) {
          timers.delete(id);
          entry.fn();
          return true;
        }
      }
      return false;
    },
    runNext() {
      const first = timers.entries().next();
      if (first.done) return null;
      const [id, entry] = first.value;
      timers.delete(id);
      entry.fn();
      return entry.ms;
    },
  };
}

class FakeWebSocket implements WebSocketLike {
  public readyState = 0;
  public onopen: ((event: unknown) => void) | null = null;
  public onmessage: ((event: { data: unknown }) => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  public sent: string[] = [];
  public closed = false;

  constructor(public readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  triggerOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  triggerMessage(data: unknown): void {
    this.onmessage?.({ data });
  }

  triggerClose(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

describe("Stage W3 — Real-Time WebSocket Client, Ticket Exchange, Backoff & Delta Sync", () => {
  it("exchanges a fresh single-use ticket before opening wss:// with ?ticket= only and parses inbound frames", async () => {
    const timers = createFakeTimerHarness();
    const sockets: FakeWebSocket[] = [];
    const states: WsConnectionState[] = [];
    const frames: WsInboundFrame[] = [];
    const openEvents: Array<{ isReconnect: boolean }> = [];
    let ticketSeq = 0;

    const client = new RealtimeWsClient({
      issueTicket: async () => {
        ticketSeq += 1;
        return {
          ticket: `opaque_single_use_ticket_${ticketSeq}_aaaaaaaaaaaaaaaa`,
          expiresInSeconds: 30,
          wsEndpoint: "wss://ws.clinic.example/prod",
        };
      },
      createWebSocket: (url) => {
        const sock = new FakeWebSocket(url);
        sockets.push(sock);
        return sock;
      },
      onStateChange: (s) => states.push(s),
      onFrame: (f) => frames.push(f),
      onOpen: (info) => openEvents.push(info),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      random: () => 0,
    });

    await client.connect();
    assert.equal(sockets.length, 1);
    const url = new URL(sockets[0]!.url);
    assert.equal(url.protocol, "wss:");
    assert.equal(
      url.searchParams.get("ticket"),
      "opaque_single_use_ticket_1_aaaaaaaaaaaaaaaa"
    );
    assert.equal(url.searchParams.get("token"), null);
    assert.equal(url.searchParams.get("userId"), null);
    assert.equal(url.searchParams.get("role"), null);

    sockets[0]!.triggerOpen();
    assert.equal(client.getState(), "connected");
    assert.deepEqual(openEvents, [{ isReconnect: false }]);

    // Sends 5-minute heartbeat ping frame
    assert.equal(timers.runMatching(WS_HEARTBEAT_INTERVAL_MS), true);
    assert.equal(sockets[0]!.sent.length, 1);
    assert.deepEqual(JSON.parse(sockets[0]!.sent[0]!), { action: "ping" });

    // Inbound frames: notification.created, entity.updated, pong, malformed ignored
    sockets[0]!.triggerMessage(
      JSON.stringify({
        type: "notification.created",
        notification: {
          notificationId: "ntf-1",
          category: "APPOINTMENT",
          eventType: "APPOINTMENT_CONFIRMED",
          title: "Confirmed",
          message: "Your appointment was confirmed.",
          entityType: "APPOINTMENT",
          entityId: "appt-1",
          appointmentId: "appt-1",
          isRead: false,
          createdAt: "2026-12-06T12:00:00.000Z",
          updatedAt: "2026-12-06T12:00:00.000Z",
        },
        unreadCount: 1,
        entityEvent: {
          entityType: "APPOINTMENT",
          entityId: "appt-1",
          appointmentId: "appt-1",
          appointmentStatus: "CONFIRMED",
        },
        serverTime: "2026-12-06T12:00:00.000Z",
      })
    );
    sockets[0]!.triggerMessage(
      JSON.stringify({
        type: "entity.updated",
        eventType: "PAYMENT_ORDER_CREATED",
        entityEvent: {
          entityType: "PAYMENT",
          entityId: "appt-1",
          appointmentId: "appt-1",
          paymentStatus: "ORDER_CREATED",
        },
        serverTime: "2026-12-06T12:00:05.000Z",
      })
    );
    sockets[0]!.triggerMessage(
      JSON.stringify({ type: "pong", serverTime: "2026-12-06T12:05:00.000Z" })
    );
    sockets[0]!.triggerMessage("not-valid-json");

    assert.equal(frames.length, 3);
    assert.equal(frames[0]?.type, "notification.created");
    assert.equal(frames[1]?.type, "entity.updated");
    assert.equal(frames[2]?.type, "pong");
    assert.equal(parseWsInboundFrame("{}"), null);

    // Unexpected close triggers jittered reconnect and mints a NEW ticket
    sockets[0]!.triggerClose(1006);
    assert.equal(client.getState(), "reconnecting");
    const scheduledDelay = timers.runNext();
    assert.equal(scheduledDelay, 1000);

    // Allow openConnection async promise turn to settle
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(sockets.length, 2);
    assert.equal(
      new URL(sockets[1]!.url).searchParams.get("ticket"),
      "opaque_single_use_ticket_2_aaaaaaaaaaaaaaaa"
    );

    sockets[1]!.triggerOpen();
    assert.deepEqual(openEvents, [{ isReconnect: false }, { isReconnect: true }]);
    assert.ok(states.includes("reconnecting"));

    client.disconnect();
    assert.equal(client.getState(), "disconnected");
    assert.equal(sockets[1]!.closed, true);
  });

  it("applies bounded exponential jittered backoff (1s -> 2s -> 5s -> 15s -> 30s) and stops immediately on 401/403 or missing WS endpoint", async () => {
    const delays = [0, 1, 2, 3, 4, 5].map((attempt) =>
      computeReconnectDelayMs(attempt, () => 0.5)
    );
    assert.deepEqual(
      delays,
      [
        WS_RECONNECT_DELAYS_MS[0] + 250,
        WS_RECONNECT_DELAYS_MS[1] + 250,
        WS_RECONNECT_DELAYS_MS[2] + 250,
        WS_RECONNECT_DELAYS_MS[3] + 250,
        WS_RECONNECT_DELAYS_MS[4] + 250,
        WS_RECONNECT_DELAYS_MS[4] + 250,
      ]
    );

    // Missing/insecure endpoint transitions to fallback_polling without spinning reconnects
    const timers = createFakeTimerHarness();
    const fallbackClient = new RealtimeWsClient({
      issueTicket: async () => ({
        ticket: "ticket_val_1234567890123456789012345",
        expiresInSeconds: 30,
        wsEndpoint: "",
      }),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    await fallbackClient.connect();
    assert.equal(fallbackClient.getState(), "fallback_polling");
    assert.equal(timers.timers.size, 0);

    // 403 account suspension / 401 expiry stops reconnect loop permanently
    const authDeniedClient = new RealtimeWsClient({
      issueTicket: async () => {
        throw new ApiClientError({
          status: 403,
          code: "FORBIDDEN",
          message: "Account suspended",
        });
      },
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    await authDeniedClient.connect();
    assert.equal(authDeniedClient.getState(), "disconnected");
    assert.equal(timers.timers.size, 0);
  });

  it("supports POST /realtime/ws-ticket, GET /notifications?since=..., and idempotent deduplicating notification merges", async () => {
    const sm = new AuthSessionManager({
      storage: createMemoryStorage(),
      nowMs: () => 1_700_000_000_000,
    });
    sm.setLoginSession({
      accessToken: "access-tok",
      idToken: "id-tok",
      refreshToken: "refresh-tok",
      expiresIn: 3600,
      user: {
        userId: "u-1",
        email: "pat@example.com",
        name: "Patient",
        role: "PATIENT",
      },
    });

    const recordedCalls: Array<{ method: string; url: string; body?: string }> = [];
    const apiClient = createWebApiClient({
      apiBaseUrl: "http://localhost:3001",
      sessionManager: sm,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        recordedCalls.push({
          method,
          url,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        if (url.endsWith("/realtime/ws-ticket")) {
          return new Response(
            JSON.stringify({
              ticket: "abc123_ticket_aaaaaaaaaaaaaaaaaaaaaa",
              expiresInSeconds: 30,
              wsEndpoint: "wss://ws.clinic.example/prod",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            items: [],
            unreadCount: 0,
            hasMore: false,
            pageBudgetExhausted: false,
            serverTime: "2026-12-06T12:00:00.000Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    const api = createNotificationsApi(apiClient);
    const ticket = await api.issueWsTicket();
    assert.equal(ticket.expiresInSeconds, 30);
    assert.equal(recordedCalls[0]?.method, "POST");
    assert.ok(recordedCalls[0]?.url.endsWith("/realtime/ws-ticket"));
    assert.equal(recordedCalls[0]?.body, "{}");

    await api.listNotifications({
      limit: 50,
      since: "2026-12-06T11:59:00.000Z",
    });
    assert.ok(
      recordedCalls[1]?.url.includes("since=2026-12-06T11%3A59%3A00.000Z")
    );

    const n1: SanitizedNotificationView = {
      notificationId: "ntf-1",
      category: "APPOINTMENT",
      eventType: "APPOINTMENT_BOOKED",
      title: "Booked",
      message: "Booked",
      entityType: "APPOINTMENT",
      entityId: "a-1",
      appointmentId: "a-1",
      isRead: false,
      createdAt: "2026-12-06T10:00:00.000Z",
      updatedAt: "2026-12-06T10:00:00.000Z",
    };
    const n2: SanitizedNotificationView = {
      ...n1,
      notificationId: "ntf-2",
      title: "Confirmed",
      createdAt: "2026-12-06T10:05:00.000Z",
      updatedAt: "2026-12-06T10:05:00.000Z",
    };
    const merged = mergeNotificationItems([n1], [{ ...n1, isRead: true }, n2]);
    assert.equal(merged.length, 2);
    assert.equal(merged[0]?.notificationId, "ntf-2");
    assert.equal(merged[1]?.isRead, true);
  });
});
