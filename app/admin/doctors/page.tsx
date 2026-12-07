"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { PaginationControls } from "../../../components/ui/PaginationControls";
import { StatusBadge } from "../../../components/ui/StatusBadge";
import { createAdminApi } from "../../../features/admin/services/adminApi";
import { useRealtimeEntityRefresh } from "../../../features/notifications/hooks/useNotifications";
import type {
  DoctorApprovalStatus,
  DoctorProfileView,
} from "../../../lib/types/api";

function AdminDoctorsContent() {
  const adminApi = useMemo(() => createAdminApi(), []);

  // Directory filters
  const [statusFilter, setStatusFilter] = useState<DoctorApprovalStatus | "">("");
  const [searchQuery, setSearchQuery] = useState("");
  const [specialtyFilter, setSpecialtyFilter] = useState("");

  const [doctors, setDoctors] = useState<DoctorProfileView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Onboarding form
  const [showOnboard, setShowOnboard] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [specialty, setSpecialty] = useState("");
  const [qualifications, setQualifications] = useState("");
  const [experienceYears, setExperienceYears] = useState("5");
  const [consultationFeeInr, setConsultationFeeInr] = useState("500");
  const [creating, setCreating] = useState(false);

  // Governance actions
  const [governanceReason, setGovernanceReason] = useState("");
  const [busyDoctorId, setBusyDoctorId] = useState<string | null>(null);
  const [reconciling, setReconciling] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadDoctors = useCallback(
    async (opts?: { cursor?: string; append?: boolean }) => {
      if (opts?.append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await adminApi.listAdminDoctors({
          status: statusFilter || undefined,
          q: searchQuery.trim() || undefined,
          specialty: specialtyFilter.trim() || undefined,
          limit: 20,
          cursor: opts?.cursor,
        });
        setDoctors((prev) =>
          opts?.append ? [...prev, ...res.items] : res.items
        );
        setNextCursor(res.nextCursor);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to load doctor directory"
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [adminApi, searchQuery, specialtyFilter, statusFilter]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      void loadDoctors();
    }, 0);
    return () => clearTimeout(id);
  }, [loadDoctors]);

  useRealtimeEntityRefresh({
    entityTypes: ["DOCTOR"],
    onRefresh: () => {
      void loadDoctors();
    },
  });

  function handleFilterSubmit(e: FormEvent) {
    e.preventDefault();
    void loadDoctors();
  }

  async function handleOnboardSubmit(e: FormEvent) {
    e.preventDefault();
    setCreating(true);
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await adminApi.createDoctorByAdmin({
        name: name.trim(),
        email: email.trim(),
        specialty: specialty.trim(),
        qualifications: qualifications.trim(),
        experienceYears: Number(experienceYears),
        consultationFeeInr: Number(consultationFeeInr),
      });
      setActionMessage(
        `${res.created ? "Onboarded" : "Located existing"} Dr. ${res.doctor.name} (${res.doctor.approvalStatus}).`
      );
      setName("");
      setEmail("");
      setSpecialty("");
      setQualifications("");
      setExperienceYears("5");
      setConsultationFeeInr("500");
      setShowOnboard(false);
      await loadDoctors();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to onboard doctor"
      );
    } finally {
      setCreating(false);
    }
  }

  async function handleApprovalChange(
    doctorId: string,
    approvalStatus: "APPROVED" | "SUSPENDED" | "REJECTED"
  ) {
    const trimmedReason = governanceReason.trim();
    if (trimmedReason && (trimmedReason.length < 2 || trimmedReason.length > 200)) {
      setActionError("Governance note must be between 2 and 200 characters.");
      return;
    }
    setBusyDoctorId(doctorId);
    setActionError(null);
    setActionMessage(null);
    try {
      const updated = await adminApi.updateDoctorApproval(doctorId, {
        approvalStatus,
        reason: trimmedReason || undefined,
      });
      setDoctors((prev) =>
        prev.map((d) => (d.doctorId === doctorId ? updated : d))
      );
      setGovernanceReason("");
      setActionMessage(
        `Updated Dr. ${updated.name} status to ${updated.approvalStatus}.`
      );
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to update doctor status"
      );
    } finally {
      setBusyDoctorId(null);
    }
  }

  async function handleReconcileSync() {
    setReconciling(true);
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await adminApi.reconcileDoctorSync();
      setActionMessage(
        `Cognito sync reconciliation complete: ${res.resolved} resolved, ${res.failed} failed, ${res.remaining} remaining.`
      );
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to reconcile Cognito sync"
      );
    } finally {
      setReconciling(false);
    }
  }

  return (
    <AppShell
      title="Doctor Onboarding & Governance"
      subtitle="Onboard doctors, review approval status, suspend or reactivate accounts, and reconcile Cognito sync tasks."
    >
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setShowOnboard((prev) => !prev)}
            className="rounded-lg bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800"
          >
            {showOnboard ? "Close Onboarding Form" : "+ Onboard New Doctor"}
          </button>
          <button
            type="button"
            disabled={reconciling}
            onClick={() => void handleReconcileSync()}
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
          >
            {reconciling ? "Reconciling..." : "Reconcile Cognito Sync"}
          </button>
        </div>
      </div>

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

      {showOnboard ? (
        <form
          onSubmit={handleOnboardSubmit}
          className="mb-6 space-y-4 rounded-xl border border-sky-200 bg-white p-5"
        >
          <h2 className="text-base font-semibold text-slate-900">
            Onboard Doctor Account
          </h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <label
                htmlFor="doc-name"
                className="block text-xs font-medium text-slate-700"
              >
                Full Name
              </label>
              <input
                id="doc-name"
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Asha Nair"
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </div>
            <div>
              <label
                htmlFor="doc-email"
                className="block text-xs font-medium text-slate-700"
              >
                Email Address
              </label>
              <input
                id="doc-email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="doctor@clinic.example"
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </div>
            <div>
              <label
                htmlFor="doc-specialty"
                className="block text-xs font-medium text-slate-700"
              >
                Specialty
              </label>
              <input
                id="doc-specialty"
                type="text"
                required
                value={specialty}
                onChange={(e) => setSpecialty(e.target.value)}
                placeholder="Cardiology"
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </div>
            <div>
              <label
                htmlFor="doc-qual"
                className="block text-xs font-medium text-slate-700"
              >
                Qualifications
              </label>
              <input
                id="doc-qual"
                type="text"
                required
                value={qualifications}
                onChange={(e) => setQualifications(e.target.value)}
                placeholder="MBBS, MD"
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </div>
            <div>
              <label
                htmlFor="doc-exp"
                className="block text-xs font-medium text-slate-700"
              >
                Experience (Years)
              </label>
              <input
                id="doc-exp"
                type="number"
                min={0}
                max={70}
                required
                value={experienceYears}
                onChange={(e) => setExperienceYears(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </div>
            <div>
              <label
                htmlFor="doc-fee"
                className="block text-xs font-medium text-slate-700"
              >
                Consultation Fee (INR)
              </label>
              <input
                id="doc-fee"
                type="number"
                min={100}
                max={50000}
                required
                value={consultationFeeInr}
                onChange={(e) => setConsultationFeeInr(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </div>
          </div>
          <button
            type="submit"
            disabled={creating}
            className="rounded-md bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
          >
            {creating ? "Creating..." : "Create Doctor Profile"}
          </button>
        </form>
      ) : null}

      <form
        onSubmit={handleFilterSubmit}
        className="mb-5 grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-4"
      >
        <div>
          <label
            htmlFor="admin-doc-status"
            className="block text-xs font-medium text-slate-700"
          >
            Approval Status
          </label>
          <select
            id="admin-doc-status"
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(e.target.value as DoctorApprovalStatus | "")
            }
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          >
            <option value="">All Statuses</option>
            <option value="PENDING_APPROVAL">PENDING_APPROVAL</option>
            <option value="APPROVED">APPROVED</option>
            <option value="REJECTED">REJECTED</option>
            <option value="SUSPENDED">SUSPENDED</option>
          </select>
        </div>

        <div>
          <label
            htmlFor="admin-doc-q"
            className="block text-xs font-medium text-slate-700"
          >
            Name / Email Search
          </label>
          <input
            id="admin-doc-q"
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Keyword..."
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
        </div>

        <div>
          <label
            htmlFor="admin-doc-spec"
            className="block text-xs font-medium text-slate-700"
          >
            Specialty
          </label>
          <input
            id="admin-doc-spec"
            type="text"
            value={specialtyFilter}
            onChange={(e) => setSpecialtyFilter(e.target.value)}
            placeholder="e.g., Cardiology"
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

      <div className="mb-4 rounded-xl border border-slate-200 bg-white p-4">
        <label
          htmlFor="governance-reason"
          className="block text-xs font-medium text-slate-700"
        >
          Optional Governance Note (applied to next Approve / Suspend action)
        </label>
        <input
          id="governance-reason"
          type="text"
          minLength={2}
          maxLength={200}
          value={governanceReason}
          onChange={(e) => setGovernanceReason(e.target.value)}
          placeholder="e.g., Credentials verified or temporary suspension reason"
          className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
        />
      </div>

      <DataState
        loading={loading}
        error={error}
        isEmpty={doctors.length === 0}
        loadingText="Loading doctors..."
        emptyTitle="No doctors found"
        emptyDescription="Onboard a doctor or adjust the status/specialty filters."
        onRetry={() => void loadDoctors()}
      >
        <div className="space-y-3">
          {doctors.map((doc) => (
            <article
              key={doc.doctorId}
              className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold text-slate-900">
                    Dr. {doc.name}
                  </h2>
                  <StatusBadge status={doc.approvalStatus} />
                </div>
                <p className="mt-1 text-xs text-slate-600">
                  {doc.specialty} · {doc.qualifications} ·{" "}
                  {doc.experienceYears} yrs · Fee: ₹{doc.consultationFeeInr}
                </p>
                <p className="mt-0.5 text-xs text-slate-500">
                  {doc.email} · Doctor ID:{" "}
                  <span className="font-mono">{doc.doctorId}</span>
                </p>
              </div>

              <div className="flex flex-wrap gap-2">
                {doc.approvalStatus !== "APPROVED" ? (
                  <button
                    type="button"
                    disabled={busyDoctorId === doc.doctorId}
                    onClick={() =>
                      void handleApprovalChange(doc.doctorId, "APPROVED")
                    }
                    className="rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                  >
                    Approve
                  </button>
                ) : null}

                {doc.approvalStatus === "PENDING_APPROVAL" ? (
                  <button
                    type="button"
                    disabled={busyDoctorId === doc.doctorId}
                    onClick={() =>
                      void handleApprovalChange(doc.doctorId, "REJECTED")
                    }
                    className="rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-50 disabled:opacity-50"
                  >
                    Reject
                  </button>
                ) : null}

                {doc.approvalStatus !== "SUSPENDED" ? (
                  <button
                    type="button"
                    disabled={busyDoctorId === doc.doctorId}
                    onClick={() =>
                      void handleApprovalChange(doc.doctorId, "SUSPENDED")
                    }
                    className="rounded-md border border-rose-300 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                  >
                    Suspend
                  </button>
                ) : null}
              </div>
            </article>
          ))}
        </div>

        <PaginationControls
          hasMore={Boolean(nextCursor)}
          nextCursor={nextCursor}
          loading={loadingMore}
          itemCount={doctors.length}
          onLoadMore={(cursor) => void loadDoctors({ cursor, append: true })}
        />
      </DataState>
    </AppShell>
  );
}

export default function AdminDoctorsPage() {
  return (
    <RoleGuard allowedRoles={["ADMIN"]}>
      <AdminDoctorsContent />
    </RoleGuard>
  );
}
