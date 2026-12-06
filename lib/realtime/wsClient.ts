import { ApiClientError } from "../api/client";
import { normalizeWsEndpoint } from "../config/env";
import type {
  WsConnectionState,
  WsInboundFrame,
  WsTicketResponse,
} from "../types/api";

export const WS_RECONNECT_DELAYS_MS = [1000, 2000, 5000, 15000, 30000] as const;
export const WS_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
export const WS_MAX_JITTER_MS = 500;

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface RealtimeWsClientOptions {
  issueTicket: () => Promise<WsTicketResponse>;
  fallbackWsEndpoint?: string;
  createWebSocket?: (url: string) => WebSocketLike;
  onFrame?: (frame: WsInboundFrame) => void;
  onStateChange?: (state: WsConnectionState) => void;
  onOpen?: (info: { isReconnect: boolean }) => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  random?: () => number;
}

const WS_READY_STATE_OPEN = 1;

export function parseWsInboundFrame(raw: unknown): WsInboundFrame | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    if (
      parsed.type === "notification.created" &&
      parsed.notification &&
      typeof parsed.notification === "object" &&
      typeof parsed.unreadCount === "number" &&
      parsed.entityEvent &&
      typeof parsed.entityEvent === "object"
    ) {
      return parsed as unknown as WsNotificationCreatedFrameShape;
    }
    if (
      parsed.type === "entity.updated" &&
      typeof parsed.eventType === "string" &&
      parsed.entityEvent &&
      typeof parsed.entityEvent === "object"
    ) {
      return parsed as unknown as WsInboundFrame;
    }
    if (parsed.type === "pong" && typeof parsed.serverTime === "string") {
      return parsed as unknown as WsInboundFrame;
    }
    return null;
  } catch {
    return null;
  }
}

type WsNotificationCreatedFrameShape = Extract<
  WsInboundFrame,
  { type: "notification.created" }
>;

export function computeReconnectDelayMs(
  attempt: number,
  random: () => number = Math.random
): number {
  const index = Math.min(Math.max(0, attempt), WS_RECONNECT_DELAYS_MS.length - 1);
  const base = WS_RECONNECT_DELAYS_MS[index] ?? 30000;
  const jitter = Math.floor(Math.max(0, Math.min(1, random())) * WS_MAX_JITTER_MS);
  return base + jitter;
}

export class RealtimeWsClient {
  private readonly issueTicket: () => Promise<WsTicketResponse>;
  private readonly fallbackWsEndpoint?: string;
  private readonly createWebSocket: (url: string) => WebSocketLike;
  private readonly onFrame?: (frame: WsInboundFrame) => void;
  private readonly onStateChange?: (state: WsConnectionState) => void;
  private readonly onOpen?: (info: { isReconnect: boolean }) => void;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (id: ReturnType<typeof setTimeout>) => void;
  private readonly random: () => number;

  private state: WsConnectionState = "disconnected";
  private socket: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private active = false;
  private hasConnectedOnce = false;
  private reconnectAttempt = 0;
  private connectionSeq = 0;

  constructor(options: RealtimeWsClientOptions) {
    this.issueTicket = options.issueTicket;
    this.fallbackWsEndpoint = options.fallbackWsEndpoint;
    this.createWebSocket =
      options.createWebSocket ??
      ((url: string) => new globalThis.WebSocket(url) as unknown as WebSocketLike);
    this.onFrame = options.onFrame;
    this.onStateChange = options.onStateChange;
    this.onOpen = options.onOpen;
    this.setTimer = options.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((id) => globalThis.clearTimeout(id));
    this.random = options.random ?? (() => Math.random());
  }

  getState(): WsConnectionState {
    return this.state;
  }

  private setState(next: WsConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.onStateChange?.(next);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      this.clearTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      this.clearTimer(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private closeCurrentSocket(): void {
    if (!this.socket) return;
    const sock = this.socket;
    this.socket = null;
    sock.onopen = null;
    sock.onmessage = null;
    sock.onerror = null;
    sock.onclose = null;
    try {
      sock.close(1000, "Client closing");
    } catch {
      // Ignore socket close error during teardown
    }
  }

  private scheduleHeartbeat(seq: number): void {
    if (this.heartbeatTimer !== null) {
      this.clearTimer(this.heartbeatTimer);
    }
    this.heartbeatTimer = this.setTimer(() => {
      if (!this.active || this.connectionSeq !== seq) return;
      if (this.socket && this.socket.readyState === WS_READY_STATE_OPEN) {
        try {
          this.socket.send(JSON.stringify({ action: "ping" }));
        } catch {
          // Close handler will manage reconnect if socket broke
        }
      }
      this.scheduleHeartbeat(seq);
    }, WS_HEARTBEAT_INTERVAL_MS);
  }

  private scheduleReconnect(seq: number): void {
    if (!this.active || this.connectionSeq !== seq) return;
    if (this.reconnectTimer !== null) {
      this.clearTimer(this.reconnectTimer);
    }
    const delayMs = computeReconnectDelayMs(this.reconnectAttempt, this.random);
    this.reconnectAttempt += 1;
    this.setState("reconnecting");
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null;
      if (!this.active || this.connectionSeq !== seq) return;
      void this.openConnection();
    }, delayMs);
  }

  async connect(): Promise<void> {
    if (this.active && (this.state === "connected" || this.state === "connecting")) {
      return;
    }
    this.active = true;
    this.reconnectAttempt = 0;
    await this.openConnection();
  }

  async reconnectNow(): Promise<void> {
    if (!this.active) {
      await this.connect();
      return;
    }
    if (this.state === "connected" || this.state === "connecting") {
      return;
    }
    this.reconnectAttempt = 0;
    await this.openConnection();
  }

  disconnect(): void {
    this.active = false;
    this.connectionSeq += 1;
    this.hasConnectedOnce = false;
    this.reconnectAttempt = 0;
    this.clearTimers();
    this.closeCurrentSocket();
    this.setState("disconnected");
  }

  private async openConnection(): Promise<void> {
    const seq = ++this.connectionSeq;
    this.clearTimers();
    this.closeCurrentSocket();
    this.setState("connecting");

    let ticketRes: WsTicketResponse;
    try {
      ticketRes = await this.issueTicket();
    } catch (err) {
      if (!this.active || this.connectionSeq !== seq) return;
      if (
        err instanceof ApiClientError &&
        (err.status === 401 || err.status === 403)
      ) {
        // Unauthorized / suspended / expired session stops reconnect loop immediately.
        this.active = false;
        this.setState("disconnected");
        return;
      }
      this.scheduleReconnect(seq);
      return;
    }

    if (!this.active || this.connectionSeq !== seq) return;

    let endpoint: string | undefined;
    try {
      endpoint = normalizeWsEndpoint(
        ticketRes.wsEndpoint?.trim() || this.fallbackWsEndpoint
      );
    } catch {
      endpoint = undefined;
    }

    if (!endpoint || !ticketRes.ticket?.trim()) {
      // Fall back cleanly to controlled 25s visibility polling when WS endpoint is absent.
      this.setState("fallback_polling");
      return;
    }

    const separator = endpoint.includes("?") ? "&" : "?";
    const connectUrl = `${endpoint}${separator}ticket=${encodeURIComponent(ticketRes.ticket.trim())}`;

    let sock: WebSocketLike;
    try {
      sock = this.createWebSocket(connectUrl);
    } catch {
      this.scheduleReconnect(seq);
      return;
    }

    if (!this.active || this.connectionSeq !== seq) {
      try {
        sock.close(1000, "Superseded");
      } catch {
        // ignore
      }
      return;
    }

    this.socket = sock;

    sock.onopen = () => {
      if (!this.active || this.connectionSeq !== seq) return;
      const isReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.reconnectAttempt = 0;
      this.setState("connected");
      this.scheduleHeartbeat(seq);
      this.onOpen?.({ isReconnect });
    };

    sock.onmessage = (event) => {
      if (!this.active || this.connectionSeq !== seq) return;
      const frame = parseWsInboundFrame(event.data);
      if (frame) {
        this.onFrame?.(frame);
      }
    };

    sock.onerror = () => {
      // Browser fires onclose right after onerror; let onclose handle reconnect cleanly.
    };

    sock.onclose = () => {
      if (this.connectionSeq !== seq) return;
      this.socket = null;
      this.clearTimers();
      if (!this.active) {
        this.setState("disconnected");
        return;
      }
      this.scheduleReconnect(seq);
    };
  }
}
