"use client";

import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../../components/layout/AppShell";
import { RoleGuard } from "../../../../components/layout/RoleGuard";
import { DataState } from "../../../../components/ui/DataState";
import { StatusBadge } from "../../../../components/ui/StatusBadge";
import { createAppointmentsApi } from "../../../../features/appointments/services/appointmentsApi";
import { useRealtimeEntityRefresh } from "../../../../features/notifications/hooks/useNotifications";
import { createPrescriptionsApi } from "../../../../features/prescriptions/services/prescriptionsApi";
import { createReportsApi } from "../../../../features/reports/services/reportsApi";
import type {
  AppointmentView,
  MedicineItem,
  PrescriptionVersionView,
  PrescriptionView,
  SanitizedReportView,
} from "../../../../lib/types/api";
import {
  generateIdempotencyKey,
  getClinicTodayIstDate,
} from "../../../../lib/validation/clinic";

function emptyMedicine(): MedicineItem {
  return {
    name: "",
    dosage: "",
    frequency: "",
    duration: "",
    instructions: "",
  };
}

function DoctorAppointmentWorkspaceContent() {
  const params = useParams<{ apptId: string }>();
  const apptId = decodeURIComponent(params.apptId);

  const appointmentsApi = useMemo(() => createAppointmentsApi(), []);
  const reportsApi = useMemo(() => createReportsApi(), []);
  const prescriptionsApi = useMemo(() => createPrescriptionsApi(), []);

  const [appointment, setAppointment] = useState<AppointmentView | null>(null);
  const [reports, setReports] = useState<SanitizedReportView[]>([]);
  const [prescriptions, setPrescriptions] = useState<PrescriptionView[]>([]);
  const [versionsByRx, setVersionsByRx] = useState<
    Record<string, PrescriptionVersionView[]>
  >({});

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [statusReason, setStatusReason] = useState("");
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [downloadingReportId, setDownloadingReportId] = useState<string | null>(
    null
  );
  const [reportError, setReportError] = useState<string | null>(null);

  // Prescription create / amend shared editor state
  const [editorMode, setEditorMode] = useState<"create" | "amend" | null>(null);
  const [editingRx, setEditingRx] = useState<PrescriptionView | null>(null);
  const [medicines, setMedicines] = useState<MedicineItem[]>([emptyMedicine()]);
  const [prescribedDate, setPrescribedDate] = useState(getClinicTodayIstDate());
  const [diagnosisSummary, setDiagnosisSummary] = useState("");
  const [clinicalNotes, setClinicalNotes] = useState("");
  const [followUpDate, setFollowUpDate] = useState("");
  const [referencedReportIds, setReferencedReportIds] = useState<string[]>([]);
  const [amendmentReason, setAmendmentReason] = useState("");
  const [rxIdempotencyKey, setRxIdempotencyKey] = useState(() =>
    generateIdempotencyKey("rx-create")
  );
  const [rxSubmitting, setRxSubmitting] = useState(false);
  const [rxError, setRxError] = useState<string | null>(null);
  const [rxSuccess, setRxSuccess] = useState<string | null>(null);
  const [loadingVersionsId, setLoadingVersionsId] = useState<string | null>(
    null
  );

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [appt, rptRes, rxRes] = await Promise.all([
        appointmentsApi.getAppointmentById(apptId),
        reportsApi.listReports(apptId, { status: "CONFIRMED", limit: 50 }),
        prescriptionsApi.listAppointmentPrescriptions(apptId, { limit: 20 }),
      ]);
      setAppointment(appt);
      setReports(rptRes.items);
      setPrescriptions(rxRes.items);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to load clinical appointment workspace"
      );
    } finally {
      setLoading(false);
    }
  }, [appointmentsApi, apptId, prescriptionsApi, reportsApi]);

  useEffect(() => {
    const id = setTimeout(() => {
      void loadWorkspace();
    }, 0);
    return () => clearTimeout(id);
  }, [loadWorkspace]);

  useRealtimeEntityRefresh({
    appointmentId: apptId,
    onRefresh: () => {
      if (!editorMode) {
        void loadWorkspace();
      }
    },
  });

  async function handleStatusTransition(
    target: "CONFIRMED" | "REJECTED" | "COMPLETED"
  ) {
    const trimmedReason = statusReason.trim();
    if (trimmedReason && (trimmedReason.length < 2 || trimmedReason.length > 200)) {
      setStatusError("Status note must be between 2 and 200 characters.");
      return;
    }
    setStatusBusy(true);
    setStatusError(null);
    setStatusMessage(null);
    try {
      const updated = await appointmentsApi.transitionStatus(apptId, {
        status: target,
        reason: trimmedReason || undefined,
      });
      setAppointment(updated);
      setStatusReason("");
      setStatusMessage(`Appointment status updated to ${updated.status}.`);
    } catch (err) {
      setStatusError(
        err instanceof Error
          ? err.message
          : "Failed to transition appointment status"
      );
    } finally {
      setStatusBusy(false);
    }
  }

  async function handleDownloadReport(reportId: string) {
    setDownloadingReportId(reportId);
    setReportError(null);
    try {
      const res = await reportsApi.getDownloadUrl(apptId, reportId);
      window.open(res.downloadUrl, "_blank", "noopener,noreferrer");
    } catch (err) {
      setReportError(
        err instanceof Error ? err.message : "Failed to fetch download URL"
      );
    } finally {
      setDownloadingReportId(null);
    }
  }

  function startCreatePrescription() {
    setEditorMode("create");
    setEditingRx(null);
    setMedicines([emptyMedicine()]);
    setPrescribedDate(getClinicTodayIstDate());
    setDiagnosisSummary("");
    setClinicalNotes("");
    setFollowUpDate("");
    setReferencedReportIds([]);
    setAmendmentReason("");
    setRxIdempotencyKey(generateIdempotencyKey("rx-create"));
    setRxError(null);
    setRxSuccess(null);
  }

  function startAmendPrescription(rx: PrescriptionView) {
    setEditorMode("amend");
    setEditingRx(rx);
    setMedicines(
      rx.medicines.length > 0
        ? rx.medicines.map((m) => ({ ...m, instructions: m.instructions ?? "" }))
        : [emptyMedicine()]
    );
    setPrescribedDate(rx.prescribedDate);
    setDiagnosisSummary(rx.diagnosisSummary ?? "");
    setClinicalNotes(rx.clinicalNotes ?? "");
    setFollowUpDate(rx.followUpDate ?? "");
    setReferencedReportIds(rx.referencedReportIds ?? []);
    setAmendmentReason("");
    setRxIdempotencyKey(generateIdempotencyKey("rx-amend"));
    setRxError(null);
    setRxSuccess(null);
  }

  function updateMedicine(index: number, patch: Partial<MedicineItem>) {
    setMedicines((prev) =>
      prev.map((m, i) => (i === index ? { ...m, ...patch } : m))
    );
    setRxIdempotencyKey("");
  }

  function toggleReportReference(reportId: string) {
    setReferencedReportIds((prev) =>
      prev.includes(reportId)
        ? prev.filter((id) => id !== reportId)
        : [...prev, reportId]
    );
    setRxIdempotencyKey("");
  }

  async function handleSubmitPrescription(e: FormEvent) {
    e.preventDefault();
    setRxError(null);
    setRxSuccess(null);

    const cleanedMedicines = medicines
      .map((m) => ({
        name: m.name.trim(),
        dosage: m.dosage.trim(),
        frequency: m.frequency.trim(),
        duration: m.duration.trim(),
        ...(m.instructions?.trim()
          ? { instructions: m.instructions.trim() }
          : {}),
      }))
      .filter((m) => m.name || m.dosage || m.frequency || m.duration);

    if (
      cleanedMedicines.length === 0 ||
      cleanedMedicines.some(
        (m) => !m.name || !m.dosage || !m.frequency || !m.duration
      )
    ) {
      setRxError(
        "Every medicine entry must include name, dosage, frequency, and duration."
      );
      return;
    }

    if (editorMode === "amend" && amendmentReason.trim().length < 3) {
      setRxError(
        "Enter an amendment reason (at least 3 characters) for auditability."
      );
      return;
    }

    const trimmedDiagnosis = diagnosisSummary.trim();
    if (trimmedDiagnosis && (trimmedDiagnosis.length < 2 || trimmedDiagnosis.length > 200)) {
      setRxError("Diagnosis summary must be between 2 and 200 characters.");
      return;
    }

    const trimmedNotes = clinicalNotes.trim();
    if (trimmedNotes && (trimmedNotes.length < 2 || trimmedNotes.length > 500)) {
      setRxError("Clinical notes must be between 2 and 500 characters.");
      return;
    }

    const submitIdempotencyKey =
      rxIdempotencyKey ||
      generateIdempotencyKey(editorMode === "amend" ? "rx-amend" : "rx-create");
    if (!rxIdempotencyKey) {
      setRxIdempotencyKey(submitIdempotencyKey);
    }

    setRxSubmitting(true);
    try {
      const payloadBase = {
        medicines: cleanedMedicines,
        prescribedDate: prescribedDate.trim() || undefined,
        diagnosisSummary: trimmedDiagnosis || undefined,
        clinicalNotes: trimmedNotes || undefined,
        followUpDate: followUpDate.trim() || undefined,
        referencedReportIds:
          referencedReportIds.length > 0 ? referencedReportIds : undefined,
      };

      if (editorMode === "create") {
        const res = await prescriptionsApi.createPrescription(
          apptId,
          payloadBase,
          submitIdempotencyKey
        );
        setRxSuccess(
          `Issued prescription ${res.prescription.prescriptionId} (v${res.prescription.currentVersion}).`
        );
      } else if (editorMode === "amend" && editingRx) {
        const res = await prescriptionsApi.amendPrescription(
          apptId,
          editingRx.prescriptionId,
          {
            ...payloadBase,
            expectedVersion: editingRx.currentVersion,
            amendmentReason: amendmentReason.trim(),
          },
          submitIdempotencyKey
        );
        setRxSuccess(
          `Amended prescription ${res.prescription.prescriptionId} to v${res.prescription.currentVersion}.`
        );
      }
      setEditorMode(null);
      setEditingRx(null);
      await loadWorkspace();
    } catch (err) {
      setRxError(
        err instanceof Error ? err.message : "Failed to save prescription"
      );
    } finally {
      setRxSubmitting(false);
    }
  }

  async function handleToggleVersions(prescriptionId: string) {
    if (versionsByRx[prescriptionId]) {
      setVersionsByRx((prev) => {
        const next = { ...prev };
        delete next[prescriptionId];
        return next;
      });
      return;
    }
    setLoadingVersionsId(prescriptionId);
    try {
      const res = await prescriptionsApi.listPrescriptionVersions(
        apptId,
        prescriptionId,
        { limit: 20 }
      );
      setVersionsByRx((prev) => ({ ...prev, [prescriptionId]: res.items }));
    } catch (err) {
      setRxError(
        err instanceof Error ? err.message : "Failed to load version history"
      );
    } finally {
      setLoadingVersionsId(null);
    }
  }

  const canIssueOrAmendRx = appointment?.status === "CONFIRMED";

  return (
    <AppShell
      title="Clinical Appointment Workspace"
      subtitle={`Appointment ID: ${apptId}`}
    >
      <DataState
        loading={loading}
        error={error}
        isEmpty={!appointment}
        loadingText="Loading clinical appointment workspace..."
        emptyTitle="Appointment not found"
        onRetry={() => void loadWorkspace()}
      >
        {appointment ? (
          <div className="space-y-6">
            {/* Appointment Details & Transitions */}
            <section className="rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-lg font-bold text-slate-900">
                      Patient: {appointment.patientName}
                    </h2>
                    <StatusBadge status={appointment.status} />
                    <StatusBadge status={appointment.paymentStatus} />
                  </div>
                  <p className="mt-1 text-sm text-slate-600">
                    {appointment.date} · {appointment.startTime}–
                    {appointment.endTime} IST
                  </p>
                  {appointment.reason ? (
                    <p className="mt-2 text-xs text-slate-700">
                      <span className="font-semibold">Consultation Reason:</span>{" "}
                      {appointment.reason}
                    </p>
                  ) : null}
                  {appointment.statusReason ? (
                    <p className="mt-1 text-xs text-slate-600">
                      Status Note: {appointment.statusReason}
                    </p>
                  ) : null}
                </div>

                <button
                  type="button"
                  onClick={() => void loadWorkspace()}
                  className="self-start rounded-md border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                >
                  Refresh Workspace
                </button>
              </div>

              {appointment.status === "PENDING" ||
              appointment.status === "CONFIRMED" ? (
                <div className="mt-4 border-t border-slate-200 pt-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                    <div className="flex-1">
                      <label
                        htmlFor="doctor-status-reason"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Optional Status / Rejection Note
                      </label>
                      <input
                        id="doctor-status-reason"
                        type="text"
                        minLength={2}
                        maxLength={200}
                        value={statusReason}
                        onChange={(e) => setStatusReason(e.target.value)}
                        placeholder="Optional note recorded with status change"
                        className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-xs text-slate-900"
                      />
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {appointment.status === "PENDING" ? (
                        <>
                          <button
                            type="button"
                            disabled={statusBusy}
                            onClick={() =>
                              void handleStatusTransition("CONFIRMED")
                            }
                            className="rounded-md bg-emerald-700 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                          >
                            Confirm Appointment
                          </button>
                          <button
                            type="button"
                            disabled={statusBusy}
                            onClick={() =>
                              void handleStatusTransition("REJECTED")
                            }
                            className="rounded-md border border-rose-300 bg-white px-4 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                          >
                            Reject Appointment
                          </button>
                        </>
                      ) : null}
                      {appointment.status === "CONFIRMED" ? (
                        <button
                          type="button"
                          disabled={statusBusy}
                          onClick={() =>
                            void handleStatusTransition("COMPLETED")
                          }
                          className="rounded-md bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
                        >
                          Mark Completed
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              ) : null}

              {statusMessage ? (
                <p
                  role="status"
                  className="mt-3 rounded-md bg-emerald-50 p-2.5 text-xs text-emerald-800"
                >
                  {statusMessage}
                </p>
              ) : null}
              {statusError ? (
                <p
                  role="alert"
                  className="mt-3 rounded-md bg-rose-50 p-2.5 text-xs text-rose-800"
                >
                  {statusError}
                </p>
              ) : null}
            </section>

            {/* Confirmed Medical Reports */}
            <section className="rounded-xl border border-slate-200 bg-white p-5">
              <h2 className="text-base font-semibold text-slate-900">
                Patient Confirmed Medical Reports
              </h2>
              <p className="mt-1 text-xs text-slate-500">
                Only reports verified and confirmed in S3 for this assigned
                appointment are accessible via short-lived signed download URLs.
              </p>

              {reportError ? (
                <p
                  role="alert"
                  className="mt-3 rounded-md bg-rose-50 p-2.5 text-xs text-rose-800"
                >
                  {reportError}
                </p>
              ) : null}

              {reports.length === 0 ? (
                <p className="mt-4 text-xs text-slate-600">
                  No confirmed medical reports uploaded for this appointment yet.
                </p>
              ) : (
                <div className="mt-4 divide-y divide-slate-200">
                  {reports.map((report) => (
                    <div
                      key={report.reportId}
                      className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-slate-900">
                            {report.fileName}
                          </span>
                          <StatusBadge status={report.status} />
                        </div>
                        <p className="mt-0.5 text-xs text-slate-500">
                          {report.contentType} ·{" "}
                          {Math.round(
                            (report.actualSizeBytes ??
                              report.declaredSizeBytes) / 1024
                          )}{" "}
                          KB · ID:{" "}
                          <span className="font-mono">{report.reportId}</span>
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={downloadingReportId === report.reportId}
                        onClick={() =>
                          void handleDownloadReport(report.reportId)
                        }
                        className="self-start rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
                      >
                        {downloadingReportId === report.reportId
                          ? "Generating Link..."
                          : "Open Signed Download"}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Prescriptions Workspace */}
            <section className="rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h2 className="text-base font-semibold text-slate-900">
                    Prescriptions
                  </h2>
                  <p className="text-xs text-slate-500">
                    {canIssueOrAmendRx
                      ? "Prescription creation and append-only amendments are active while status is CONFIRMED."
                      : "Prescription creation and amendments require appointment status CONFIRMED."}
                  </p>
                </div>

                {canIssueOrAmendRx && prescriptions.length === 0 && !editorMode ? (
                  <button
                    type="button"
                    onClick={startCreatePrescription}
                    className="self-start rounded-md bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800"
                  >
                    Create Prescription (v1)
                  </button>
                ) : null}
              </div>

              {rxSuccess ? (
                <p
                  role="status"
                  className="mt-3 rounded-md bg-emerald-50 p-2.5 text-xs text-emerald-800"
                >
                  {rxSuccess}
                </p>
              ) : null}
              {rxError ? (
                <p
                  role="alert"
                  className="mt-3 rounded-md bg-rose-50 p-2.5 text-xs text-rose-800"
                >
                  {rxError}
                </p>
              ) : null}

              {/* Existing Prescriptions */}
              {prescriptions.length > 0 ? (
                <div className="mt-4 space-y-4">
                  {prescriptions.map((rx) => (
                    <div
                      key={rx.prescriptionId}
                      className="rounded-lg border border-slate-200 bg-slate-50 p-4"
                    >
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-slate-900">
                              Prescription v{rx.currentVersion}
                            </span>
                            <StatusBadge status={rx.status} />
                          </div>
                          <p className="mt-0.5 text-xs text-slate-600">
                            Date: {rx.prescribedDate} · ID:{" "}
                            <span className="font-mono">
                              {rx.prescriptionId}
                            </span>
                          </p>
                        </div>

                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={loadingVersionsId === rx.prescriptionId}
                            onClick={() =>
                              void handleToggleVersions(rx.prescriptionId)
                            }
                            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                          >
                            {versionsByRx[rx.prescriptionId]
                              ? "Hide Versions"
                              : loadingVersionsId === rx.prescriptionId
                                ? "Loading..."
                                : "Version History"}
                          </button>
                          {canIssueOrAmendRx ? (
                            <button
                              type="button"
                              onClick={() => startAmendPrescription(rx)}
                              className="rounded-md bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-800"
                            >
                              Amend (Create v{rx.currentVersion + 1})
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {rx.diagnosisSummary ? (
                        <p className="mt-2 text-xs text-slate-800">
                          <span className="font-semibold">Diagnosis:</span>{" "}
                          {rx.diagnosisSummary}
                        </p>
                      ) : null}
                      {rx.clinicalNotes ? (
                        <p className="mt-1 text-xs text-slate-700">
                          <span className="font-semibold">Clinical Notes:</span>{" "}
                          {rx.clinicalNotes}
                        </p>
                      ) : null}
                      {rx.followUpDate ? (
                        <p className="mt-1 text-xs text-slate-700">
                          <span className="font-semibold">Follow-Up Date:</span>{" "}
                          {rx.followUpDate}
                        </p>
                      ) : null}

                      <div className="mt-3 space-y-1.5">
                        {rx.medicines.map((med, idx) => (
                          <div
                            key={`${rx.prescriptionId}-m-${idx}`}
                            className="rounded border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800"
                          >
                            <span className="font-semibold">{med.name}</span> —{" "}
                            {med.dosage} · {med.frequency} · {med.duration}
                            {med.instructions ? (
                              <span className="block text-slate-600">
                                {med.instructions}
                              </span>
                            ) : null}
                          </div>
                        ))}
                      </div>

                      {versionsByRx[rx.prescriptionId] ? (
                        <div className="mt-3 space-y-2 border-t border-slate-200 pt-3">
                          <p className="text-xs font-semibold text-slate-700">
                            Immutable Version Snapshots
                          </p>
                          {versionsByRx[rx.prescriptionId].map((ver) => (
                            <div
                              key={ver.version}
                              className="rounded border border-slate-200 bg-white p-2.5 text-xs text-slate-700"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-semibold text-slate-900">
                                  Version {ver.version}
                                </span>
                                <span className="text-slate-500">
                                  {ver.createdAt.slice(0, 19).replace("T", " ")}
                                </span>
                              </div>
                              {ver.amendmentReason ? (
                                <p className="mt-1 text-slate-600">
                                  Amendment reason: {ver.amendmentReason}
                                </p>
                              ) : null}
                              <p className="mt-1 text-slate-600">
                                Medicines:{" "}
                                {ver.medicines
                                  .map((m) => `${m.name} (${m.dosage})`)
                                  .join(", ")}
                              </p>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : !editorMode ? (
                <p className="mt-4 text-xs text-slate-600">
                  No prescription issued for this appointment yet.
                </p>
              ) : null}

              {/* Create / Amend Form */}
              {editorMode ? (
                <form
                  onSubmit={handleSubmitPrescription}
                  className="mt-5 space-y-4 rounded-lg border border-sky-200 bg-sky-50/40 p-4"
                >
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold text-slate-900">
                      {editorMode === "create"
                        ? "New Prescription (v1)"
                        : `Amend Prescription (from v${editingRx?.currentVersion ?? 1})`}
                    </h3>
                    <button
                      type="button"
                      onClick={() => {
                        setEditorMode(null);
                        setEditingRx(null);
                      }}
                      className="text-xs font-semibold text-slate-600 hover:underline"
                    >
                      Cancel
                    </button>
                  </div>

                  {editorMode === "amend" ? (
                    <div>
                      <label
                        htmlFor="rx-amend-reason"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Amendment Reason (required, min 3 chars)
                      </label>
                      <input
                        id="rx-amend-reason"
                        type="text"
                        required
                        minLength={3}
                        maxLength={200}
                        value={amendmentReason}
                        onChange={(e) => {
                          setAmendmentReason(e.target.value);
                          setRxIdempotencyKey("");
                        }}
                        placeholder="e.g., Updated dosage after reviewing CBC report"
                        className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                      />
                    </div>
                  ) : null}

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="rx-date"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Prescribed Date
                      </label>
                      <input
                        id="rx-date"
                        type="date"
                        value={prescribedDate}
                        onChange={(e) => setPrescribedDate(e.target.value)}
                        className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="rx-followup"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Follow-Up Date (optional)
                      </label>
                      <input
                        id="rx-followup"
                        type="date"
                        value={followUpDate}
                        onChange={(e) => setFollowUpDate(e.target.value)}
                        className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                      />
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="rx-diagnosis"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Diagnosis Summary (optional, 2–200 chars)
                    </label>
                    <input
                      id="rx-diagnosis"
                      type="text"
                      minLength={2}
                      maxLength={200}
                      value={diagnosisSummary}
                      onChange={(e) => {
                        setDiagnosisSummary(e.target.value);
                        setRxIdempotencyKey("");
                      }}
                      className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="rx-notes"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Clinical Notes (optional, 2–500 chars)
                    </label>
                    <textarea
                      id="rx-notes"
                      rows={2}
                      minLength={2}
                      maxLength={500}
                      value={clinicalNotes}
                      onChange={(e) => {
                        setClinicalNotes(e.target.value);
                        setRxIdempotencyKey("");
                      }}
                      className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    />
                  </div>

                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-800">
                        Medicines
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setMedicines((prev) => [...prev, emptyMedicine()])
                        }
                        className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                      >
                        + Add Medicine
                      </button>
                    </div>

                    {medicines.map((med, idx) => (
                      <div
                        key={`med-row-${idx}`}
                        className="space-y-2 rounded-md border border-slate-200 bg-white p-3"
                      >
                        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                          <input
                            type="text"
                            required
                            placeholder="Medicine name *"
                            value={med.name}
                            onChange={(e) =>
                              updateMedicine(idx, { name: e.target.value })
                            }
                            className="rounded border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900"
                          />
                          <input
                            type="text"
                            required
                            placeholder="Dosage (e.g. 500mg) *"
                            value={med.dosage}
                            onChange={(e) =>
                              updateMedicine(idx, { dosage: e.target.value })
                            }
                            className="rounded border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900"
                          />
                          <input
                            type="text"
                            required
                            placeholder="Frequency (e.g. Twice daily) *"
                            value={med.frequency}
                            onChange={(e) =>
                              updateMedicine(idx, { frequency: e.target.value })
                            }
                            className="rounded border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900"
                          />
                          <input
                            type="text"
                            required
                            placeholder="Duration (e.g. 5 days) *"
                            value={med.duration}
                            onChange={(e) =>
                              updateMedicine(idx, { duration: e.target.value })
                            }
                            className="rounded border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900"
                          />
                        </div>
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            placeholder="Instructions (optional, e.g. After food)"
                            value={med.instructions ?? ""}
                            onChange={(e) =>
                              updateMedicine(idx, {
                                instructions: e.target.value,
                              })
                            }
                            className="flex-1 rounded border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900"
                          />
                          {medicines.length > 1 ? (
                            <button
                              type="button"
                              onClick={() =>
                                setMedicines((prev) =>
                                  prev.filter((_, i) => i !== idx)
                                )
                              }
                              className="rounded border border-rose-300 px-2.5 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-50"
                            >
                              Remove
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>

                  {reports.length > 0 ? (
                    <div>
                      <p className="text-xs font-semibold text-slate-800">
                        Reference Confirmed Reports (optional)
                      </p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {reports.map((rep) => (
                          <label
                            key={rep.reportId}
                            className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-800"
                          >
                            <input
                              type="checkbox"
                              checked={referencedReportIds.includes(
                                rep.reportId
                              )}
                              onChange={() =>
                                toggleReportReference(rep.reportId)
                              }
                            />
                            <span>{rep.fileName}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <button
                    type="submit"
                    disabled={rxSubmitting}
                    className="rounded-md bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
                  >
                    {rxSubmitting
                      ? "Submitting..."
                      : editorMode === "create"
                        ? "Issue Prescription (v1)"
                        : "Submit Amendment"}
                  </button>
                </form>
              ) : null}
            </section>
          </div>
        ) : null}
      </DataState>
    </AppShell>
  );
}

export default function DoctorAppointmentWorkspacePage() {
  return (
    <RoleGuard allowedRoles={["DOCTOR"]}>
      <DoctorAppointmentWorkspaceContent />
    </RoleGuard>
  );
}
