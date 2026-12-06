"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { normalizeWsEndpoint } from "../../../lib/config/env";
import { RealtimeWsClient } from "../../../lib/realtime/wsClient";
import type {
  SanitizedNotificationView,
  WsConnectionState,
  WsEntityEvent,
  WsInboundFrame,
} from "../../../lib/types/api";
import { useAuth } from "../../auth/hooks/useAuth";
import {
  createNotificationsApi,
  mergeNotificationItems,
} from "../services/notificationsApi";

export const REALTIME_FALLBACK_POLL_INTERVAL_MS = 25_000;

export interface NotificationContextValue {
  items: SanitizedNotificationView[];
  unreadCount: number;
  loading: boolean;
  mutating: boolean;
  error: string | null;
  drawerOpen: boolean;
  connectionState: WsConnectionState;
  setDrawerOpen: (open: boolean) => void;
  refreshNotifications: () => Promise<void>;
  toggleRead: (item: SanitizedNotificationView) => Promise<void>;
  markAllRead: () => Promise<void>;
  subscribeEntityUpdates: (
    listener: (event: WsEntityEvent) => void
  ) => () => void;
}

const NotificationContext = createContext<NotificationContextValue | null>(null);

function getNewestCreatedAt(items: SanitizedNotificationView[]): string | null {
  let latest: string | null = null;
  for (const item of items) {
    if (!latest || item.createdAt > latest) {
      latest = item.createdAt;
    }
  }
  return latest;
}

export function NotificationProvider({ children }: { children: ReactNode }) {
  const { status, profile } = useAuth();
  const notificationsApi = useMemo(() => createNotificationsApi(), []);

  const [items, setItems] = useState<SanitizedNotificationView[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [connectionState, setConnectionState] =
    useState<WsConnectionState>("disconnected");

  const entityListenersRef = useRef<Set<(event: WsEntityEvent) => void>>(
    new Set()
  );
  const knownIdsRef = useRef<Set<string>>(new Set());
  const latestCreatedAtRef = useRef<string | null>(null);
  const wsClientRef = useRef<RealtimeWsClient | null>(null);

  const emitEntityEvent = useCallback((event: WsEntityEvent) => {
    for (const listener of entityListenersRef.current) {
      try {
        listener(event);
      } catch {
        // Never allow a page subscriber error to disrupt notification delivery
      }
    }
  }, []);

  const subscribeEntityUpdates = useCallback(
    (listener: (event: WsEntityEvent) => void) => {
      entityListenersRef.current.add(listener);
      return () => {
        entityListenersRef.current.delete(listener);
      };
    },
    []
  );

  const applyServerItems = useCallback(
    (
      incoming: SanitizedNotificationView[],
      nextUnread: number,
      opts?: { emitNewItems?: boolean }
    ) => {
      const newlySeen: SanitizedNotificationView[] = [];
      for (const item of incoming) {
        if (!knownIdsRef.current.has(item.notificationId)) {
          newlySeen.push(item);
        }
        knownIdsRef.current.add(item.notificationId);
      }

      const newestIncoming = getNewestCreatedAt(incoming);
      if (
        newestIncoming &&
        (!latestCreatedAtRef.current || newestIncoming > latestCreatedAtRef.current)
      ) {
        latestCreatedAtRef.current = newestIncoming;
      }

      setItems((prev) => mergeNotificationItems(prev, incoming));
      setUnreadCount(nextUnread);

      if (opts?.emitNewItems && newlySeen.length > 0) {
        for (const n of newlySeen) {
          emitEntityEvent({
            entityType: n.entityType,
            entityId: n.entityId,
            ...(n.appointmentId ? { appointmentId: n.appointmentId } : {}),
          });
        }
      }
    },
    [emitEntityEvent]
  );

  const refreshNotifications = useCallback(async () => {
    if (status !== "authenticated" || !profile) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await notificationsApi.listNotifications({ limit: 20 });
      applyServerItems(res.items, res.unreadCount);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load notifications"
      );
    } finally {
      setLoading(false);
    }
  }, [applyServerItems, notificationsApi, profile, status]);

  const syncDeltaSince = useCallback(async () => {
    if (status !== "authenticated" || !profile) {
      return;
    }
    try {
      const since = latestCreatedAtRef.current ?? undefined;
      const res = await notificationsApi.listNotifications({
        limit: since ? 50 : 20,
        since,
      });
      applyServerItems(res.items, res.unreadCount, {
        emitNewItems: Boolean(since),
      });
    } catch {
      // Delta sync / background fallback stays non-fatal; explicit Refresh surfaces errors
    }
  }, [applyServerItems, notificationsApi, profile, status]);

  const handleInboundFrame = useCallback(
    (frame: WsInboundFrame) => {
      if (frame.type === "notification.created") {
        applyServerItems([frame.notification], frame.unreadCount);
        emitEntityEvent(frame.entityEvent);
        return;
      }
      if (frame.type === "entity.updated") {
        emitEntityEvent(frame.entityEvent);
      }
    },
    [applyServerItems, emitEntityEvent]
  );

  // Boot REST hydration + WebSocket connection tied strictly to authenticated profile.
  useEffect(() => {
    if (status !== "authenticated" || !profile) {
      wsClientRef.current?.disconnect();
      wsClientRef.current = null;
      knownIdsRef.current.clear();
      latestCreatedAtRef.current = null;

      const resetId = setTimeout(() => {
        setItems([]);
        setUnreadCount(0);
        setError(null);
        setDrawerOpen(false);
        setConnectionState("disconnected");
      }, 0);
      return () => clearTimeout(resetId);
    }

    let disposed = false;
    let fallbackWsEndpoint: string | undefined;
    try {
      fallbackWsEndpoint = normalizeWsEndpoint(
        process.env.NEXT_PUBLIC_WS_ENDPOINT
      );
    } catch {
      fallbackWsEndpoint = undefined;
    }

    const client = new RealtimeWsClient({
      issueTicket: () => notificationsApi.issueWsTicket(),
      fallbackWsEndpoint,
      onFrame: handleInboundFrame,
      onStateChange: (next) => {
        if (!disposed) {
          setConnectionState(next);
        }
      },
      onOpen: ({ isReconnect }) => {
        if (!disposed && isReconnect) {
          void syncDeltaSince();
        }
      },
    });
    wsClientRef.current = client;

    const bootId = setTimeout(() => {
      if (disposed) return;
      void refreshNotifications();
      void client.connect();
    }, 0);

    const handleVisibilityChange = () => {
      if (disposed || typeof document === "undefined") return;
      if (document.visibilityState === "visible") {
        void syncDeltaSince();
        void client.reconnectNow();
      }
    };

    const handleOnline = () => {
      if (disposed) return;
      void syncDeltaSince();
      void client.reconnectNow();
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", handleOnline);
    }

    return () => {
      disposed = true;
      clearTimeout(bootId);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleOnline);
      }
      client.disconnect();
      if (wsClientRef.current === client) {
        wsClientRef.current = null;
      }
    };
  }, [
    handleInboundFrame,
    notificationsApi,
    profile,
    refreshNotifications,
    status,
    syncDeltaSince,
  ]);

  // Controlled 25s visibility-aware polling fallback ONLY when socket is not connected.
  useEffect(() => {
    if (
      status !== "authenticated" ||
      !profile ||
      connectionState === "connected"
    ) {
      return;
    }

    const pollId = setInterval(() => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      void syncDeltaSince();
    }, REALTIME_FALLBACK_POLL_INTERVAL_MS);

    return () => clearInterval(pollId);
  }, [connectionState, profile, status, syncDeltaSince]);

  const toggleRead = useCallback(
    async (target: SanitizedNotificationView) => {
      const desiredRead = !target.isRead;
      const prevItems = items;
      const prevUnread = unreadCount;

      setItems((curr) =>
        curr.map((n) =>
          n.notificationId === target.notificationId
            ? { ...n, isRead: desiredRead }
            : n
        )
      );
      setUnreadCount((curr) => Math.max(0, curr + (desiredRead ? -1 : 1)));
      setError(null);

      try {
        const res = desiredRead
          ? await notificationsApi.markRead(target.notificationId)
          : await notificationsApi.markUnread(target.notificationId);
        setItems((curr) =>
          curr.map((n) =>
            n.notificationId === target.notificationId ? res.notification : n
          )
        );
        setUnreadCount(res.unreadCount);
      } catch (err) {
        setItems(prevItems);
        setUnreadCount(prevUnread);
        setError(
          err instanceof Error
            ? err.message
            : "Failed to update notification state"
        );
      }
    },
    [items, notificationsApi, unreadCount]
  );

  const markAllRead = useCallback(async () => {
    if (mutating) return;
    setMutating(true);
    setError(null);
    try {
      const res = await notificationsApi.markAllReadAllBatches();
      setItems((curr) => curr.map((n) => ({ ...n, isRead: true })));
      setUnreadCount(res.unreadCount);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to mark notifications read"
      );
    } finally {
      setMutating(false);
    }
  }, [mutating, notificationsApi]);

  const value = useMemo<NotificationContextValue>(
    () => ({
      items,
      unreadCount,
      loading,
      mutating,
      error,
      drawerOpen,
      connectionState,
      setDrawerOpen,
      refreshNotifications,
      toggleRead,
      markAllRead,
      subscribeEntityUpdates,
    }),
    [
      connectionState,
      drawerOpen,
      error,
      items,
      loading,
      markAllRead,
      mutating,
      refreshNotifications,
      subscribeEntityUpdates,
      toggleRead,
      unreadCount,
    ]
  );

  return (
    <NotificationContext.Provider value={value}>
      {children}
    </NotificationContext.Provider>
  );
}

export function useNotifications(): NotificationContextValue {
  const ctx = useContext(NotificationContext);
  if (!ctx) {
    throw new Error(
      "useNotifications must be used inside NotificationProvider"
    );
  }
  return ctx;
}

/**
 * Invokes `onRefresh` asynchronously when matching live entity/notification events arrive
 * (via WebSocket push or 25s delta sync), updating views without manual page reload.
 */
export function useRealtimeEntityRefresh(params: {
  entityTypes?: readonly WsEntityEvent["entityType"][];
  appointmentId?: string;
  onRefresh: (event: WsEntityEvent) => void;
}): void {
  const { subscribeEntityUpdates } = useNotifications();
  const callbackRef = useRef(params.onRefresh);

  useEffect(() => {
    callbackRef.current = params.onRefresh;
  }, [params.onRefresh]);

  const entityTypesKey = params.entityTypes?.join(",") ?? "";

  useEffect(() => {
    const allowedTypes = entityTypesKey ? entityTypesKey.split(",") : null;
    return subscribeEntityUpdates((event) => {
      if (allowedTypes && !allowedTypes.includes(event.entityType)) {
        return;
      }
      if (
        params.appointmentId &&
        event.appointmentId !== params.appointmentId &&
        event.entityId !== params.appointmentId
      ) {
        return;
      }
      callbackRef.current(event);
    });
  }, [entityTypesKey, params.appointmentId, subscribeEntityUpdates]);
}
