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

function PatientDashboardContent() {
  const { profile } = useAuth();
  const { unreadCount } = useNotifications();
  const appointmentsApi = useMemo(() => createAppointmentsApi(), []);

  const [appointments, setAppointments] = useState<AppointmentView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadSummary = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await appointmentsApi.listAppointments({ limit: 10 });
      setAppointments(res.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load patient dashboard");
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
    entityTypes: ["APPOINTMENT", "PAYMENT", "PRESCRIPTION", "REPORT"],
    onRefresh: () => {
      void loadSummary();
    },
  });

  const pendingCount = appointments.filter((a) => a.status === "PENDING").length;
  const confirmedCount = appointments.filter((a) => a.status === "CONFIRMED").length;

  return (
    <AppShell
      title={`Welcome back, ${profile?.name ?? "Patient"}`}
      subtitle="Book appointments, upload medical reports securely, review prescriptions, and manage Test Mode payments."
    >
      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">Recent Pending</p>
          <p className="mt-1 text-2xl font-bold text-amber-700">{pendingCount}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">Recent Confirmed</p>
          <p className="mt-1 text-2xl font-bold text-emerald-700">{confirmedCount}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">Unread Alerts</p>
          <p className="mt-1 text-2xl font-bold text-sky-700">{unreadCount}</p>
        </div>
      </div>

      <div className="mb-6 flex flex-wrap gap-3">
        <Link
          href="/patient/doctors"
          className="rounded-lg bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800"
        >
          Find Doctor & Book Slot
        </Link>
        <Link
          href="/patient/appointments"
          className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
        >
          View All Appointments
        </Link>
        <Link
          href="/patient/prescriptions"
          className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
        >
          Prescriptions
        </Link>
      </div>

      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-900">Recent Appointments</h2>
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
          loadingText="Loading recent appointments..."
          emptyTitle="No appointments booked yet"
          emptyDescription="Search approved doctors and pick an available slot to book your first visit."
          onRetry={() => void loadSummary()}
        >
          <div className="divide-y divide-slate-100">
            {appointments.map((appt) => (
              <div
                key={appt.appointmentId}
                className="flex flex-wrap items-center justify-between gap-3 py-3"
              >
                <div>
                  <p className="text-sm font-semibold text-slate-900">
                    {appt.doctorName} ({appt.specialty})
                  </p>
                  <p className="text-xs text-slate-600">
                    {appt.date} {appt.startTime}–{appt.endTime} IST
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <StatusBadge status={appt.status} />
                  <StatusBadge status={appt.paymentStatus} />
                  <Link
                    href={`/patient/appointments/${appt.appointmentId}`}
                    className="rounded-md border border-slate-300 px-3 py-1 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                  >
                    Manage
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

export default function PatientDashboardPage() {
  return (
    <RoleGuard allowedRoles={["PATIENT"]}>
      <PatientDashboardContent />
    </RoleGuard>
  );
}
