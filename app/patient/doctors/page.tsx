"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { PaginationControls } from "../../../components/ui/PaginationControls";
import { StatusBadge } from "../../../components/ui/StatusBadge";
import { createAppointmentsApi } from "../../../features/appointments/services/appointmentsApi";
import { createDoctorsApi } from "../../../features/doctors/services/doctorsApi";
import type { DoctorProfileView, DoctorSlotView } from "../../../lib/types/api";
import {
  generateIdempotencyKey,
  getClinicTodayIstDate,
} from "../../../lib/validation/clinic";

function PatientDoctorsContent() {
  const doctorsApi = useMemo(() => createDoctorsApi(), []);
  const appointmentsApi = useMemo(() => createAppointmentsApi(), []);

  const [doctors, setDoctors] = useState<DoctorProfileView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [q, setQ] = useState("");
  const [specialty, setSpecialty] = useState("");

  const [selectedDoctor, setSelectedDoctor] = useState<DoctorProfileView | null>(null);
  const [slotDate, setSlotDate] = useState(() => getClinicTodayIstDate());
  const [slots, setSlots] = useState<DoctorSlotView[]>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotsError, setSlotsError] = useState<string | null>(null);

  const [selectedSlot, setSelectedSlot] = useState<DoctorSlotView | null>(null);
  const [reason, setReason] = useState("");
  const [bookingKey, setBookingKey] = useState<string | null>(null);
  const [bookingSubmitting, setBookingSubmitting] = useState(false);
  const [bookingError, setBookingError] = useState<string | null>(null);
  const [bookedApptId, setBookedApptId] = useState<string | null>(null);

  const loadDoctors = useCallback(
    async (cursor?: string) => {
      if (cursor) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await doctorsApi.listApprovedDoctors({
          q: q || undefined,
          specialty: specialty || undefined,
          limit: 20,
          cursor,
        });
        setDoctors((prev) => (cursor ? [...prev, ...res.items] : res.items));
        setNextCursor(res.nextCursor);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load doctors");
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [doctorsApi, q, specialty]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      void loadDoctors();
    }, 0);
    return () => clearTimeout(id);
  }, [loadDoctors]);

  const loadSlots = useCallback(
    async (docId: string, date: string) => {
      setSlotsLoading(true);
      setSlotsError(null);
      setSelectedSlot(null);
      setBookingKey(null);
      try {
        const res = await doctorsApi.getDoctorSlotsForDate(docId, date);
        setSlots(res.slots);
      } catch (err) {
        setSlotsError(err instanceof Error ? err.message : "Failed to fetch slots");
        setSlots([]);
      } finally {
        setSlotsLoading(false);
      }
    },
    [doctorsApi]
  );

  const handleSelectDoctor = (doc: DoctorProfileView) => {
    setSelectedDoctor(doc);
    setBookedApptId(null);
    setBookingError(null);
    void loadSlots(doc.doctorId, slotDate);
  };

  const handleBook = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedDoctor || !selectedSlot) return;

    const idemp = bookingKey ?? generateIdempotencyKey("book");
    if (!bookingKey) setBookingKey(idemp);

    setBookingSubmitting(true);
    setBookingError(null);
    try {
      const res = await appointmentsApi.bookAppointment(
        {
          doctorId: selectedDoctor.doctorId,
          date: selectedSlot.date,
          startTime: selectedSlot.startTime,
          reason,
        },
        idemp
      );
      setBookedApptId(res.appointment.appointmentId);
      setReason("");
      setSelectedSlot(null);
      setBookingKey(null);
      await loadSlots(selectedDoctor.doctorId, slotDate);
    } catch (err) {
      setBookingError(err instanceof Error ? err.message : "Booking request failed");
    } finally {
      setBookingSubmitting(false);
    }
  };

  return (
    <AppShell
      title="Approved Doctors & Slot Availability"
      subtitle="Search doctors by specialty or name, inspect clinic Asia/Kolkata slots, and request a booking."
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void loadDoctors();
        }}
        className="mb-6 grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-3"
      >
        <input
          type="search"
          aria-label="Search doctors"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search doctor name or keyword"
          className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
        />
        <input
          type="text"
          aria-label="Filter by specialty"
          value={specialty}
          onChange={(e) => setSpecialty(e.target.value)}
          placeholder="Specialty (e.g. Cardiology)"
          className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
        />
        <button
          type="submit"
          className="rounded-lg bg-sky-700 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-800"
        >
          Search Doctors
        </button>
      </form>

      <div className="grid gap-6 lg:grid-cols-5">
        <section className="lg:col-span-3">
          <DataState
            loading={loading}
            error={error}
            isEmpty={doctors.length === 0}
            loadingText="Searching approved doctors..."
            emptyTitle="No matching approved doctors"
            onRetry={() => void loadDoctors()}
          >
            <div className="space-y-3">
              {doctors.map((doc) => {
                const isSelected = selectedDoctor?.doctorId === doc.doctorId;
                return (
                  <article
                    key={doc.doctorId}
                    className={`rounded-xl border p-4 ${
                      isSelected
                        ? "border-sky-700 bg-sky-50/40"
                        : "border-slate-200 bg-white"
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <h2 className="text-base font-bold text-slate-900">{doc.name}</h2>
                        <p className="text-xs font-medium text-sky-800">
                          {doc.specialty} · {doc.qualifications}
                        </p>
                        <p className="mt-1 text-xs text-slate-600">
                          {doc.experienceYears} yrs experience · Consultation fee ₹
                          {doc.consultationFeeInr}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleSelectDoctor(doc)}
                        className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                      >
                        {isSelected ? "Selected" : "View Slots"}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>

            <PaginationControls
              hasMore={Boolean(nextCursor)}
              nextCursor={nextCursor}
              loading={loadingMore}
              itemCount={doctors.length}
              onLoadMore={(c) => void loadDoctors(c)}
            />
          </DataState>
        </section>

        <section className="lg:col-span-2">
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            {!selectedDoctor ? (
              <p className="text-sm text-slate-600">
                Select an approved doctor to check open slots (`Asia/Kolkata`).
              </p>
            ) : (
              <div className="space-y-4">
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    Slots for {selectedDoctor.name}
                  </h2>
                  <p className="text-xs text-slate-600">
                    Fee: ₹{selectedDoctor.consultationFeeInr} · Clinic timezone: Asia/Kolkata
                  </p>
                </div>

                <div>
                  <label htmlFor="slot-date" className="block text-xs font-semibold text-slate-700">
                    Clinic Date
                  </label>
                  <input
                    id="slot-date"
                    type="date"
                    value={slotDate}
                    onChange={(e) => {
                      const nextDate = e.target.value;
                      setSlotDate(nextDate);
                      if (nextDate) {
                        void loadSlots(selectedDoctor.doctorId, nextDate);
                      }
                    }}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>

                <DataState
                  loading={slotsLoading}
                  error={slotsError}
                  isEmpty={slots.length === 0}
                  loadingText="Loading slots..."
                  emptyTitle="No slots found on this date"
                  emptyDescription="Pick another clinic date to view open times."
                  onRetry={() => void loadSlots(selectedDoctor.doctorId, slotDate)}
                >
                  <div className="grid grid-cols-2 gap-2">
                    {slots.map((slot) => {
                      const available = slot.status === "AVAILABLE";
                      const chosen = selectedSlot?.slotId === slot.slotId;
                      return (
                        <button
                          key={slot.slotId}
                          type="button"
                          disabled={!available}
                          onClick={() => {
                            setSelectedSlot(slot);
                            setBookingKey(generateIdempotencyKey("book"));
                            setBookingError(null);
                          }}
                          className={`rounded-lg border px-2.5 py-2 text-left text-xs ${
                            chosen
                              ? "border-sky-700 bg-sky-50 font-semibold text-sky-900"
                              : available
                                ? "border-slate-300 bg-white hover:bg-slate-50"
                                : "border-slate-200 bg-slate-100 text-slate-400"
                          }`}
                        >
                          <div>
                            {slot.startTime}–{slot.endTime}
                          </div>
                          <div className="mt-1">
                            <StatusBadge status={slot.status} />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </DataState>

                {selectedSlot ? (
                  <form
                    onSubmit={handleBook}
                    className="space-y-3 border-t border-slate-200 pt-4"
                  >
                    <p className="text-xs font-semibold text-slate-800">
                      Selected: {selectedSlot.date} {selectedSlot.startTime}–{selectedSlot.endTime}{" "}
                      IST
                    </p>
                    <div>
                      <label htmlFor="visit-reason" className="block text-xs font-semibold text-slate-700">
                        Reason for visit (3–300 chars)
                      </label>
                      <textarea
                        id="visit-reason"
                        rows={3}
                        required
                        minLength={3}
                        maxLength={300}
                        value={reason}
                        onChange={(e) => {
                          setReason(e.target.value);
                          setBookingKey(null);
                        }}
                        placeholder="Describe symptoms or consultation reason"
                        className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                      />
                    </div>
                    {bookingError ? (
                      <div role="alert" className="rounded-md bg-rose-50 p-2.5 text-xs text-rose-800">
                        {bookingError}
                      </div>
                    ) : null}
                    <button
                      type="submit"
                      disabled={bookingSubmitting}
                      className="w-full rounded-lg bg-sky-700 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
                    >
                      {bookingSubmitting ? "Requesting booking..." : "Request Appointment"}
                    </button>
                  </form>
                ) : null}

                {bookedApptId ? (
                  <div
                    role="status"
                    className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950"
                  >
                    Appointment request created with status{" "}
                    <span className="font-bold">PENDING</span> (awaiting Doctor confirmation).{" "}
                    <Link
                      href={`/patient/appointments/${bookedApptId}`}
                      className="font-semibold text-sky-800 underline"
                    >
                      Open appointment details
                    </Link>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </section>
      </div>
    </AppShell>
  );
}

export default function PatientDoctorsPage() {
  return (
    <RoleGuard allowedRoles={["PATIENT"]}>
      <PatientDoctorsContent />
    </RoleGuard>
  );
}
