"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { AdminCharts } from "../../../features/admin/components/AdminCharts";
import { createAdminApi } from "../../../features/admin/services/adminApi";
import {
  useNotifications,
  useRealtimeEntityRefresh,
} from "../../../features/notifications/hooks/useNotifications";
import type { AdminDashboardChartsResponse } from "../../../lib/types/api";

const RANGE_OPTIONS = [7, 14, 30, 90] as const;

function AdminDashboardContent() {
  const adminApi = useMemo(() => createAdminApi(), []);
  const { unreadCount } = useNotifications();

  const [days, setDays] = useState<number>(14);
  const [charts, setCharts] = useState<AdminDashboardChartsResponse | null>(
    null
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadCharts = useCallback(
    async (selectedDays: number) => {
      setLoading(true);
      setError(null);
      try {
        const res = await adminApi.getDashboardCharts(selectedDays);
        setCharts(res);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Failed to load admin analytics charts"
        );
      } finally {
        setLoading(false);
      }
    },
    [adminApi]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      void loadCharts(days);
    }, 0);
    return () => clearTimeout(id);
  }, [days, loadCharts]);

  useRealtimeEntityRefresh({
    entityTypes: ["APPOINTMENT", "PAYMENT", "DOCTOR"],
    onRefresh: () => {
      void loadCharts(days);
    },
  });

  return (
    <AppShell
      title="Clinic Operations Dashboard"
      subtitle="Aggregated booking volume, status counters, doctor governance, payments & refunds, and redacted audit trails."
    >
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap gap-2">
          <Link
            href="/admin/doctors"
            className="rounded-lg bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800"
          >
            Manage Doctors
          </Link>
          <Link
            href="/admin/appointments"
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
          >
            Appointments Monitor
          </Link>
          <Link
            href="/admin/payments"
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
          >
            Payments & Refunds
          </Link>
          <Link
            href="/admin/audit-logs"
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
          >
            Audit Logs
          </Link>
          <Link
            href="/admin/users"
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
          >
            Users & Roles
          </Link>
          <Link
            href="/admin/settings"
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
          >
            System Config
          </Link>
        </div>

        <div className="flex items-center gap-2">
          <label
            htmlFor="admin-chart-days"
            className="text-xs font-medium text-slate-700"
          >
            Window:
          </label>
          <select
            id="admin-chart-days"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-900"
          >
            {RANGE_OPTIONS.map((opt) => (
              <option key={opt} value={opt}>
                {opt} days
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void loadCharts(days)}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
          >
            Refresh
          </button>
        </div>
      </div>

      <DataState
        loading={loading}
        error={error}
        isEmpty={!charts}
        loadingText="Loading aggregated clinic analytics..."
        emptyTitle="Analytics unavailable"
        onRetry={() => void loadCharts(days)}
      >
        {charts ? (
          <div className="space-y-6">
            <div className="grid gap-4 sm:grid-cols-4">
              <div className="rounded-xl border border-slate-200 bg-white p-4">
                <p className="text-xs font-medium text-slate-500">
                  Bookings ({charts.days}d Range)
                </p>
                <p className="mt-1 text-2xl font-bold text-sky-700">
                  {charts.totalBookedInRange}
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 bg-white p-4">
                <p className="text-xs font-medium text-slate-500">
                  Upcoming Load ({charts.days}d)
                </p>
                <p className="mt-1 text-2xl font-bold text-indigo-700">
                  {charts.totalUpcomingBookedInRange}
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 bg-white p-4">
                <p className="text-xs font-medium text-slate-500">
                  Total Tracked Statuses
                </p>
                <p className="mt-1 text-2xl font-bold text-emerald-700">
                  {charts.totalStatusAppointments}
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 bg-white p-4">
                <p className="text-xs font-medium text-slate-500">
                  Unread Admin Alerts
                </p>
                <p className="mt-1 text-2xl font-bold text-amber-700">
                  {unreadCount}
                </p>
              </div>
            </div>

            <AdminCharts data={charts} />
          </div>
        ) : null}
      </DataState>
    </AppShell>
  );
}

export default function AdminDashboardPage() {
  return (
    <RoleGuard allowedRoles={["ADMIN"]}>
      <AdminDashboardContent />
    </RoleGuard>
  );
}
