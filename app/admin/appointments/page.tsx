"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { PaginationControls } from "../../../components/ui/PaginationControls";
import { StatusBadge } from "../../../components/ui/StatusBadge";
import { createAdminApi } from "../../../features/admin/services/adminApi";
import { createAppointmentsApi } from "../../../features/appointments/services/appointmentsApi";
import { useRealtimeEntityRefresh } from "../../../features/notifications/hooks/useNotifications";
import { createPaymentsApi } from "../../../features/payments/services/paymentsApi";
import type {
  AppointmentPaymentsResponse,
  AppointmentStatus,
  AppointmentView,
} from "../../../lib/types/api";
import { formatInrFromPaise } from "../../../lib/validation/clinic";

function AdminAppointmentsContent() {
  const appointmentsApi = useMemo(() => createAppointmentsApi(), []);
  const paymentsApi = useMemo(() => createPaymentsApi(), []);
  const adminApi = useMemo(() => createAdminApi(), []);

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

  const [busyCancelId, setBusyCancelId] = useState<string | null>(null);
  const [expandedPaymentId, setExpandedPaymentId] = useState<string | null>(
    null
  );
  const [paymentsByAppt, setPaymentsByAppt] = useState<
    Record<string, AppointmentPaymentsResponse>
  >({});
  const [loadingPayApptId, setLoadingPayApptId] = useState<string | null>(null);
  const [refundReason, setRefundReason] = useState("");
  const [busyRefundApptId, setBusyRefundApptId] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadAppointments = useCallback(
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
          err instanceof Error ? err.message : "Failed to load appointments"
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
      void loadAppointments();
    }, 0);
    return () => clearTimeout(id);
  }, [loadAppointments]);

  useRealtimeEntityRefresh({
    entityTypes: ["APPOINTMENT", "PAYMENT"],
    onRefresh: () => {
      void loadAppointments();
    },
  });

  function handleFilterSubmit(e: FormEvent) {
    e.preventDefault();
    void loadAppointments();
  }

  async function handleCancelAppointment(appointmentId: string) {
    setBusyCancelId(appointmentId);
    setActionError(null);
    setActionMessage(null);
    try {
      const updated = await appointmentsApi.transitionStatus(appointmentId, {
        status: "CANCELLED",
        reason: "Cancelled by administrator",
      });
      setItems((prev) =>
        prev.map((a) => (a.appointmentId === appointmentId ? updated : a))
      );
      setActionMessage(`Cancelled appointment ${appointmentId}.`);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to cancel appointment"
      );
    } finally {
      setBusyCancelId(null);
    }
  }

  async function handleTogglePaymentPanel(appointmentId: string) {
    if (expandedPaymentId === appointmentId) {
      setExpandedPaymentId(null);
      return;
    }
    setExpandedPaymentId(appointmentId);
    setLoadingPayApptId(appointmentId);
    setActionError(null);
    try {
      const pay = await paymentsApi.listAppointmentPayments(appointmentId, {
        limit: 20,
      });
      setPaymentsByAppt((prev) => ({ ...prev, [appointmentId]: pay }));
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to load payment records"
      );
    } finally {
      setLoadingPayApptId(null);
    }
  }

  async function handleInitiateFullRefund(appointmentId: string) {
    if (refundReason.trim().length < 3) {
      setActionError("Enter a refund reason (at least 3 characters).");
      return;
    }
    setBusyRefundApptId(appointmentId);
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await adminApi.initiateRefund(appointmentId, {
        reason: refundReason.trim(),
      });
      setRefundReason("");
      setActionMessage(
        `Refund ${res.refund.refundId} status: ${res.refund.status} (${formatInrFromPaise(res.refund.amountPaise)}).`
      );
      const pay = await paymentsApi.listAppointmentPayments(appointmentId, {
        limit: 20,
      });
      setPaymentsByAppt((prev) => ({ ...prev, [appointmentId]: pay }));
      await loadAppointments();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to initiate refund"
      );
    } finally {
      setBusyRefundApptId(null);
    }
  }

  return (
    <AppShell
      title="Clinic Appointments Monitor"
      subtitle="Administrative overview of appointment scheduling, cancellations, and payment reconciliation. Clinical reports and prescription contents are strictly excluded."
    >
      <form
        onSubmit={handleFilterSubmit}
        className="mb-5 grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-5"
      >
        <div>
          <label
            htmlFor="admin-appt-status"
            className="block text-xs font-medium text-slate-700"
          >
            Status
          </label>
          <select
            id="admin-appt-status"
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
            htmlFor="admin-appt-q"
            className="block text-xs font-medium text-slate-700"
          >
            Search Patient / Doctor / ID
          </label>
          <input
            id="admin-appt-q"
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Name, specialty, ID..."
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
        </div>

        <div>
          <label
            htmlFor="admin-appt-from"
            className="block text-xs font-medium text-slate-700"
          >
            From Date
          </label>
          <input
            id="admin-appt-from"
            type="date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
        </div>

        <div>
          <label
            htmlFor="admin-appt-to"
            className="block text-xs font-medium text-slate-700"
          >
            To Date
          </label>
          <input
            id="admin-appt-to"
            type="date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
        </div>

        <div className="flex items-end">
          <button
            type="submit"
            className="w-full rounded-md bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800"
          >
            Apply Filters
          </button>
        </div>
      </form>

      {actionMessage ? (
        <div
          role="status"
          className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
        >
          {actionMessage}
        </div>
      ) : null}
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
        loadingText="Loading clinic appointments..."
        emptyTitle="No appointments matched"
        emptyDescription="Try clearing filters or broadening the date range."
        onRetry={() => void loadAppointments()}
      >
        <div className="space-y-3">
          {items.map((appt) => {
            const isPayExpanded = expandedPaymentId === appt.appointmentId;
            const payData = paymentsByAppt[appt.appointmentId];
            const canRefundOrder =
              payData?.order &&
              payData.order.capturedAmountPaise >
                payData.order.refundedAmountPaise +
                  payData.order.pendingRefundAmountPaise;

            return (
              <article
                key={appt.appointmentId}
                className="rounded-xl border border-slate-200 bg-white p-4"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-sm font-semibold text-slate-900">
                        {appt.patientName} → Dr. {appt.doctorName}
                      </h2>
                      <StatusBadge status={appt.status} />
                      <StatusBadge status={appt.paymentStatus} />
                    </div>
                    <p className="mt-1 text-xs text-slate-600">
                      {appt.specialty} · {appt.date} · {appt.startTime}–
                      {appt.endTime} IST · Appt ID:{" "}
                      <span className="font-mono">{appt.appointmentId}</span>
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        void handleTogglePaymentPanel(appt.appointmentId)
                      }
                      className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                    >
                      {isPayExpanded ? "Hide Payments" : "Payment & Refund"}
                    </button>

                    {appt.status === "PENDING" || appt.status === "CONFIRMED" ? (
                      <button
                        type="button"
                        disabled={busyCancelId === appt.appointmentId}
                        onClick={() =>
                          void handleCancelAppointment(appt.appointmentId)
                        }
                        className="rounded-md border border-rose-300 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                      >
                        {busyCancelId === appt.appointmentId
                          ? "Cancelling..."
                          : "Admin Cancel"}
                      </button>
                    ) : null}
                  </div>
                </div>

                {isPayExpanded ? (
                  <div className="mt-4 border-t border-slate-200 pt-4 text-xs text-slate-700">
                    {loadingPayApptId === appt.appointmentId ? (
                      <p className="text-slate-500">Loading payment ledger...</p>
                    ) : payData ? (
                      <div className="space-y-3">
                        {payData.order ? (
                          <div className="grid gap-2 rounded-lg bg-slate-50 p-3 sm:grid-cols-4">
                            <div>
                              <span className="text-slate-500">Order Status:</span>{" "}
                              <span className="font-semibold">
                                {payData.order.orderStatus}
                              </span>
                            </div>
                            <div>
                              <span className="text-slate-500">Captured:</span>{" "}
                              <span className="font-semibold">
                                {formatInrFromPaise(
                                  payData.order.capturedAmountPaise
                                )}
                              </span>
                            </div>
                            <div>
                              <span className="text-slate-500">Refunded:</span>{" "}
                              <span className="font-semibold">
                                {formatInrFromPaise(
                                  payData.order.refundedAmountPaise
                                )}
                              </span>
                            </div>
                            <div>
                              <span className="text-slate-500">
                                Pending Refund:
                              </span>{" "}
                              <span className="font-semibold">
                                {formatInrFromPaise(
                                  payData.order.pendingRefundAmountPaise
                                )}
                              </span>
                            </div>
                          </div>
                        ) : (
                          <p className="text-slate-500">
                            No Razorpay order created for this appointment.
                          </p>
                        )}

                        {canRefundOrder ? (
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                            <input
                              type="text"
                              value={refundReason}
                              onChange={(e) => setRefundReason(e.target.value)}
                              placeholder="Refund reason (min 3 chars)"
                              className="flex-1 rounded-md border border-slate-300 px-3 py-1.5 text-xs text-slate-900"
                            />
                            <button
                              type="button"
                              disabled={busyRefundApptId === appt.appointmentId}
                              onClick={() =>
                                void handleInitiateFullRefund(appt.appointmentId)
                              }
                              className="rounded-md bg-rose-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
                            >
                              {busyRefundApptId === appt.appointmentId
                                ? "Refunding..."
                                : "Initiate Remaining Refund"}
                            </button>
                          </div>
                        ) : null}

                        {payData.refunds.length > 0 ? (
                          <div className="space-y-1.5">
                            <p className="font-semibold text-slate-800">
                              Refund Records
                            </p>
                            {payData.refunds.map((ref) => (
                              <div
                                key={ref.refundId}
                                className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-200 px-3 py-2"
                              >
                                <span>
                                  {ref.refundId} ·{" "}
                                  {formatInrFromPaise(ref.amountPaise)} ·{" "}
                                  <StatusBadge status={ref.status} />
                                </span>
                                <span className="text-slate-500">
                                  {ref.reason}
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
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
          onLoadMore={(cursor) => void loadAppointments({ cursor, append: true })}
        />
      </DataState>
    </AppShell>
  );
}

export default function AdminAppointmentsPage() {
  return (
    <RoleGuard allowedRoles={["ADMIN"]}>
      <AdminAppointmentsContent />
    </RoleGuard>
  );
}
