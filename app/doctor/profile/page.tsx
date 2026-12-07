"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { StatusBadge } from "../../../components/ui/StatusBadge";
import { useAuth } from "../../../features/auth/hooks/useAuth";
import { createDoctorsApi } from "../../../features/doctors/services/doctorsApi";
import type { DoctorProfileView } from "../../../lib/types/api";

function DoctorProfileContent() {
  const doctorsApi = useMemo(() => createDoctorsApi(), []);
  const { refreshProfile } = useAuth();

  const [doctor, setDoctor] = useState<DoctorProfileView | null>(null);
  const [name, setName] = useState("");
  const [specialty, setSpecialty] = useState("");
  const [qualifications, setQualifications] = useState("");
  const [experienceYears, setExperienceYears] = useState("0");
  const [consultationFeeInr, setConsultationFeeInr] = useState("500");

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const loadDoctorProfile = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await doctorsApi.getDoctorProfile();
      setDoctor(res.doctor);
      setName(res.doctor.name);
      setSpecialty(res.doctor.specialty);
      setQualifications(res.doctor.qualifications);
      setExperienceYears(String(res.doctor.experienceYears));
      setConsultationFeeInr(String(res.doctor.consultationFeeInr));
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load doctor profile"
      );
    } finally {
      setLoading(false);
    }
  }, [doctorsApi]);

  useEffect(() => {
    const id = setTimeout(() => {
      void loadDoctorProfile();
    }, 0);
    return () => clearTimeout(id);
  }, [loadDoctorProfile]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    setSaveMessage(null);
    try {
      const res = await doctorsApi.updateDoctorProfile({
        name: name.trim(),
        specialty: specialty.trim(),
        qualifications: qualifications.trim(),
        experienceYears: Number(experienceYears),
        consultationFeeInr: Number(consultationFeeInr),
      });
      setDoctor(res.doctor);
      await refreshProfile();
      setSaveMessage("Doctor profile updated successfully.");
    } catch (err) {
      setSaveError(
        err instanceof Error ? err.message : "Failed to update doctor profile"
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <AppShell
      title="Clinician Profile"
      subtitle="Keep your public specialty, qualifications, experience, and consultation fee accurate for patient discovery."
    >
      {saveMessage ? (
        <div
          role="status"
          className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
        >
          {saveMessage}
        </div>
      ) : null}

      {saveError ? (
        <div
          role="alert"
          className="mb-4 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900"
        >
          {saveError}
        </div>
      ) : null}

      <DataState
        loading={loading}
        error={error}
        isEmpty={!doctor}
        loadingText="Loading clinician profile..."
        emptyTitle="Doctor profile unavailable"
        emptyDescription="Retry loading your doctor profile."
        onRetry={() => void loadDoctorProfile()}
      >
        {doctor ? (
          <form
            onSubmit={handleSave}
            className="max-w-2xl space-y-4 rounded-xl border border-slate-200 bg-white p-6"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-4">
              <div>
                <p className="text-xs text-slate-500">
                  Doctor ID: <span className="font-mono">{doctor.doctorId}</span>
                </p>
                <p className="mt-0.5 text-xs text-slate-500">{doctor.email}</p>
              </div>
              <StatusBadge status={doctor.approvalStatus} />
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="doctor-profile-name"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Full Name
                </label>
                <input
                  id="doctor-profile-name"
                  type="text"
                  required
                  minLength={2}
                  maxLength={80}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
                />
              </div>

              <div>
                <label
                  htmlFor="doctor-profile-specialty"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Specialty
                </label>
                <input
                  id="doctor-profile-specialty"
                  type="text"
                  required
                  minLength={2}
                  maxLength={60}
                  value={specialty}
                  onChange={(e) => setSpecialty(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="doctor-profile-qualifications"
                className="block text-xs font-semibold text-slate-700"
              >
                Qualifications
              </label>
              <input
                id="doctor-profile-qualifications"
                type="text"
                required
                minLength={2}
                maxLength={120}
                value={qualifications}
                onChange={(e) => setQualifications(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="doctor-profile-experience"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Experience (Years)
                </label>
                <input
                  id="doctor-profile-experience"
                  type="number"
                  min={0}
                  max={70}
                  required
                  value={experienceYears}
                  onChange={(e) => setExperienceYears(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
                />
              </div>

              <div>
                <label
                  htmlFor="doctor-profile-fee"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Consultation Fee (INR)
                </label>
                <input
                  id="doctor-profile-fee"
                  type="number"
                  min={50}
                  max={50000}
                  required
                  value={consultationFeeInr}
                  onChange={(e) => setConsultationFeeInr(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
                />
              </div>
            </div>

            <div className="flex items-center justify-between border-t border-slate-200 pt-4">
              <p className="text-xs text-slate-500">
                Profile Version: <span className="font-mono">{doctor.version}</span>
              </p>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
              >
                {saving ? "Saving..." : "Save Doctor Profile"}
              </button>
            </div>
          </form>
        ) : null}
      </DataState>
    </AppShell>
  );
}

export default function DoctorProfilePage() {
  return (
    <RoleGuard allowedRoles={["DOCTOR"]}>
      <DoctorProfileContent />
    </RoleGuard>
  );
}
