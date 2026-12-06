"use client";

import Link from "next/link";
import { useNotifications } from "../../features/notifications/hooks/useNotifications";
import type { WsConnectionState } from "../../lib/types/api";

const CONNECTION_TEXT: Record<WsConnectionState, string> = {
  connected: "Real-time WebSocket live",
  connecting: "Connecting real-time stream...",
  reconnecting: "Reconnecting stream (25s fallback active)",
  fallback_polling: "Fallback polling every 25s while active",
  disconnected: "Disconnected",
};

export function NotificationDrawer() {
  const {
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
  } = useNotifications();

  if (!drawerOpen) {
    return null;
  }

  return (
    <aside
      aria-label="Notification drawer"
      className="fixed right-4 top-16 z-40 w-[min(24rem,calc(100vw-2rem))] rounded-xl border border-slate-200 bg-white shadow-xl"
    >
      <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Notifications ({unreadCount} unread)
          </h2>
          <p className="text-[11px] text-slate-500">
            {CONNECTION_TEXT[connectionState]}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setDrawerOpen(false)}
          aria-label="Close notification drawer"
          className="rounded px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100"
        >
          Close
        </button>
      </div>

      <div className="flex items-center justify-between gap-2 border-b border-slate-100 bg-slate-50 px-4 py-2">
        <button
          type="button"
          onClick={() => void refreshNotifications()}
          disabled={loading}
          className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
        >
          {loading ? "Refreshing..." : "Refresh"}
        </button>
        <button
          type="button"
          onClick={() => void markAllRead()}
          disabled={mutating || unreadCount === 0}
          className="rounded bg-sky-700 px-2.5 py-1 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
        >
          {mutating ? "Updating..." : "Mark all read"}
        </button>
      </div>

      {error ? (
        <div role="alert" className="border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-800">
          {error}
        </div>
      ) : null}

      <div className="max-h-80 divide-y divide-slate-100 overflow-y-auto">
        {items.length === 0 ? (
          <p className="p-6 text-center text-xs text-slate-500">No notifications yet.</p>
        ) : (
          items.map((item) => (
            <div
              key={item.notificationId}
              className={`px-4 py-3 ${item.isRead ? "bg-white" : "bg-sky-50/50"}`}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    {item.category}
                  </span>
                  <p className="text-xs font-semibold text-slate-900">{item.title}</p>
                </div>
                <button
                  type="button"
                  onClick={() => void toggleRead(item)}
                  className="shrink-0 rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                >
                  {item.isRead ? "Mark unread" : "Mark read"}
                </button>
              </div>
              <p className="mt-1 text-xs text-slate-700">{item.message}</p>
              <p className="mt-1 text-[10px] text-slate-400">
                {new Date(item.createdAt).toLocaleString()}
              </p>
            </div>
          ))
        )}
      </div>

      <div className="border-t border-slate-200 px-4 py-2.5 text-right">
        <Link
          href="/notifications"
          onClick={() => setDrawerOpen(false)}
          className="text-xs font-semibold text-sky-700 hover:underline"
        >
          Open full notification center
        </Link>
      </div>
    </aside>
  );
}
