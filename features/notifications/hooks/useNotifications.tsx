"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { SanitizedNotificationView } from "../../../lib/types/api";
import { useAuth } from "../../auth/hooks/useAuth";
import { createNotificationsApi } from "../services/notificationsApi";

export interface NotificationContextValue {
  items: SanitizedNotificationView[];
  unreadCount: number;
  loading: boolean;
  mutating: boolean;
  error: string | null;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  refreshNotifications: () => Promise<void>;
  toggleRead: (item: SanitizedNotificationView) => Promise<void>;
  markAllRead: () => Promise<void>;
}

const NotificationContext = createContext<NotificationContextValue | null>(null);

export function NotificationProvider({ children }: { children: ReactNode }) {
  const { status, profile } = useAuth();
  const notificationsApi = useMemo(() => createNotificationsApi(), []);

  const [items, setItems] = useState<SanitizedNotificationView[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const refreshNotifications = useCallback(async () => {
    if (status !== "authenticated" || !profile) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await notificationsApi.listNotifications({ limit: 20 });
      setItems(res.items);
      setUnreadCount(res.unreadCount);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load notifications");
    } finally {
      setLoading(false);
    }
  }, [notificationsApi, profile, status]);

  useEffect(() => {
    const id = setTimeout(() => {
      if (status !== "authenticated" || !profile) {
        setItems([]);
        setUnreadCount(0);
        setError(null);
        setDrawerOpen(false);
        return;
      }
      // Single REST hydration on authenticated boot in W2 (WS + fallback added in W3).
      void refreshNotifications();
    }, 0);
    return () => clearTimeout(id);
  }, [profile, refreshNotifications, status]);

  const toggleRead = useCallback(
    async (target: SanitizedNotificationView) => {
      const desiredRead = !target.isRead;
      const prevItems = items;
      const prevUnread = unreadCount;

      setItems((curr) =>
        curr.map((n) =>
          n.notificationId === target.notificationId ? { ...n, isRead: desiredRead } : n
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
        // Rollback optimistic change on failure
        setItems(prevItems);
        setUnreadCount(prevUnread);
        setError(err instanceof Error ? err.message : "Failed to update notification state");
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
      setError(err instanceof Error ? err.message : "Failed to mark notifications read");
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
      setDrawerOpen,
      refreshNotifications,
      toggleRead,
      markAllRead,
    }),
    [
      drawerOpen,
      error,
      items,
      loading,
      markAllRead,
      mutating,
      refreshNotifications,
      toggleRead,
      unreadCount,
    ]
  );

  return (
    <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>
  );
}

export function useNotifications(): NotificationContextValue {
  const ctx = useContext(NotificationContext);
  if (!ctx) {
    throw new Error("useNotifications must be used inside NotificationProvider");
  }
  return ctx;
}
