"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { PaginationControls } from "../../../components/ui/PaginationControls";
import { StatusBadge } from "../../../components/ui/StatusBadge";
import { createDoctorsApi } from "../../../features/doctors/services/doctorsApi";
import type { DoctorAuthorizedPatientView } from "../../../lib/types/api";

function DoctorPatientsContent() {
  const doctorsApi = useMemo(() => createDoctorsApi(), []);
  const [searchQuery, setSearchQuery] = useState("");
  const [patients, setPatients] = useState<DoctorAuthorizedPatientView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPatients = useCallback(
    async (opts?: { cursor?: string; append?: boolean; queryOverride?: string }) => {
      if (opts?.append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await doctorsApi.listAuthorizedPatients({
          q: (opts?.queryOverride ?? searchQuery).trim() || undefined,
          limit: 20,
          cursor: opts?.cursor,
        });
        setPatients((prev) =>
          opts?.append ? [...prev, ...res.items] : res.items
        );
        setNextCursor(res.nextCursor);
        setHasMore(res.hasMore);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Failed to load authorized patients"
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [doctorsApi, searchQuery]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      void loadPatients();
    }, 0);
    return () => clearTimeout(id);
  }, [loadPatients]);

  function handleSearchSubmit(e: FormEvent) {
    e.preventDefault();
    void loadPatients();
  }

  return (
    <AppShell
      title="Authorized Patients"
      subtitle="View patients with consultations assigned to you and open their appointment workspaces to inspect uploaded reports and issue prescriptions."
    >
      <form
        onSubmit={handleSearchSubmit}
        className="mb-5 flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-end"
      >
        <div className="flex-1">
          <label
            htmlFor="doctor-patients-search"
            className="block text-xs font-medium text-slate-700"
          >
            Search by patient name or ID
          </label>
          <input
            id="doctor-patients-search"
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="e.g., Asha Verma"
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
        </div>
        <button
          type="submit"
          className="rounded-md bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800"
        >
          Search Patients
        </button>
      </form>

      <DataState
        loading={loading}
        error={error}
        isEmpty={patients.length === 0}
        loadingText="Loading authorized patients..."
        emptyTitle="No authorized patients yet"
        emptyDescription="Patients appear here once they book an appointment with your clinic profile."
        onRetry={() => void loadPatients()}
      >
        <div className="space-y-3">
          {patients.map((patient) => (
            <article
              key={patient.patientId}
              className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold text-slate-900">
                    {patient.patientName}
                  </h2>
                  <StatusBadge status={patient.latestStatus} />
                </div>
                <p className="mt-1 text-xs text-slate-600">
                  Total consultations: <span className="font-semibold">{patient.appointmentCount}</span>{" "}
                  · Latest: {patient.latestAppointmentDate} at {patient.latestStartTime} IST
                </p>
                <p className="mt-0.5 text-xs text-slate-500">
                  Patient ID: <span className="font-mono">{patient.patientId}</span>
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Link
                  href={`/doctor/appointments/${encodeURIComponent(patient.latestAppointmentId)}`}
                  className="rounded-md bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-800"
                >
                  Open Latest Consultation & Reports
                </Link>
                <Link
                  href="/doctor/appointments"
                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                >
                  All Appointments
                </Link>
              </div>
            </article>
          ))}
        </div>

        <PaginationControls
          hasMore={hasMore}
          nextCursor={nextCursor}
          loading={loadingMore}
          itemCount={patients.length}
          onLoadMore={(cursor) => void loadPatients({ cursor, append: true })}
        />
      </DataState>
    </AppShell>
  );
}

export default function DoctorPatientsPage() {
  return (
    <RoleGuard allowedRoles={["DOCTOR"]}>
      <DoctorPatientsContent />
    </RoleGuard>
  );
}
