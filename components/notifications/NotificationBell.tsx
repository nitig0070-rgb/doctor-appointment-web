"use client";

import { useNotifications } from "../../features/notifications/hooks/useNotifications";
import type { WsConnectionState } from "../../lib/types/api";

const CONNECTION_BADGE_MAP: Record<
  WsConnectionState,
  { label: string; dotClass: string; title: string }
> = {
  connected: {
    label: "Live",
    dotClass: "bg-emerald-500",
    title: "Real-time WebSocket connected",
  },
  connecting: {
    label: "Connecting",
    dotClass: "bg-sky-500",
    title: "Exchanging single-use ticket for WebSocket connection",
  },
  reconnecting: {
    label: "Reconnecting",
    dotClass: "bg-amber-500",
    title: "Reconnecting WebSocket with fallback delta polling active",
  },
  fallback_polling: {
    label: "Sync 25s",
    dotClass: "bg-amber-500",
    title: "Controlled 25s visibility-aware polling fallback",
  },
  disconnected: {
    label: "Offline",
    dotClass: "bg-zinc-400",
    title: "Real-time connection inactive",
  },
};

export function NotificationBell() {
  const { unreadCount, drawerOpen, setDrawerOpen, connectionState } =
    useNotifications();
  const displayCount = unreadCount > 99 ? "99+" : String(unreadCount);
  const connBadge = CONNECTION_BADGE_MAP[connectionState];

  return (
    <button
      type="button"
      onClick={() => setDrawerOpen(!drawerOpen)}
      title={connBadge.title}
      aria-label={`Notifications (${unreadCount} unread, status: ${connBadge.label})`}
      aria-expanded={drawerOpen}
      className="relative inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700"
    >
      <span
        aria-hidden="true"
        className={`h-2 w-2 rounded-full ${connBadge.dotClass}`}
      />
      <span aria-hidden="true">Alerts</span>
      <span
        className={`inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 text-[11px] font-bold ${
          unreadCount > 0 ? "bg-sky-700 text-white" : "bg-slate-200 text-slate-700"
        }`}
      >
        {displayCount}
      </span>
    </button>
  );
}
