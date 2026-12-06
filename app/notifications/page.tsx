"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell } from "../../components/layout/AppShell";
import { RoleGuard } from "../../components/layout/RoleGuard";
import { DataState } from "../../components/ui/DataState";
import { PaginationControls } from "../../components/ui/PaginationControls";
import { StatusBadge } from "../../components/ui/StatusBadge";
import {
  useNotifications,
  useRealtimeEntityRefresh,
} from "../../features/notifications/hooks/useNotifications";
import { createNotificationsApi } from "../../features/notifications/services/notificationsApi";
import type {
  NotificationCategory,
  SanitizedNotificationView,
  WsConnectionState,
} from "../../lib/types/api";

const CONNECTION_LABELS: Record<WsConnectionState, string> = {
  connected: "Live WebSocket",
  connecting: "Connecting...",
  reconnecting: "Reconnecting (25s fallback)",
  fallback_polling: "Polling fallback (25s)",
  disconnected: "Offline",
};

const CATEGORIES: Array<NotificationCategory | ""> = [
  "",
  "APPOINTMENT",
  "REPORT",
  "PRESCRIPTION",
  "PAYMENT",
  "SYSTEM",
];

function NotificationsCenterContent() {
  const api = useMemo(() => createNotificationsApi(), []);
  const {
    unreadCount,
    connectionState,
    refreshNotifications,
    toggleRead,
    markAllRead,
    mutating,
  } = useNotifications();

  const [items, setItems] = useState<SanitizedNotificationView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [hasMore, setHasMore] = useState(false);
  const [pageBudgetExhausted, setPageBudgetExhausted] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [unreadOnly, setUnreadOnly] = useState(false);
  const [category, setCategory] = useState<NotificationCategory | "">("");

  const loadPage = useCallback(
    async (cursor?: string) => {
      if (cursor) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await api.listNotifications({
          limit: 20,
          cursor,
          unreadOnly: unreadOnly || undefined,
          category: category || undefined,
        });
        setItems((prev) => (cursor ? [...prev, ...res.items] : res.items));
        setNextCursor(res.nextCursor);
        setHasMore(res.hasMore);
        setPageBudgetExhausted(res.pageBudgetExhausted);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to fetch notifications");
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [api, category, unreadOnly]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      void loadPage();
    }, 0);
    return () => clearTimeout(id);
  }, [loadPage]);

  useRealtimeEntityRefresh({
    onRefresh: () => {
      void loadPage();
    },
  });

  const handleToggle = async (item: SanitizedNotificationView) => {
    await toggleRead(item);
    setItems((prev) =>
      prev.map((curr) =>
        curr.notificationId === item.notificationId
          ? { ...curr, isRead: !item.isRead }
          : curr
      )
    );
  };

  const handleMarkAll = async () => {
    await markAllRead();
    setItems((prev) => prev.map((n) => ({ ...n, isRead: true })));
  };

  return (
    <AppShell
      title="Notification Center"
      subtitle={`Manage your alerts and read status (${unreadCount} unread · ${CONNECTION_LABELS[connectionState]})`}
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs font-medium text-slate-700">
            Category
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as NotificationCategory | "")}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            >
              <option value="">All categories</option>
              {CATEGORIES.filter(Boolean).map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          </label>

          <label className="flex items-center gap-2 text-xs font-medium text-slate-700">
            <input
              type="checkbox"
              checked={unreadOnly}
              onChange={(e) => setUnreadOnly(e.target.checked)}
              className="rounded border-slate-300"
            />
            Unread only
          </label>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              void loadPage();
              void refreshNotifications();
            }}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
          >
            Refresh
          </button>
          <button
            type="button"
            disabled={mutating || unreadCount === 0}
            onClick={() => void handleMarkAll()}
            className="rounded-md bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
          >
            {mutating ? "Marking..." : "Mark all read"}
          </button>
        </div>
      </div>

      <DataState
        loading={loading}
        error={error}
        isEmpty={items.length === 0}
        loadingText="Loading notifications..."
        emptyTitle="No matching notifications"
        emptyDescription="New appointment, report, prescription, and payment alerts appear here."
        onRetry={() => void loadPage()}
      >
        <div className="space-y-3">
          {items.map((item) => (
            <article
              key={item.notificationId}
              className={`rounded-xl border p-4 ${
                item.isRead
                  ? "border-slate-200 bg-white"
                  : "border-sky-200 bg-sky-50/40"
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <StatusBadge status={item.category} />
                    {!item.isRead ? <StatusBadge status="PENDING" label="Unread" /> : null}
                    <span className="text-xs text-slate-500">
                      {new Date(item.createdAt).toLocaleString()}
                    </span>
                  </div>
                  <h2 className="text-sm font-semibold text-slate-900">{item.title}</h2>
                  <p className="text-sm text-slate-700">{item.message}</p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleToggle(item)}
                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                >
                  {item.isRead ? "Mark unread" : "Mark read"}
                </button>
              </div>
            </article>
          ))}
        </div>

        <PaginationControls
          hasMore={hasMore}
          nextCursor={nextCursor}
          pageBudgetExhausted={pageBudgetExhausted}
          loading={loadingMore}
          itemCount={items.length}
          onLoadMore={(c) => void loadPage(c)}
        />
      </DataState>
    </AppShell>
  );
}

export default function NotificationsPage() {
  return (
    <RoleGuard allowedRoles={["PATIENT", "DOCTOR", "ADMIN"]}>
      <NotificationsCenterContent />
    </RoleGuard>
  );
}
