"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { PaginationControls } from "../../../components/ui/PaginationControls";
import { StatusBadge } from "../../../components/ui/StatusBadge";
import { useRealtimeEntityRefresh } from "../../../features/notifications/hooks/useNotifications";
import { createPrescriptionsApi } from "../../../features/prescriptions/services/prescriptionsApi";
import type { PrescriptionView } from "../../../lib/types/api";

function DoctorPrescriptionsContent() {
  const prescriptionsApi = useMemo(() => createPrescriptionsApi(), []);

  const [query, setQuery] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");

  const [items, setItems] = useState<PrescriptionView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPrescriptions = useCallback(
    async (opts?: { cursor?: string; append?: boolean }) => {
      if (opts?.append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await prescriptionsApi.listCallerPrescriptions({
          q: query.trim() || undefined,
          from: fromDate || undefined,
          to: toDate || undefined,
          limit: 20,
          cursor: opts?.cursor,
        });
        setItems((prev) => (opts?.append ? [...prev, ...res.items] : res.items));
        setNextCursor(res.nextCursor);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Failed to load issued prescriptions"
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [fromDate, prescriptionsApi, query, toDate]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      void loadPrescriptions();
    }, 0);
    return () => clearTimeout(id);
  }, [loadPrescriptions]);

  useRealtimeEntityRefresh({
    entityTypes: ["PRESCRIPTION"],
    onRefresh: () => {
      void loadPrescriptions();
    },
  });

  function handleSearch(e: FormEvent) {
    e.preventDefault();
    void loadPrescriptions();
  }

  return (
    <AppShell
      title="Issued Prescriptions"
      subtitle="Prescriptions issued or amended across your assigned consultations."
    >
      <form
        onSubmit={handleSearch}
        className="mb-5 grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-4"
      >
        <div>
          <label
            htmlFor="doc-rx-search"
            className="block text-xs font-medium text-slate-700"
          >
            Search Diagnosis / Medicine
          </label>
          <input
            id="doc-rx-search"
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Keyword..."
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
        </div>
        <div>
          <label
            htmlFor="doc-rx-from"
            className="block text-xs font-medium text-slate-700"
          >
            From Date
          </label>
          <input
            id="doc-rx-from"
            type="date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
        </div>
        <div>
          <label
            htmlFor="doc-rx-to"
            className="block text-xs font-medium text-slate-700"
          >
            To Date
          </label>
          <input
            id="doc-rx-to"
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
            Filter
          </button>
        </div>
      </form>

      <DataState
        loading={loading}
        error={error}
        isEmpty={items.length === 0}
        loadingText="Loading issued prescriptions..."
        emptyTitle="No prescriptions found"
        emptyDescription="Issued prescriptions for confirmed consultations will appear here."
        onRetry={() => void loadPrescriptions()}
      >
        <div className="space-y-3">
          {items.map((rx) => (
            <article
              key={rx.prescriptionId}
              className="rounded-xl border border-slate-200 bg-white p-4"
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold text-slate-900">
                      {rx.diagnosisSummary ?? "Clinical Prescription"}
                    </h2>
                    <StatusBadge status={rx.status} />
                    <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                      v{rx.currentVersion}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-600">
                    Prescribed: {rx.prescribedDate} · Patient ID:{" "}
                    <span className="font-mono">{rx.patientId}</span> · Rx ID:{" "}
                    <span className="font-mono">{rx.prescriptionId}</span>
                  </p>
                </div>

                <Link
                  href={`/doctor/appointments/${encodeURIComponent(rx.appointmentId)}`}
                  className="self-start rounded-md border border-slate-300 px-3 py-1.5 text-xs font-semibold text-sky-700 hover:bg-slate-50"
                >
                  Open Appointment Workspace
                </Link>
              </div>

              <div className="mt-3 flex flex-wrap gap-2">
                {rx.medicines.map((med, i) => (
                  <span
                    key={`${rx.prescriptionId}-chip-${i}`}
                    className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-800"
                  >
                    <span className="font-semibold">{med.name}</span> ({med.dosage},{" "}
                    {med.frequency}, {med.duration})
                  </span>
                ))}
              </div>
            </article>
          ))}
        </div>

        <PaginationControls
          hasMore={Boolean(nextCursor)}
          nextCursor={nextCursor}
          loading={loadingMore}
          itemCount={items.length}
          onLoadMore={(cursor) => void loadPrescriptions({ cursor, append: true })}
        />
      </DataState>
    </AppShell>
  );
}

export default function DoctorPrescriptionsPage() {
  return (
    <RoleGuard allowedRoles={["DOCTOR"]}>
      <DoctorPrescriptionsContent />
    </RoleGuard>
  );
}
