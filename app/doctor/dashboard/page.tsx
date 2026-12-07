"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { StatusBadge } from "../../../components/ui/StatusBadge";
import { createAppointmentsApi } from "../../../features/appointments/services/appointmentsApi";
import { useAuth } from "../../../features/auth/hooks/useAuth";
import {
  useNotifications,
  useRealtimeEntityRefresh,
} from "../../../features/notifications/hooks/useNotifications";
import type { AppointmentView } from "../../../lib/types/api";

function DoctorDashboardContent() {
  const { profile } = useAuth();
  const { unreadCount } = useNotifications();
  const appointmentsApi = useMemo(() => createAppointmentsApi(), []);

  const [appointments, setAppointments] = useState<AppointmentView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadSummary = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await appointmentsApi.listAppointments({ limit: 12 });
      setAppointments(res.items);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load doctor dashboard"
      );
    } finally {
      setLoading(false);
    }
  }, [appointmentsApi]);

  useEffect(() => {
    const id = setTimeout(() => {
      void loadSummary();
    }, 0);
    return () => clearTimeout(id);
  }, [loadSummary]);

  useRealtimeEntityRefresh({
    entityTypes: ["APPOINTMENT", "PAYMENT", "REPORT"],
    onRefresh: () => {
      void loadSummary();
    },
  });

  async function handleQuickTransition(
    appointmentId: string,
    status: "CONFIRMED" | "REJECTED" | "COMPLETED"
  ) {
    setBusyId(appointmentId);
    setActionError(null);
    try {
      const updated = await appointmentsApi.transitionStatus(appointmentId, {
        status,
      });
      setAppointments((prev) =>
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

  const pendingCount = appointments.filter((a) => a.status === "PENDING").length;
  const confirmedCount = appointments.filter(
    (a) => a.status === "CONFIRMED"
  ).length;

  return (
    <AppShell
      title={`Welcome, Dr. ${profile?.name ?? "Doctor"}`}
      subtitle="Manage consultation availability slots, confirm assigned appointments, review medical reports, and issue versioned prescriptions."
    >
      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">
            Pending Action (Recent)
          </p>
          <p className="mt-1 text-2xl font-bold text-amber-700">
            {pendingCount}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">
            Confirmed Consultations
          </p>
          <p className="mt-1 text-2xl font-bold text-emerald-700">
            {confirmedCount}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">Unread Alerts</p>
          <p className="mt-1 text-2xl font-bold text-sky-700">{unreadCount}</p>
        </div>
      </div>

      <div className="mb-6 flex flex-wrap gap-3">
        <Link
          href="/doctor/slots"
          className="rounded-lg bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800"
        >
          Manage Schedule Slots
        </Link>
        <Link
          href="/doctor/appointments"
          className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
        >
          All Assigned Appointments
        </Link>
        <Link
          href="/doctor/patients"
          className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
        >
          Authorized Patients
        </Link>
        <Link
          href="/doctor/prescriptions"
          className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
        >
          Issued Prescriptions
        </Link>
        <Link
          href="/doctor/profile"
          className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
        >
          Manage Doctor Profile
        </Link>
      </div>

      {actionError ? (
        <div
          role="alert"
          className="mb-4 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900"
        >
          {actionError}
        </div>
      ) : null}

      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-900">
            Recent Assigned Appointments
          </h2>
          <button
            type="button"
            onClick={() => void loadSummary()}
            className="text-xs font-semibold text-sky-700 hover:underline"
          >
            Refresh
          </button>
        </div>

        <DataState
          loading={loading}
          error={error}
          isEmpty={appointments.length === 0}
          loadingText="Loading assigned appointments..."
          emptyTitle="No appointments assigned yet"
          emptyDescription="Publish available time slots so patients can book consultations."
          onRetry={() => void loadSummary()}
        >
          <div className="divide-y divide-slate-200">
            {appointments.map((appt) => (
              <div
                key={appt.appointmentId}
                className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between"
              >
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-slate-900">
                      {appt.patientName}
                    </span>
                    <StatusBadge status={appt.status} />
                    <StatusBadge status={appt.paymentStatus} />
                  </div>
                  <p className="mt-1 text-xs text-slate-600">
                    {appt.date} · {appt.startTime}–{appt.endTime} IST
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {appt.status === "PENDING" ? (
                    <>
                      <button
                        type="button"
                        disabled={busyId === appt.appointmentId}
                        onClick={() =>
                          void handleQuickTransition(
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
                          void handleQuickTransition(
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
                        void handleQuickTransition(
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
                    Clinical Workspace
                  </Link>
                </div>
              </div>
            ))}
          </div>
        </DataState>
      </section>
    </AppShell>
  );
}

export default function DoctorDashboardPage() {
  return (
    <RoleGuard allowedRoles={["DOCTOR"]}>
      <DoctorDashboardContent />
    </RoleGuard>
  );
}
