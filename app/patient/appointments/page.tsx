"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { PaginationControls } from "../../../components/ui/PaginationControls";
import { StatusBadge } from "../../../components/ui/StatusBadge";
import { createAppointmentsApi } from "../../../features/appointments/services/appointmentsApi";
import { useRealtimeEntityRefresh } from "../../../features/notifications/hooks/useNotifications";
import type { AppointmentStatus, AppointmentView } from "../../../lib/types/api";

const STATUS_OPTIONS: Array<AppointmentStatus | ""> = [
  "",
  "PENDING",
  "CONFIRMED",
  "REJECTED",
  "CANCELLED",
  "COMPLETED",
];

function PatientAppointmentsContent() {
  const api = useMemo(() => createAppointmentsApi(), []);

  const [items, setItems] = useState<AppointmentView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [hasMore, setHasMore] = useState(false);
  const [pageBudgetExhausted, setPageBudgetExhausted] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [status, setStatus] = useState<AppointmentStatus | "">("");
  const [q, setQ] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const loadList = useCallback(
    async (cursor?: string) => {
      if (cursor) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await api.listAppointments({
          status,
          q,
          from,
          to,
          limit: 20,
          cursor,
        });
        setItems((prev) => (cursor ? [...prev, ...res.items] : res.items));
        setNextCursor(res.nextCursor);
        setHasMore(res.hasMore);
        setPageBudgetExhausted(res.pageBudgetExhausted);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load appointments");
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [api, from, q, status, to]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      void loadList();
    }, 0);
    return () => clearTimeout(id);
  }, [loadList]);

  useRealtimeEntityRefresh({
    entityTypes: ["APPOINTMENT", "PAYMENT"],
    onRefresh: () => {
      void loadList();
    },
  });

  const handleCancel = async (appt: AppointmentView) => {
    setError(null);
    try {
      const updated = await api.transitionStatus(appt.appointmentId, {
        status: "CANCELLED",
        reason: "Cancelled by patient via web portal",
      });
      setItems((prev) =>
        prev.map((a) => (a.appointmentId === updated.appointmentId ? updated : a))
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to cancel appointment");
    }
  };

  return (
    <AppShell
      title="My Appointments"
      subtitle="Track appointment status, cancel pending bookings, upload medical reports, view prescriptions, and pay consultation fees."
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void loadList();
        }}
        className="mb-6 grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-5"
      >
        <select
          aria-label="Filter by status"
          value={status}
          onChange={(e) => setStatus(e.target.value as AppointmentStatus | "")}
          className="rounded-lg border border-slate-300 px-3 py-2 text-xs"
        >
          <option value="">All statuses</option>
          {STATUS_OPTIONS.filter(Boolean).map((st) => (
            <option key={st} value={st}>
              {st}
            </option>
          ))}
        </select>
        <input
          type="search"
          aria-label="Search appointments"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search doctor, specialty..."
          className="rounded-lg border border-slate-300 px-3 py-2 text-xs"
        />
        <input
          type="date"
          aria-label="From date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          className="rounded-lg border border-slate-300 px-3 py-2 text-xs"
        />
        <input
          type="date"
          aria-label="To date"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          className="rounded-lg border border-slate-300 px-3 py-2 text-xs"
        />
        <button
          type="submit"
          className="rounded-lg bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800"
        >
          Apply Filters
        </button>
      </form>

      <DataState
        loading={loading}
        error={error}
        isEmpty={items.length === 0 && !hasMore}
        loadingText="Loading appointments..."
        emptyTitle="No appointments found"
        emptyDescription="Adjust filters or book an appointment from the Doctors page."
        onRetry={() => void loadList()}
      >
        <div className="space-y-3">
          {items.map((appt) => {
            const canCancel = appt.status === "PENDING" || appt.status === "CONFIRMED";
            return (
              <article
                key={appt.appointmentId}
                className="rounded-xl border border-slate-200 bg-white p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-sm font-bold text-slate-900">
                        {appt.doctorName} ({appt.specialty})
                      </h2>
                      <StatusBadge status={appt.status} />
                      <StatusBadge status={appt.paymentStatus} />
                    </div>
                    <p className="mt-1 text-xs text-slate-600">
                      {appt.date} {appt.startTime}–{appt.endTime} IST · ID: {appt.appointmentId}
                    </p>
                    {appt.reason ? (
                      <p className="mt-1 text-xs text-slate-700">Reason: {appt.reason}</p>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <Link
                      href={`/patient/appointments/${appt.appointmentId}`}
                      className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                    >
                      Details / Reports / Pay
                    </Link>
                    {canCancel ? (
                      <button
                        type="button"
                        onClick={() => void handleCancel(appt)}
                        className="rounded-md border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-800 hover:bg-rose-100"
                      >
                        Cancel
                      </button>
                    ) : null}
                  </div>
                </div>
              </article>
            );
          })}
        </div>

        <PaginationControls
          hasMore={hasMore}
          nextCursor={nextCursor}
          pageBudgetExhausted={pageBudgetExhausted}
          loading={loadingMore}
          itemCount={items.length}
          onLoadMore={(c) => void loadList(c)}
        />
      </DataState>
    </AppShell>
  );
}

export default function PatientAppointmentsPage() {
  return (
    <RoleGuard allowedRoles={["PATIENT"]}>
      <PatientAppointmentsContent />
    </RoleGuard>
  );
}
