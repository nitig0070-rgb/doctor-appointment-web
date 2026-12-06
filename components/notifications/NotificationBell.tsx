"use client";

import { useNotifications } from "../../features/notifications/hooks/useNotifications";

export function NotificationBell() {
  const { unreadCount, drawerOpen, setDrawerOpen } = useNotifications();
  const displayCount = unreadCount > 99 ? "99+" : String(unreadCount);

  return (
    <button
      type="button"
      onClick={() => setDrawerOpen(!drawerOpen)}
      aria-label={`Notifications (${unreadCount} unread)`}
      aria-expanded={drawerOpen}
      className="relative inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700"
    >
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
