"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { PaginationControls } from "../../../components/ui/PaginationControls";
import { StatusBadge } from "../../../components/ui/StatusBadge";
import { createAdminApi } from "../../../features/admin/services/adminApi";
import { useRealtimeEntityRefresh } from "../../../features/notifications/hooks/useNotifications";
import type { PaymentAttemptView, RefundView } from "../../../lib/types/api";
import { formatInrFromPaise } from "../../../lib/validation/clinic";

function isRefundItem(
  item: PaymentAttemptView | RefundView
): item is RefundView {
  return "refundId" in item;
}

function AdminPaymentsContent() {
  const adminApi = useMemo(() => createAdminApi(), []);

  const [kindFilter, setKindFilter] = useState<"ATTEMPT" | "REFUND" | "">("");
  const [statusFilter, setStatusFilter] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");

  const [items, setItems] = useState<Array<PaymentAttemptView | RefundView>>(
    []
  );
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [hasMore, setHasMore] = useState(false);
  const [pageBudgetExhausted, setPageBudgetExhausted] = useState(false);

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Refund modal / drawer form
  const [refundApptId, setRefundApptId] = useState("");
  const [refundReason, setRefundReason] = useState("");
  const [refundAmountInr, setRefundAmountInr] = useState("");
  const [submittingRefund, setSubmittingRefund] = useState(false);
  const [reconcilingRefundId, setReconcilingRefundId] = useState<string | null>(
    null
  );
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadPayments = useCallback(
    async (opts?: { cursor?: string; append?: boolean }) => {
      if (opts?.append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await adminApi.listAdminPayments({
          kind: kindFilter || undefined,
          status: statusFilter.trim() || undefined,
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
            : "Failed to load global payments ledger"
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [adminApi, fromDate, kindFilter, statusFilter, toDate]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      void loadPayments();
    }, 0);
    return () => clearTimeout(id);
  }, [loadPayments]);

  useRealtimeEntityRefresh({
    entityTypes: ["PAYMENT"],
    onRefresh: () => {
      void loadPayments();
    },
  });

  function handleFilterSubmit(e: FormEvent) {
    e.preventDefault();
    void loadPayments();
  }

  async function handleRefundSubmit(e: FormEvent) {
    e.preventDefault();
    setActionError(null);
    setActionMessage(null);

    if (!refundApptId.trim()) {
      setActionError("Enter an Appointment ID to refund.");
      return;
    }
    if (refundReason.trim().length < 3) {
      setActionError("Refund reason must be at least 3 characters.");
      return;
    }

    let amountPaise: number | undefined;
    if (refundAmountInr.trim()) {
      const parsed = Number(refundAmountInr);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setActionError("Enter a valid positive INR amount or leave blank for full refund.");
        return;
      }
      amountPaise = Math.round(parsed * 100);
    }

    setSubmittingRefund(true);
    try {
      const res = await adminApi.initiateRefund(refundApptId.trim(), {
        reason: refundReason.trim(),
        amountPaise,
      });
      setActionMessage(
        `Refund ${res.refund.refundId} initiated (${res.refund.status}, ${formatInrFromPaise(res.refund.amountPaise)}). Appointment payment status: ${res.appointmentPaymentStatus}.`
      );
      setRefundApptId("");
      setRefundReason("");
      setRefundAmountInr("");
      await loadPayments();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to initiate refund"
      );
    } finally {
      setSubmittingRefund(false);
    }
  }

  async function handleReconcileRefund(appointmentId: string, refundId: string) {
    setReconcilingRefundId(refundId);
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await adminApi.reconcileRefund(appointmentId, refundId);
      setActionMessage(
        `Reconciled refund ${refundId}: status is ${res.refund.status} (appointment payment: ${res.appointmentPaymentStatus}).`
      );
      await loadPayments();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to reconcile refund"
      );
    } finally {
      setReconcilingRefundId(null);
    }
  }

  return (
    <AppShell
      title="Payments & Refunds Ledger"
      subtitle="Monitor payment attempts and Razorpay refunds across appointments, initiate idempotent refunds, and reconcile pending refunds."
    >
      {/* Initiate Refund Form */}
      <form
        onSubmit={handleRefundSubmit}
        className="mb-6 space-y-3 rounded-xl border border-slate-200 bg-white p-4"
      >
        <h2 className="text-sm font-semibold text-slate-900">
          Initiate Payment Refund
        </h2>
        <div className="grid gap-3 sm:grid-cols-4">
          <div>
            <label
              htmlFor="refund-appt-id"
              className="block text-xs font-medium text-slate-700"
            >
              Appointment ID
            </label>
            <input
              id="refund-appt-id"
              type="text"
              required
              value={refundApptId}
              onChange={(e) => setRefundApptId(e.target.value)}
              placeholder="appt-..."
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
            />
          </div>
          <div>
            <label
              htmlFor="refund-amount-inr"
              className="block text-xs font-medium text-slate-700"
            >
              Amount INR (blank = full remaining)
            </label>
            <input
              id="refund-amount-inr"
              type="number"
              step="0.01"
              min="1"
              max="50000"
              value={refundAmountInr}
              onChange={(e) => setRefundAmountInr(e.target.value)}
              placeholder="Full remaining"
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
            />
          </div>
          <div>
            <label
              htmlFor="refund-reason-input"
              className="block text-xs font-medium text-slate-700"
            >
              Refund Reason (min 3 chars)
            </label>
            <input
              id="refund-reason-input"
              type="text"
              required
              minLength={3}
              value={refundReason}
              onChange={(e) => setRefundReason(e.target.value)}
              placeholder="Appointment cancelled by clinic"
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
            />
          </div>
          <div className="flex items-end">
            <button
              type="submit"
              disabled={submittingRefund}
              className="w-full rounded-md bg-rose-700 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
            >
              {submittingRefund ? "Submitting..." : "Initiate Refund"}
            </button>
          </div>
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

      {/* Ledger Filters */}
      <form
        onSubmit={handleFilterSubmit}
        className="mb-5 grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-5"
      >
        <div>
          <label
            htmlFor="pay-kind"
            className="block text-xs font-medium text-slate-700"
          >
            Record Type
          </label>
          <select
            id="pay-kind"
            value={kindFilter}
            onChange={(e) =>
              setKindFilter(e.target.value as "ATTEMPT" | "REFUND" | "")
            }
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          >
            <option value="">All Records</option>
            <option value="ATTEMPT">Payment Attempts</option>
            <option value="REFUND">Refunds</option>
          </select>
        </div>

        <div>
          <label
            htmlFor="pay-status"
            className="block text-xs font-medium text-slate-700"
          >
            Status
          </label>
          <select
            id="pay-status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          >
            <option value="">All Statuses</option>
            <option value="CAPTURED">CAPTURED</option>
            <option value="AUTHORIZED">AUTHORIZED</option>
            <option value="FAILED">FAILED</option>
            <option value="INITIATED">INITIATED</option>
            <option value="PENDING">PENDING</option>
            <option value="PROCESSED">PROCESSED</option>
          </select>
        </div>

        <div>
          <label
            htmlFor="pay-from"
            className="block text-xs font-medium text-slate-700"
          >
            From Date
          </label>
          <input
            id="pay-from"
            type="date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
        </div>

        <div>
          <label
            htmlFor="pay-to"
            className="block text-xs font-medium text-slate-700"
          >
            To Date
          </label>
          <input
            id="pay-to"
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
            Filter Ledger
          </button>
        </div>
      </form>

      <DataState
        loading={loading}
        error={error}
        isEmpty={items.length === 0}
        loadingText="Loading payment attempts and refunds..."
        emptyTitle="No payment or refund entries found"
        emptyDescription="Try clearing date/type/status filters."
        onRetry={() => void loadPayments()}
      >
        <div className="space-y-3">
          {items.map((item) => {
            if (isRefundItem(item)) {
              const canReconcile =
                item.status === "INITIATED" || item.status === "PENDING";
              return (
                <article
                  key={`refund-${item.refundId}`}
                  className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded bg-purple-50 px-2 py-0.5 text-xs font-semibold text-purple-800">
                        REFUND
                      </span>
                      <span className="text-sm font-semibold text-slate-900">
                        {formatInrFromPaise(item.amountPaise)}
                      </span>
                      <StatusBadge status={item.status} />
                    </div>
                    <p className="mt-1 text-xs text-slate-600">
                      Appt: <span className="font-mono">{item.appointmentId}</span>{" "}
                      · Refund ID:{" "}
                      <span className="font-mono">{item.refundId}</span> · Reason:{" "}
                      {item.reason}
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500">
                      Created: {item.createdAt.slice(0, 19).replace("T", " ")}
                      {item.failureReason
                        ? ` · Failure: ${item.failureReason}`
                        : ""}
                    </p>
                  </div>

                  {canReconcile ? (
                    <button
                      type="button"
                      disabled={reconcilingRefundId === item.refundId}
                      onClick={() =>
                        void handleReconcileRefund(
                          item.appointmentId,
                          item.refundId
                        )
                      }
                      className="self-start rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
                    >
                      {reconcilingRefundId === item.refundId
                        ? "Reconciling..."
                        : "Reconcile Refund"}
                    </button>
                  ) : null}
                </article>
              );
            }

            return (
              <article
                key={`attempt-${item.attemptId}`}
                className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded bg-sky-50 px-2 py-0.5 text-xs font-semibold text-sky-800">
                      PAYMENT ATTEMPT
                    </span>
                    <span className="text-sm font-semibold text-slate-900">
                      {formatInrFromPaise(item.amountPaise)}
                    </span>
                    <StatusBadge status={item.status} />
                  </div>
                  <p className="mt-1 text-xs text-slate-600">
                    Appt: <span className="font-mono">{item.appointmentId}</span>{" "}
                    · Order:{" "}
                    <span className="font-mono">{item.razorpayOrderId}</span>
                    {item.razorpayPaymentId
                      ? ` · Pay ID: ${item.razorpayPaymentId}`
                      : ""}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Source: {item.source} · Created:{" "}
                    {item.createdAt.slice(0, 19).replace("T", " ")}
                    {item.failureDescription
                      ? ` · Error: ${item.failureDescription}`
                      : ""}
                  </p>
                </div>

                {item.status === "CAPTURED" ? (
                  <button
                    type="button"
                    onClick={() => setRefundApptId(item.appointmentId)}
                    className="self-start rounded-md border border-rose-300 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50"
                  >
                    Prepare Refund
                  </button>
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
          onLoadMore={(cursor) => void loadPayments({ cursor, append: true })}
        />
      </DataState>
    </AppShell>
  );
}

export default function AdminPaymentsPage() {
  return (
    <RoleGuard allowedRoles={["ADMIN"]}>
      <AdminPaymentsContent />
    </RoleGuard>
  );
}
