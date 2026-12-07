"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { createAdminApi } from "../../../features/admin/services/adminApi";
import type { SystemConfigView } from "../../../lib/types/api";

function AdminSettingsContent() {
  const adminApi = useMemo(() => createAdminApi(), []);

  const [config, setConfig] = useState<SystemConfigView | null>(null);
  const [clinicName, setClinicName] = useState("CarePortal Clinic");
  const [patientSelfRegistrationEnabled, setPatientSelfRegistrationEnabled] =
    useState(true);
  const [doctorSelfRegistrationEnabled, setDoctorSelfRegistrationEnabled] =
    useState(true);
  const [defaultConsultationFeeInr, setDefaultConsultationFeeInr] = useState("500");
  const [maxSlotDurationMinutes, setMaxSlotDurationMinutes] = useState("120");
  const [maintenanceBanner, setMaintenanceBanner] = useState("");

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await adminApi.getSystemConfig();
      setConfig(res);
      setClinicName(res.clinicName);
      setPatientSelfRegistrationEnabled(res.patientSelfRegistrationEnabled);
      setDoctorSelfRegistrationEnabled(res.doctorSelfRegistrationEnabled);
      setDefaultConsultationFeeInr(String(res.defaultConsultationFeeInr));
      setMaxSlotDurationMinutes(String(res.maxSlotDurationMinutes));
      setMaintenanceBanner(res.maintenanceBanner);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load system configuration"
      );
    } finally {
      setLoading(false);
    }
  }, [adminApi]);

  useEffect(() => {
    const id = setTimeout(() => {
      void loadConfig();
    }, 0);
    return () => clearTimeout(id);
  }, [loadConfig]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    setSaveMessage(null);
    try {
      const updated = await adminApi.updateSystemConfig({
        clinicName: clinicName.trim(),
        patientSelfRegistrationEnabled,
        doctorSelfRegistrationEnabled,
        defaultConsultationFeeInr: Number(defaultConsultationFeeInr),
        maxSlotDurationMinutes: Number(maxSlotDurationMinutes),
        maintenanceBanner: maintenanceBanner.trim(),
        expectedVersion: config?.version,
      });
      setConfig(updated);
      setSaveMessage(
        `Saved system configuration (version ${updated.version}).`
      );
    } catch (err) {
      setSaveError(
        err instanceof Error ? err.message : "Failed to save system configuration"
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <AppShell
      title="System Configuration"
      subtitle="Manage clinic-wide registration rules, scheduling limits, and operational banners."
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
        isEmpty={!config}
        loadingText="Loading system settings..."
        emptyTitle="System configuration unavailable"
        emptyDescription="Retry loading clinic settings."
        onRetry={() => void loadConfig()}
      >
        <form
          onSubmit={handleSave}
          className="max-w-2xl space-y-5 rounded-xl border border-slate-200 bg-white p-6"
        >
          <div>
            <label
              htmlFor="config-clinic-name"
              className="block text-xs font-semibold text-slate-700"
            >
              Clinic Display Name
            </label>
            <input
              id="config-clinic-name"
              type="text"
              required
              minLength={2}
              maxLength={80}
              value={clinicName}
              onChange={(e) => setClinicName(e.target.value)}
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="flex items-start gap-2.5 rounded-lg border border-slate-200 p-3 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={patientSelfRegistrationEnabled}
                onChange={(e) =>
                  setPatientSelfRegistrationEnabled(e.target.checked)
                }
                className="mt-0.5 h-4 w-4 rounded border-slate-300"
              />
              <span>
                <span className="block font-semibold text-slate-900">
                  Allow Patient Self-Registration
                </span>
                Enables public sign up at /register.
              </span>
            </label>

            <label className="flex items-start gap-2.5 rounded-lg border border-slate-200 p-3 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={doctorSelfRegistrationEnabled}
                onChange={(e) =>
                  setDoctorSelfRegistrationEnabled(e.target.checked)
                }
                className="mt-0.5 h-4 w-4 rounded border-slate-300"
              />
              <span>
                <span className="block font-semibold text-slate-900">
                  Allow Doctor Self-Registration
                </span>
                Enables pending clinician applications at /doctor/register.
              </span>
            </label>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="config-default-fee"
                className="block text-xs font-semibold text-slate-700"
              >
                Default Consultation Fee (INR)
              </label>
              <input
                id="config-default-fee"
                type="number"
                min={50}
                max={50000}
                required
                value={defaultConsultationFeeInr}
                onChange={(e) => setDefaultConsultationFeeInr(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
              />
            </div>

            <div>
              <label
                htmlFor="config-max-slot-duration"
                className="block text-xs font-semibold text-slate-700"
              >
                Maximum Slot Duration (Minutes)
              </label>
              <select
                id="config-max-slot-duration"
                value={maxSlotDurationMinutes}
                onChange={(e) => setMaxSlotDurationMinutes(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
              >
                <option value="15">15 minutes</option>
                <option value="30">30 minutes</option>
                <option value="45">45 minutes</option>
                <option value="60">60 minutes</option>
                <option value="90">90 minutes</option>
                <option value="120">120 minutes</option>
              </select>
            </div>
          </div>

          <div>
            <label
              htmlFor="config-banner"
              className="block text-xs font-semibold text-slate-700"
            >
              Operational Notice Banner (optional)
            </label>
            <textarea
              id="config-banner"
              rows={2}
              maxLength={240}
              value={maintenanceBanner}
              onChange={(e) => setMaintenanceBanner(e.target.value)}
              placeholder="Optional notice shown to clinic operators"
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4">
            <p className="text-xs text-slate-500">
              Config Version: <span className="font-mono">{config?.version ?? 0}</span>
            </p>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
            >
              {saving ? "Saving..." : "Save Configuration"}
            </button>
          </div>
        </form>
      </DataState>
    </AppShell>
  );
}

export default function AdminSettingsPage() {
  return (
    <RoleGuard allowedRoles={["ADMIN"]}>
      <AdminSettingsContent />
    </RoleGuard>
  );
}
