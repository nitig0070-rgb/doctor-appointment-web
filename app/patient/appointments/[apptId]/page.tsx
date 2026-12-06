"use client";

import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from "react";
import { AppShell } from "../../../../components/layout/AppShell";
import { RoleGuard } from "../../../../components/layout/RoleGuard";
import { DataState } from "../../../../components/ui/DataState";
import { StatusBadge } from "../../../../components/ui/StatusBadge";
import { createAppointmentsApi } from "../../../../features/appointments/services/appointmentsApi";
import { useAuth } from "../../../../features/auth/hooks/useAuth";
import { useRealtimeEntityRefresh } from "../../../../features/notifications/hooks/useNotifications";
import {
  createPaymentsApi,
  loadRazorpayCheckoutScript,
} from "../../../../features/payments/services/paymentsApi";
import { createPrescriptionsApi } from "../../../../features/prescriptions/services/prescriptionsApi";
import { createReportsApi } from "../../../../features/reports/services/reportsApi";
import { ApiClientError } from "../../../../lib/api/client";
import type {
  AppointmentPaymentsResponse,
  AppointmentView,
  PrescriptionVersionView,
  PrescriptionView,
  SanitizedReportView,
} from "../../../../lib/types/api";
import {
  formatInrFromPaise,
  generateIdempotencyKey,
  validateReportFile,
} from "../../../../lib/validation/clinic";

function PatientAppointmentDetailContent() {
  const params = useParams<{ apptId: string }>();
  const apptId = params.apptId ? decodeURIComponent(params.apptId) : "";
  const { profile } = useAuth();

  const appointmentsApi = useMemo(() => createAppointmentsApi(), []);
  const reportsApi = useMemo(() => createReportsApi(), []);
  const prescriptionsApi = useMemo(() => createPrescriptionsApi(), []);
  const paymentsApi = useMemo(() => createPaymentsApi(), []);

  const [appointment, setAppointment] = useState<AppointmentView | null>(null);
  const [reports, setReports] = useState<SanitizedReportView[]>([]);
  const [prescriptions, setPrescriptions] = useState<PrescriptionView[]>([]);
  const [versionsByRx, setVersionsByRx] = useState<
    Record<string, PrescriptionVersionView[]>
  >({});
  const [payments, setPayments] = useState<AppointmentPaymentsResponse | null>(null);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  const [paymentMessage, setPaymentMessage] = useState<string | null>(null);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);

  const loadAll = useCallback(async () => {
    if (!apptId) return;
    setLoading(true);
    setError(null);
    try {
      const [apptRes, reportRes, rxRes, payRes] = await Promise.all([
        appointmentsApi.getAppointmentById(apptId),
        reportsApi.listReports(apptId, { status: "CONFIRMED" }),
        prescriptionsApi.listAppointmentPrescriptions(apptId),
        paymentsApi.listAppointmentPayments(apptId),
      ]);
      setAppointment(apptRes);
      setReports(reportRes.items);
      setPrescriptions(rxRes.items);
      setPayments(payRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load appointment details");
    } finally {
      setLoading(false);
    }
  }, [appointmentsApi, apptId, paymentsApi, prescriptionsApi, reportsApi]);

  useEffect(() => {
    const id = setTimeout(() => {
      void loadAll();
    }, 0);
    return () => clearTimeout(id);
  }, [loadAll]);

  useRealtimeEntityRefresh({
    appointmentId: apptId,
    onRefresh: () => {
      void loadAll();
    },
  });

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !apptId) return;

    setUploadError(null);
    setUploadStatus(null);
    const check = validateReportFile(file);
    if (!check.ok) {
      setUploadError(check.message);
      return;
    }

    setUploading(true);
    try {
      setUploadStatus("1/3 Requesting pre-signed upload URL...");
      const presigned = await reportsApi.requestUploadUrl(apptId, {
        fileName: file.name,
        contentType: check.contentType,
        sizeBytes: file.size,
      });

      setUploadStatus("2/3 Uploading encrypted object directly to private S3...");
      await reportsApi.uploadFileToPresignedS3({
        uploadUrl: presigned.uploadUrl,
        requiredHeaders: presigned.requiredHeaders,
        file,
      });

      setUploadStatus("3/3 Verifying file magic bytes and confirming report...");
      const confirmed = await reportsApi.confirmUpload(
        apptId,
        presigned.report.reportId
      );
      setUploadStatus(`Confirmed upload: ${confirmed.report.fileName}`);
      const refreshed = await reportsApi.listReports(apptId, { status: "CONFIRMED" });
      setReports(refreshed.items);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Report upload failed");
      setUploadStatus(null);
    } finally {
      setUploading(false);
    }
  };

  const handleDownloadReport = async (reportId: string) => {
    if (!apptId) return;
    setUploadError(null);
    try {
      const res = await reportsApi.getDownloadUrl(apptId, reportId);
      window.open(res.downloadUrl, "_blank", "noopener,noreferrer");
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Failed to issue download URL");
    }
  };

  const handleLoadVersions = async (prescriptionId: string) => {
    if (!apptId) return;
    try {
      const res = await prescriptionsApi.listPrescriptionVersions(apptId, prescriptionId);
      setVersionsByRx((prev) => ({ ...prev, [prescriptionId]: res.items }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load version history");
    }
  };

  const handlePayNow = async () => {
    if (!apptId) return;
    setPaying(true);
    setPaymentError(null);
    setPaymentMessage(null);
    try {
      const orderRes = await paymentsApi.createPaymentOrder(apptId);
      await loadRazorpayCheckoutScript();
      if (!window.Razorpay) {
        throw new Error("Razorpay Checkout failed to initialize");
      }

      const instance = new window.Razorpay({
        key: orderRes.checkout.keyId,
        order_id: orderRes.checkout.orderId,
        amount: orderRes.checkout.amountPaise,
        currency: orderRes.checkout.currency,
        name: "CarePortal Consultation",
        description: `Appointment ${apptId}`,
        prefill: {
          name: profile?.name,
          email: profile?.email,
        },
        handler: (response) => {
          void (async () => {
            try {
              const verified = await paymentsApi.verifyPayment(apptId, response);
              setPaymentMessage(
                verified.alreadyPaid
                  ? "Payment already verified as PAID."
                  : `Server verification complete: ${verified.appointmentPaymentStatus}`
              );
              await loadAll();
            } catch (err) {
              if (err instanceof ApiClientError && err.status === 409) {
                setPaymentMessage(err.message);
                await loadAll();
              } else {
                setPaymentError(
                  err instanceof Error ? err.message : "Server payment verification failed"
                );
              }
            } finally {
              setPaying(false);
            }
          })();
        },
        modal: {
          ondismiss: () => {
            setPaying(false);
          },
        },
      });

      instance.on("payment.failed", (failure) => {
        void (async () => {
          try {
            await paymentsApi.recordClientFailure(
              apptId,
              {
                razorpay_order_id: orderRes.checkout.orderId,
                errorCode: failure.error?.code,
                errorDescription: failure.error?.description,
                errorSource: failure.error?.source,
              },
              generateIdempotencyKey("pay-fail")
            );
          } catch {
            // Failure message below surfaces checkout failure even if audit/fail recording fails
          } finally {
            setPaymentError(
              failure.error?.description ?? "Payment failed in Razorpay Test Mode"
            );
            setPaying(false);
            await loadAll();
          }
        })();
      });

      instance.open();
    } catch (err) {
      setPaymentError(err instanceof Error ? err.message : "Could not start payment");
      setPaying(false);
    }
  };

  const canUploadReport =
    appointment &&
    appointment.status !== "REJECTED" &&
    appointment.status !== "CANCELLED";
  const canPay =
    appointment &&
    (appointment.status === "PENDING" || appointment.status === "CONFIRMED") &&
    (appointment.paymentStatus === "UNPAID" ||
      appointment.paymentStatus === "ORDER_CREATED" ||
      appointment.paymentStatus === "FAILED");

  return (
    <AppShell
      title={`Appointment ${apptId}`}
      subtitle="View appointment status, upload confirmed reports, review prescriptions, and complete Razorpay Test Mode checkout."
    >
      <DataState
        loading={loading}
        error={error}
        isEmpty={!appointment}
        loadingText="Loading appointment workspace..."
        emptyTitle="Appointment not found"
        onRetry={() => void loadAll()}
      >
        {appointment ? (
          <div className="space-y-6">
            <section className="rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-lg font-bold text-slate-900">
                    {appointment.doctorName} ({appointment.specialty})
                  </h2>
                  <p className="mt-1 text-xs text-slate-600">
                    {appointment.date} {appointment.startTime}–{appointment.endTime} IST · Fee: ₹
                    {appointment.consultationFeeInr ?? "--"}
                  </p>
                  {appointment.reason ? (
                    <p className="mt-2 text-sm text-slate-700">Reason: {appointment.reason}</p>
                  ) : null}
                  {appointment.statusReason ? (
                    <p className="mt-1 text-xs text-slate-500">
                      Status note: {appointment.statusReason}
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <StatusBadge status={appointment.status} />
                  <StatusBadge status={appointment.paymentStatus} />
                </div>
              </div>
            </section>

            {/* Medical Reports */}
            <section className="rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-bold text-slate-900">Medical Reports</h2>
                  <p className="text-xs text-slate-600">
                    PDF, JPG, or PNG only (max 5 MB). Stored encrypted in private S3 and accessed
                    via short-lived pre-signed URLs.
                  </p>
                </div>
                {canUploadReport ? (
                  <label className="cursor-pointer rounded-md bg-sky-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-sky-800">
                    {uploading ? "Uploading..." : "Upload Report"}
                    <input
                      type="file"
                      accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
                      disabled={uploading}
                      onChange={(e) => void handleFileChange(e)}
                      className="sr-only"
                    />
                  </label>
                ) : null}
              </div>

              {uploadStatus ? (
                <p role="status" className="mt-3 text-xs font-medium text-sky-800">
                  {uploadStatus}
                </p>
              ) : null}
              {uploadError ? (
                <p role="alert" className="mt-3 rounded-md bg-rose-50 p-2 text-xs text-rose-800">
                  {uploadError}
                </p>
              ) : null}

              <div className="mt-4 divide-y divide-slate-100">
                {reports.length === 0 ? (
                  <p className="text-xs text-slate-500">No confirmed reports uploaded yet.</p>
                ) : (
                  reports.map((rpt) => (
                    <div
                      key={rpt.reportId}
                      className="flex flex-wrap items-center justify-between gap-2 py-2.5"
                    >
                      <div>
                        <p className="text-sm font-medium text-slate-900">{rpt.fileName}</p>
                        <p className="text-xs text-slate-500">
                          {rpt.contentType} ·{" "}
                          {Math.round((rpt.actualSizeBytes ?? rpt.declaredSizeBytes) / 1024)} KB
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDownloadReport(rpt.reportId)}
                        className="rounded-md border border-slate-300 px-3 py-1 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                      >
                        Download (Signed URL)
                      </button>
                    </div>
                  ))
                )}
              </div>
            </section>

            {/* Prescriptions */}
            <section className="rounded-xl border border-slate-200 bg-white p-5">
              <h2 className="text-base font-bold text-slate-900">Prescriptions</h2>
              {prescriptions.length === 0 ? (
                <p className="mt-2 text-xs text-slate-500">
                  No prescription has been issued for this appointment yet.
                </p>
              ) : (
                <div className="mt-4 space-y-4">
                  {prescriptions.map((rx) => (
                    <div
                      key={rx.prescriptionId}
                      className="rounded-lg border border-slate-200 bg-slate-50 p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm font-bold text-slate-900">
                          Prescription v{rx.currentVersion} · Issued {rx.prescribedDate}
                        </p>
                        <button
                          type="button"
                          onClick={() => void handleLoadVersions(rx.prescriptionId)}
                          className="text-xs font-semibold text-sky-700 hover:underline"
                        >
                          View immutable version history
                        </button>
                      </div>
                      {rx.diagnosisSummary ? (
                        <p className="mt-2 text-xs text-slate-700">
                          Diagnosis: {rx.diagnosisSummary}
                        </p>
                      ) : null}
                      {rx.clinicalNotes ? (
                        <p className="mt-1 text-xs text-slate-600">Notes: {rx.clinicalNotes}</p>
                      ) : null}
                      <ul className="mt-3 space-y-1 text-xs text-slate-800">
                        {rx.medicines.map((med, i) => (
                          <li key={`${rx.prescriptionId}-${i}`}>
                            • <span className="font-semibold">{med.name}</span> — {med.dosage},{" "}
                            {med.frequency}, {med.duration}
                            {med.instructions ? ` (${med.instructions})` : ""}
                          </li>
                        ))}
                      </ul>

                      {versionsByRx[rx.prescriptionId] ? (
                        <div className="mt-3 border-t border-slate-200 pt-3 text-xs text-slate-600">
                          <p className="font-semibold text-slate-800">Version History:</p>
                          {versionsByRx[rx.prescriptionId]!.map((ver) => (
                            <p key={ver.version} className="mt-1">
                              v{ver.version} ({ver.createdAt}) — {ver.medicines.length} medicine(s)
                              {ver.amendmentReason ? ` · Amendment: ${ver.amendmentReason}` : ""}
                            </p>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Razorpay Test Mode Payment */}
            <section className="rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    Consultation Payment (Razorpay Test Mode)
                  </h2>
                  <p className="text-xs text-slate-600">
                    Payment status is finalized strictly by server HMAC & Razorpay status checks.
                  </p>
                </div>
                {canPay ? (
                  <button
                    type="button"
                    disabled={paying}
                    onClick={() => void handlePayNow()}
                    className="rounded-md bg-emerald-700 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                  >
                    {paying ? "Processing..." : "Pay with Razorpay Test Mode"}
                  </button>
                ) : null}
              </div>

              {paymentMessage ? (
                <div role="status" className="mt-3 rounded-md bg-emerald-50 p-3 text-xs text-emerald-900">
                  {paymentMessage}
                </div>
              ) : null}
              {paymentError ? (
                <div role="alert" className="mt-3 rounded-md bg-rose-50 p-3 text-xs text-rose-900">
                  {paymentError}
                </div>
              ) : null}

              {payments?.order ? (
                <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                  Order {payments.order.razorpayOrderId ?? payments.order.receipt} · Amount:{" "}
                  {formatInrFromPaise(payments.order.amountPaise)} · Captured:{" "}
                  {formatInrFromPaise(payments.order.capturedAmountPaise)} · Refunded:{" "}
                  {formatInrFromPaise(payments.order.refundedAmountPaise)}
                </div>
              ) : null}

              {payments && payments.attempts.length > 0 ? (
                <div className="mt-3 space-y-1.5 text-xs">
                  <p className="font-semibold text-slate-800">Payment Attempts:</p>
                  {payments.attempts.map((att) => (
                    <div
                      key={att.attemptId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-100 px-3 py-2"
                    >
                      <span>
                        {att.razorpayPaymentId ?? att.attemptId} ·{" "}
                        {formatInrFromPaise(att.amountPaise)} · {att.source}
                        {att.failureDescription ? ` (${att.failureDescription})` : ""}
                      </span>
                      <StatusBadge status={att.status} />
                    </div>
                  ))}
                </div>
              ) : null}

              {payments && payments.refunds.length > 0 ? (
                <div className="mt-3 space-y-1.5 text-xs">
                  <p className="font-semibold text-slate-800">Refunds:</p>
                  {payments.refunds.map((rf) => (
                    <div
                      key={rf.refundId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-100 px-3 py-2"
                    >
                      <span>
                        {rf.refundId} · {formatInrFromPaise(rf.amountPaise)} · {rf.reason}
                      </span>
                      <StatusBadge status={rf.status} />
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
          </div>
        ) : null}
      </DataState>
    </AppShell>
  );
}

export default function PatientAppointmentDetailPage() {
  return (
    <RoleGuard allowedRoles={["PATIENT"]}>
      <PatientAppointmentDetailContent />
    </RoleGuard>
  );
}
