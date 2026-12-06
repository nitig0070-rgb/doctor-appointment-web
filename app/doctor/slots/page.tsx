"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { StatusBadge } from "../../../components/ui/StatusBadge";
import { useAuth } from "../../../features/auth/hooks/useAuth";
import { createDoctorsApi } from "../../../features/doctors/services/doctorsApi";
import type { DoctorSlotView } from "../../../lib/types/api";
import {
  getClinicTodayIstDate,
  validateDoctorSlotInput,
} from "../../../lib/validation/clinic";

function DoctorSlotsContent() {
  const { profile } = useAuth();
  const doctorsApi = useMemo(() => createDoctorsApi(), []);

  const [selectedDate, setSelectedDate] = useState(getClinicTodayIstDate());
  const [startTime, setStartTime] = useState("10:00");
  const [endTime, setEndTime] = useState("10:30");

  const [slots, setSlots] = useState<DoctorSlotView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);

  const doctorId = profile?.doctorId ?? "";

  const loadSlots = useCallback(async () => {
    if (!doctorId) {
      setLoading(false);
      setError("Doctor ID is missing on your authoritative profile.");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await doctorsApi.getDoctorSlotsForDate(doctorId, selectedDate);
      setSlots(res.slots);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load slots");
    } finally {
      setLoading(false);
    }
  }, [doctorId, doctorsApi, selectedDate]);

  useEffect(() => {
    const id = setTimeout(() => {
      void loadSlots();
    }, 0);
    return () => clearTimeout(id);
  }, [loadSlots]);

  async function handleCreateSlot(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);

    const validation = validateDoctorSlotInput({
      date: selectedDate,
      startTime,
      endTime,
    });
    if (!validation.ok) {
      setFormError(validation.message);
      return;
    }

    setSubmitting(true);
    try {
      await doctorsApi.createDoctorSlot({
        date: selectedDate,
        startTime: startTime.trim(),
        endTime: endTime.trim(),
      });
      setFormSuccess(
        `Created slot ${selectedDate} ${startTime.trim()}–${endTime.trim()} IST.`
      );
      await loadSlots();
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : "Failed to create slot"
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDeleteSlot(slot: DoctorSlotView) {
    const key = `${slot.date}#${slot.startTime}`;
    setDeletingKey(key);
    setFormError(null);
    setFormSuccess(null);
    try {
      await doctorsApi.deleteDoctorSlot(slot.date, slot.startTime);
      setSlots((prev) => prev.filter((s) => s.slotId !== slot.slotId));
      setFormSuccess(
        `Removed unbooked slot ${slot.date} ${slot.startTime}–${slot.endTime}.`
      );
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : "Failed to delete slot"
      );
    } finally {
      setDeletingKey(null);
    }
  }

  return (
    <AppShell
      title="Consultation Schedule Slots"
      subtitle="Publish 15–120 minute slots between 08:00 and 20:00 Asia/Kolkata. Booked slots cannot be deleted."
    >
      <div className="grid gap-6 lg:grid-cols-3">
        <section className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-1">
          <h2 className="text-base font-semibold text-slate-900">
            Create New Slot
          </h2>
          <form onSubmit={handleCreateSlot} className="mt-4 space-y-4">
            <div>
              <label
                htmlFor="slot-date"
                className="block text-xs font-medium text-slate-700"
              >
                Clinic Date (IST)
              </label>
              <input
                id="slot-date"
                type="date"
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value)}
                required
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="slot-start"
                  className="block text-xs font-medium text-slate-700"
                >
                  Start (HH:MM)
                </label>
                <input
                  id="slot-start"
                  type="time"
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  required
                  className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
                />
              </div>
              <div>
                <label
                  htmlFor="slot-end"
                  className="block text-xs font-medium text-slate-700"
                >
                  End (HH:MM)
                </label>
                <input
                  id="slot-end"
                  type="time"
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                  required
                  className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
                />
              </div>
            </div>

            {formError ? (
              <p
                role="alert"
                className="rounded-md bg-rose-50 p-2.5 text-xs text-rose-800"
              >
                {formError}
              </p>
            ) : null}
            {formSuccess ? (
              <p
                role="status"
                className="rounded-md bg-emerald-50 p-2.5 text-xs text-emerald-800"
              >
                {formSuccess}
              </p>
            ) : null}

            <button
              type="submit"
              disabled={submitting}
              className="w-full rounded-md bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
            >
              {submitting ? "Publishing..." : "Publish Slot"}
            </button>
          </form>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-2">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Slots on {selectedDate}
              </h2>
              <p className="text-xs text-slate-500">Timezone: Asia/Kolkata</p>
            </div>
            <button
              type="button"
              onClick={() => void loadSlots()}
              className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
            >
              Refresh
            </button>
          </div>

          <DataState
            loading={loading}
            error={error}
            isEmpty={slots.length === 0}
            loadingText="Loading consultation slots..."
            emptyTitle="No slots configured for this date"
            emptyDescription="Use the form on the left to add an available slot for this date."
            onRetry={() => void loadSlots()}
          >
            <div className="divide-y divide-slate-200">
              {slots.map((slot) => {
                const slotKey = `${slot.date}#${slot.startTime}`;
                return (
                  <div
                    key={slot.slotId}
                    className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-slate-900">
                          {slot.startTime} – {slot.endTime} IST
                        </span>
                        <StatusBadge status={slot.status} />
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500">
                        Duration: {slot.durationMinutes} min · Slot ID:{" "}
                        <span className="font-mono">{slot.slotId}</span>
                      </p>
                    </div>

                    <div className="flex items-center gap-2">
                      {slot.appointmentId ? (
                        <Link
                          href={`/doctor/appointments/${encodeURIComponent(slot.appointmentId)}`}
                          className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-semibold text-sky-700 hover:bg-slate-50"
                        >
                          View Appointment
                        </Link>
                      ) : null}
                      {slot.status === "AVAILABLE" ? (
                        <button
                          type="button"
                          disabled={deletingKey === slotKey}
                          onClick={() => void handleDeleteSlot(slot)}
                          className="rounded-md border border-rose-300 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                        >
                          {deletingKey === slotKey ? "Deleting..." : "Delete"}
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </DataState>
        </section>
      </div>
    </AppShell>
  );
}

export default function DoctorSlotsPage() {
  return (
    <RoleGuard allowedRoles={["DOCTOR"]}>
      <DoctorSlotsContent />
    </RoleGuard>
  );
}
