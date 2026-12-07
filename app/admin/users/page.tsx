"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { PaginationControls } from "../../../components/ui/PaginationControls";
import { StatusBadge } from "../../../components/ui/StatusBadge";
import { createAdminApi } from "../../../features/admin/services/adminApi";
import { useAuth } from "../../../features/auth/hooks/useAuth";
import type {
  AdminUserSummaryView,
  ApprovalStatus,
  UserRole,
} from "../../../lib/types/api";

function AdminUsersContent() {
  const adminApi = useMemo(() => createAdminApi(), []);
  const { profile: currentAdmin } = useAuth();

  const [roleFilter, setRoleFilter] = useState<UserRole | "">("");
  const [statusFilter, setStatusFilter] = useState<ApprovalStatus | "">("");
  const [searchQuery, setSearchQuery] = useState("");

  const [users, setUsers] = useState<AdminUserSummaryView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Doctor promotion helper form when promoting a user who lacks a doctor profile
  const [promotingUser, setPromotingUser] = useState<AdminUserSummaryView | null>(null);
  const [specialty, setSpecialty] = useState("General Medicine");
  const [qualifications, setQualifications] = useState("MBBS, MD");
  const [experienceYears, setExperienceYears] = useState("5");
  const [consultationFeeInr, setConsultationFeeInr] = useState("500");

  const loadUsers = useCallback(
    async (opts?: { cursor?: string; append?: boolean }) => {
      if (opts?.append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await adminApi.listUsers({
          role: roleFilter || undefined,
          approvalStatus: statusFilter || undefined,
          q: searchQuery.trim() || undefined,
          limit: 20,
          cursor: opts?.cursor,
        });
        setUsers((prev) =>
          opts?.append ? [...prev, ...res.items] : res.items
        );
        setNextCursor(res.nextCursor);
        setHasMore(res.hasMore);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to load user accounts"
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [adminApi, roleFilter, searchQuery, statusFilter]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      void loadUsers();
    }, 0);
    return () => clearTimeout(id);
  }, [loadUsers]);

  function handleFilterSubmit(e: FormEvent) {
    e.preventDefault();
    void loadUsers();
  }

  async function handleStatusToggle(
    user: AdminUserSummaryView,
    nextStatus: "ACTIVE" | "SUSPENDED"
  ) {
    setBusyUserId(user.userId);
    setActionError(null);
    setActionMessage(null);
    try {
      const updated = await adminApi.updateUserStatus(user.userId, {
        approvalStatus: nextStatus,
      });
      setUsers((prev) =>
        prev.map((u) => (u.userId === user.userId ? updated : u))
      );
      setActionMessage(
        `Updated ${updated.name} (${updated.role}) account status to ${updated.approvalStatus}.`
      );
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to update account status"
      );
    } finally {
      setBusyUserId(null);
    }
  }

  async function handleRoleChange(user: AdminUserSummaryView, targetRole: UserRole) {
    if (user.role === targetRole) return;
    if (targetRole === "DOCTOR" && !user.doctorId) {
      setPromotingUser(user);
      return;
    }

    setBusyUserId(user.userId);
    setActionError(null);
    setActionMessage(null);
    try {
      const updated = await adminApi.updateUserRole(user.userId, {
        role: targetRole,
      });
      setUsers((prev) =>
        prev.map((u) => (u.userId === user.userId ? updated : u))
      );
      setActionMessage(`Updated ${updated.name} role to ${updated.role}.`);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to update user role"
      );
    } finally {
      setBusyUserId(null);
    }
  }

  async function handlePromoteDoctorSubmit(e: FormEvent) {
    e.preventDefault();
    if (!promotingUser) return;
    setBusyUserId(promotingUser.userId);
    setActionError(null);
    setActionMessage(null);
    try {
      const updated = await adminApi.updateUserRole(promotingUser.userId, {
        role: "DOCTOR",
        doctorProfile: {
          specialty: specialty.trim(),
          qualifications: qualifications.trim(),
          experienceYears: Number(experienceYears),
          consultationFeeInr: Number(consultationFeeInr),
        },
      });
      setUsers((prev) =>
        prev.map((u) => (u.userId === promotingUser.userId ? updated : u))
      );
      setActionMessage(
        `Promoted ${updated.name} to DOCTOR (${updated.doctorId ?? "approved"}).`
      );
      setPromotingUser(null);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to promote user to DOCTOR"
      );
    } finally {
      setBusyUserId(null);
    }
  }

  return (
    <AppShell
      title="User Accounts & Role Management"
      subtitle="Manage patients, clinicians, and administrators; activate or suspend accounts and control authoritative role assignments."
    >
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

      {promotingUser ? (
        <form
          onSubmit={handlePromoteDoctorSubmit}
          className="mb-6 rounded-xl border border-sky-200 bg-white p-5"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">
              Doctor Profile Required for {promotingUser.name}
            </h2>
            <button
              type="button"
              onClick={() => setPromotingUser(null)}
              className="text-xs font-semibold text-slate-600 hover:text-slate-900"
            >
              Cancel
            </button>
          </div>
          <p className="mt-1 text-xs text-slate-600">
            Provide clinical details to create an approved Doctor profile for{" "}
            <span className="font-medium">{promotingUser.email}</span>.
          </p>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label
                htmlFor="promote-specialty"
                className="block text-xs font-medium text-slate-700"
              >
                Specialty
              </label>
              <input
                id="promote-specialty"
                type="text"
                required
                value={specialty}
                onChange={(e) => setSpecialty(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </div>
            <div>
              <label
                htmlFor="promote-qual"
                className="block text-xs font-medium text-slate-700"
              >
                Qualifications
              </label>
              <input
                id="promote-qual"
                type="text"
                required
                value={qualifications}
                onChange={(e) => setQualifications(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </div>
            <div>
              <label
                htmlFor="promote-exp"
                className="block text-xs font-medium text-slate-700"
              >
                Experience (Years)
              </label>
              <input
                id="promote-exp"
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
                htmlFor="promote-fee"
                className="block text-xs font-medium text-slate-700"
              >
                Consultation Fee (INR)
              </label>
              <input
                id="promote-fee"
                type="number"
                min={50}
                max={50000}
                required
                value={consultationFeeInr}
                onChange={(e) => setConsultationFeeInr(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </div>
          </div>
          <div className="mt-4 flex gap-2">
            <button
              type="submit"
              disabled={busyUserId === promotingUser.userId}
              className="rounded-md bg-emerald-700 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
            >
              {busyUserId === promotingUser.userId
                ? "Promoting..."
                : "Confirm Promotion to DOCTOR"}
            </button>
          </div>
        </form>
      ) : null}

      <form
        onSubmit={handleFilterSubmit}
        className="mb-5 grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-4"
      >
        <div>
          <label
            htmlFor="user-role-filter"
            className="block text-xs font-medium text-slate-700"
          >
            Role
          </label>
          <select
            id="user-role-filter"
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value as UserRole | "")}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          >
            <option value="">All roles</option>
            <option value="PATIENT">PATIENT</option>
            <option value="DOCTOR">DOCTOR</option>
            <option value="ADMIN">ADMIN</option>
          </select>
        </div>
        <div>
          <label
            htmlFor="user-status-filter"
            className="block text-xs font-medium text-slate-700"
          >
            Account Status
          </label>
          <select
            id="user-status-filter"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as ApprovalStatus | "")}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          >
            <option value="">All statuses</option>
            <option value="ACTIVE">ACTIVE</option>
            <option value="APPROVED">APPROVED</option>
            <option value="PENDING_APPROVAL">PENDING APPROVAL</option>
            <option value="REJECTED">REJECTED</option>
            <option value="SUSPENDED">SUSPENDED</option>
          </select>
        </div>
        <div>
          <label
            htmlFor="user-search-input"
            className="block text-xs font-medium text-slate-700"
          >
            Search Name, Email, or ID
          </label>
          <input
            id="user-search-input"
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="e.g., asha@example.com"
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
        </div>
        <div className="flex items-end">
          <button
            type="submit"
            className="w-full rounded-md bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800"
          >
            Filter Users
          </button>
        </div>
      </form>

      <DataState
        loading={loading}
        error={error}
        isEmpty={users.length === 0}
        loadingText="Loading user accounts..."
        emptyTitle="No matching accounts"
        emptyDescription="Adjust role, status, or search filters to view accounts."
        onRetry={() => void loadUsers()}
      >
        <div className="space-y-3">
          {users.map((user) => {
            const isSelf = currentAdmin?.userId === user.userId;
            return (
              <article
                key={user.userId}
                className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold text-slate-900">
                      {user.name}
                    </h2>
                    <StatusBadge status={user.role} />
                    <StatusBadge status={user.approvalStatus} />
                    {isSelf ? (
                      <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                        You
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 text-xs text-slate-600">
                    {user.email} · {user.emailVerified ? "Email verified" : user.status}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    User ID: <span className="font-mono">{user.userId}</span>
                    {user.doctorId ? (
                      <>
                        {" "}
                        · Doctor ID: <span className="font-mono">{user.doctorId}</span>
                      </>
                    ) : null}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <label className="text-xs text-slate-600">
                    <span className="sr-only">Assign role for {user.name}</span>
                    <select
                      aria-label={`Assign role for ${user.name}`}
                      value={user.role}
                      disabled={busyUserId === user.userId || isSelf || !user.emailVerified}
                      onChange={(e) =>
                        void handleRoleChange(user, e.target.value as UserRole)
                      }
                      className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 disabled:opacity-50"
                    >
                      <option value="PATIENT">PATIENT</option>
                      <option value="DOCTOR">DOCTOR</option>
                      <option value="ADMIN">ADMIN</option>
                    </select>
                  </label>

                  {user.approvalStatus === "SUSPENDED" ? (
                    user.role !== "DOCTOR" ? (
                      <button
                        type="button"
                        disabled={busyUserId === user.userId}
                        onClick={() => void handleStatusToggle(user, "ACTIVE")}
                        className="rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                      >
                        Activate
                      </button>
                    ) : null
                  ) : (
                    <button
                      type="button"
                      disabled={busyUserId === user.userId || isSelf}
                      onClick={() => void handleStatusToggle(user, "SUSPENDED")}
                      className="rounded-md border border-rose-300 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                    >
                      Suspend
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>

        <PaginationControls
          hasMore={hasMore}
          nextCursor={nextCursor}
          loading={loadingMore}
          itemCount={users.length}
          onLoadMore={(cursor) => void loadUsers({ cursor, append: true })}
        />
      </DataState>
    </AppShell>
  );
}

export default function AdminUsersPage() {
  return (
    <RoleGuard allowedRoles={["ADMIN"]}>
      <AdminUsersContent />
    </RoleGuard>
  );
}
