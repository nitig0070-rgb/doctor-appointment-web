"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { PaginationControls } from "../../../components/ui/PaginationControls";
import { StatusBadge } from "../../../components/ui/StatusBadge";
import { createAppointmentsApi } from "../../../features/appointments/services/appointmentsApi";
import { useRealtimeEntityRefresh } from "../../../features/notifications/hooks/useNotifications";
import type { AppointmentStatus, AppointmentView } from "../../../lib/types/api";

function DoctorAppointmentsContent() {
  const appointmentsApi = useMemo(() => createAppointmentsApi(), []);

  const [status, setStatus] = useState<AppointmentStatus | "">("");
  const [query, setQuery] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");

  const [items, setItems] = useState<AppointmentView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [hasMore, setHasMore] = useState(false);
  const [pageBudgetExhausted, setPageBudgetExhausted] = useState(false);

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const fetchAppointments = useCallback(
    async (opts?: { cursor?: string; append?: boolean }) => {
      if (opts?.append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await appointmentsApi.listAppointments({
          status: status || undefined,
          q: query.trim() || undefined,
          from: fromDate || undefined,
          to: toDate || undefined,
          limit: 20,
          cursor: opts?.cursor,
        });
        setItems((prev) => (opts?.append ? [...prev, ...res.items] : res.items));
        setNextCursor(res.nextCursor);
        setHasMore(res.hasMore);
        setPageBudgetExhausted(res.pageBudgetExhausted);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Failed to load assigned appointments"
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [appointmentsApi, fromDate, query, status, toDate]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      void fetchAppointments();
    }, 0);
    return () => clearTimeout(id);
  }, [fetchAppointments]);

  useRealtimeEntityRefresh({
    entityTypes: ["APPOINTMENT", "PAYMENT", "REPORT"],
    onRefresh: () => {
      void fetchAppointments();
    },
  });

  function handleFilterSubmit(e: FormEvent) {
    e.preventDefault();
    void fetchAppointments();
  }

  async function handleStatusTransition(
    appointmentId: string,
    target: "CONFIRMED" | "REJECTED" | "COMPLETED"
  ) {
    setBusyId(appointmentId);
    setActionError(null);
    try {
      const updated = await appointmentsApi.transitionStatus(appointmentId, {
        status: target,
      });
      setItems((prev) =>
        prev.map((a) => (a.appointmentId === appointmentId ? updated : a))
      );
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to update appointment"
      );
    } finally {
      setBusyId(null);
    }
  }

  return (
    <AppShell
      title="Assigned Appointments"
      subtitle="Review patient requests, confirm or reject consultations, mark completion, and open the clinical workspace."
    >
      <form
        onSubmit={handleFilterSubmit}
        className="mb-5 grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-5"
      >
        <div>
          <label
            htmlFor="doc-appt-status"
            className="block text-xs font-medium text-slate-700"
          >
            Status
          </label>
          <select
            id="doc-appt-status"
            value={status}
            onChange={(e) => setStatus(e.target.value as AppointmentStatus | "")}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          >
            <option value="">All Statuses</option>
            <option value="PENDING">PENDING</option>
            <option value="CONFIRMED">CONFIRMED</option>
            <option value="COMPLETED">COMPLETED</option>
            <option value="REJECTED">REJECTED</option>
            <option value="CANCELLED">CANCELLED</option>
          </select>
        </div>

        <div>
          <label
            htmlFor="doc-appt-search"
            className="block text-xs font-medium text-slate-700"
          >
            Patient Search
          </label>
          <input
            id="doc-appt-search"
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Patient name or ID"
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
        </div>

        <div>
          <label
            htmlFor="doc-appt-from"
            className="block text-xs font-medium text-slate-700"
          >
            From Date
          </label>
          <input
            id="doc-appt-from"
            type="date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
        </div>

        <div>
          <label
            htmlFor="doc-appt-to"
            className="block text-xs font-medium text-slate-700"
          >
            To Date
          </label>
          <input
            id="doc-appt-to"
            type="date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
        </div>

        <div className="flex items-end gap-2">
          <button
            type="submit"
            className="w-full rounded-md bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800"
          >
            Apply Filters
          </button>
        </div>
      </form>

      {actionError ? (
        <div
          role="alert"
          className="mb-4 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900"
        >
          {actionError}
        </div>
      ) : null}

      <DataState
        loading={loading}
        error={error}
        isEmpty={items.length === 0}
        loadingText="Loading assigned appointments..."
        emptyTitle="No matching appointments"
        emptyDescription="Try clearing date/status filters or check back after patients book your open slots."
        onRetry={() => void fetchAppointments()}
      >
        <div className="space-y-3">
          {items.map((appt) => (
            <article
              key={appt.appointmentId}
              className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold text-slate-900">
                    {appt.patientName}
                  </h2>
                  <StatusBadge status={appt.status} />
                  <StatusBadge status={appt.paymentStatus} />
                </div>
                <p className="mt-1 text-xs text-slate-600">
                  {appt.date} · {appt.startTime}–{appt.endTime} IST · ID:{" "}
                  <span className="font-mono">{appt.appointmentId}</span>
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {appt.status === "PENDING" ? (
                  <>
                    <button
                      type="button"
                      disabled={busyId === appt.appointmentId}
                      onClick={() =>
                        void handleStatusTransition(
                          appt.appointmentId,
                          "CONFIRMED"
                        )
                      }
                      className="rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                    >
                      Confirm
                    </button>
                    <button
                      type="button"
                      disabled={busyId === appt.appointmentId}
                      onClick={() =>
                        void handleStatusTransition(
                          appt.appointmentId,
                          "REJECTED"
                        )
                      }
                      className="rounded-md border border-rose-300 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                    >
                      Reject
                    </button>
                  </>
                ) : null}

                {appt.status === "CONFIRMED" ? (
                  <button
                    type="button"
                    disabled={busyId === appt.appointmentId}
                    onClick={() =>
                      void handleStatusTransition(
                        appt.appointmentId,
                        "COMPLETED"
                      )
                    }
                    className="rounded-md bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
                  >
                    Mark Completed
                  </button>
                ) : null}

                <Link
                  href={`/doctor/appointments/${encodeURIComponent(appt.appointmentId)}`}
                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                >
                  Open Workspace
                </Link>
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
          onLoadMore={(cursor) => void fetchAppointments({ cursor, append: true })}
        />
      </DataState>
    </AppShell>
  );
}

export default function DoctorAppointmentsPage() {
  return (
    <RoleGuard allowedRoles={["DOCTOR"]}>
      <DoctorAppointmentsContent />
    </RoleGuard>
  );
}
