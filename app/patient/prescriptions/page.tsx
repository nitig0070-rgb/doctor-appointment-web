"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { PaginationControls } from "../../../components/ui/PaginationControls";
import { useRealtimeEntityRefresh } from "../../../features/notifications/hooks/useNotifications";
import { createPrescriptionsApi } from "../../../features/prescriptions/services/prescriptionsApi";
import type { PrescriptionView } from "../../../lib/types/api";

function PatientPrescriptionsContent() {
  const api = useMemo(() => createPrescriptionsApi(), []);

  const [items, setItems] = useState<PrescriptionView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");

  const load = useCallback(
    async (cursor?: string) => {
      if (cursor) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await api.listCallerPrescriptions({ q, limit: 20, cursor });
        setItems((prev) => (cursor ? [...prev, ...res.items] : res.items));
        setNextCursor(res.nextCursor);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load prescriptions");
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [api, q]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      void load();
    }, 0);
    return () => clearTimeout(id);
  }, [load]);

  useRealtimeEntityRefresh({
    entityTypes: ["PRESCRIPTION"],
    onRefresh: () => {
      void load();
    },
  });

  return (
    <AppShell
      title="My Prescriptions"
      subtitle="View active prescriptions and inspect appointment amendment versions."
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void load();
        }}
        className="mb-6 flex flex-wrap gap-3 rounded-xl border border-slate-200 bg-white p-4"
      >
        <input
          type="search"
          aria-label="Search prescriptions"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search medicine or diagnosis..."
          className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm"
        />
        <button
          type="submit"
          className="rounded-lg bg-sky-700 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-800"
        >
          Search
        </button>
      </form>

      <DataState
        loading={loading}
        error={error}
        isEmpty={items.length === 0}
        loadingText="Loading prescriptions..."
        emptyTitle="No prescriptions yet"
        onRetry={() => void load()}
      >
        <div className="space-y-3">
          {items.map((rx) => (
            <article
              key={rx.prescriptionId}
              className="rounded-xl border border-slate-200 bg-white p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-bold text-slate-900">
                    Prescription v{rx.currentVersion} · {rx.prescribedDate}
                  </h2>
                  <p className="text-xs text-slate-600">Appointment: {rx.appointmentId}</p>
                </div>
                <Link
                  href={`/patient/appointments/${rx.appointmentId}`}
                  className="rounded-md border border-slate-300 px-3 py-1 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                >
                  Open Appointment
                </Link>
              </div>
              {rx.diagnosisSummary ? (
                <p className="mt-2 text-xs text-slate-700">Diagnosis: {rx.diagnosisSummary}</p>
              ) : null}
              <ul className="mt-2 space-y-1 text-xs text-slate-700">
                {rx.medicines.map((m, idx) => (
                  <li key={`${rx.prescriptionId}-${idx}`}>
                    • {m.name} ({m.dosage}, {m.frequency}, {m.duration})
                  </li>
                ))}
              </ul>
            </article>
          ))}
        </div>

        <PaginationControls
          hasMore={Boolean(nextCursor)}
          nextCursor={nextCursor}
          loading={loadingMore}
          itemCount={items.length}
          onLoadMore={(c) => void load(c)}
        />
      </DataState>
    </AppShell>
  );
}

export default function PatientPrescriptionsPage() {
  return (
    <RoleGuard allowedRoles={["PATIENT"]}>
      <PatientPrescriptionsContent />
    </RoleGuard>
  );
}
