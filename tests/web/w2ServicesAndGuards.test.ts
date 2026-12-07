import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { ApiClientError, createWebApiClient } from "../../lib/api/client";
import { AuthSessionManager, type StorageLike } from "../../lib/auth/session";
import {
  evaluateRouteAccess,
  generateIdempotencyKey,
  getDefaultDashboardForRole,
  parseAccountRestriction,
  validateDoctorSlotInput,
  validateReportFile,
} from "../../lib/validation/clinic";
import { createAdminApi } from "../../features/admin/services/adminApi";
import { createAppointmentsApi } from "../../features/appointments/services/appointmentsApi";
import { createAuthApi } from "../../features/auth/services/authApi";
import { createDoctorsApi } from "../../features/doctors/services/doctorsApi";
import { createNotificationsApi } from "../../features/notifications/services/notificationsApi";
import { createPaymentsApi } from "../../features/payments/services/paymentsApi";
import { createPrescriptionsApi } from "../../features/prescriptions/services/prescriptionsApi";
import { createReportsApi } from "../../features/reports/services/reportsApi";

function createMemoryStorage(): StorageLike {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createAuthenticatedSessionManager() {
  const sm = new AuthSessionManager({
    storage: createMemoryStorage(),
    nowMs: () => 1_700_000_000_000,
  });
  sm.setLoginSession({
    accessToken: "test-access-token",
    idToken: "test-id-token",
    refreshToken: "test-refresh-token",
    expiresIn: 3600,
    user: {
      userId: "user-1",
      email: "user@example.com",
      name: "Test User",
      role: "PATIENT",
    },
  });
  return sm;
}

describe("Stage W2 — RBAC Guards, Domain Validators & Role Service Contracts", () => {
  it("enforces authoritative /me RBAC route evaluation and distinguishes PENDING_APPROVAL vs SUSPENDED doctors", () => {
    assert.equal(
      evaluateRouteAccess({
        status: "loading",
        profile: null,
        accountRestriction: null,
        allowedRoles: ["PATIENT"],
      }),
      "loading"
    );

    assert.equal(
      evaluateRouteAccess({
        status: "unauthenticated",
        profile: null,
        accountRestriction: null,
        allowedRoles: ["PATIENT"],
      }),
      "unauthenticated"
    );

    const pendingErr = new ApiClientError({
      status: 403,
      code: "FORBIDDEN",
      message: "Doctor account is awaiting approval",
      details: {
        reason: "DOCTOR_PENDING_APPROVAL",
        approvalStatus: "PENDING_APPROVAL",
      },
    });
    const pendingRestriction = parseAccountRestriction(pendingErr);
    assert.deepEqual(pendingRestriction, {
      reason: "DOCTOR_PENDING_APPROVAL",
      approvalStatus: "PENDING_APPROVAL",
      message: "Doctor account is awaiting approval",
    });

    const suspendedErr = new ApiClientError({
      status: 403,
      code: "FORBIDDEN",
      message: "Account suspended by admin",
      details: {
        reason: "ACCOUNT_SUSPENDED",
        approvalStatus: "SUSPENDED",
      },
    });
    const suspendedRestriction = parseAccountRestriction(suspendedErr);
    assert.deepEqual(suspendedRestriction, {
      reason: "ACCOUNT_SUSPENDED",
      approvalStatus: "SUSPENDED",
      message: "Account suspended by admin",
    });

    const rejectedErr = new ApiClientError({
      status: 403,
      code: "FORBIDDEN",
      message: "Doctor application was rejected by Admin",
      details: {
        reason: "DOCTOR_REJECTED",
        approvalStatus: "REJECTED",
      },
    });
    assert.deepEqual(parseAccountRestriction(rejectedErr), {
      reason: "DOCTOR_REJECTED",
      approvalStatus: "REJECTED",
      message: "Doctor application was rejected by Admin",
    });

    assert.equal(
      evaluateRouteAccess({
        status: "unauthenticated",
        profile: null,
        accountRestriction: pendingRestriction,
        allowedRoles: ["DOCTOR"],
      }),
      "restricted"
    );

    assert.equal(
      evaluateRouteAccess({
        status: "authenticated",
        profile: {
          userId: "doc-u1",
          email: "doc@example.com",
          name: "Dr. Test",
          role: "DOCTOR",
          emailVerified: true,
          approvalStatus: "APPROVED",
          doctorId: "doc-1",
        },
        accountRestriction: null,
        allowedRoles: ["ADMIN"],
      }),
      "forbidden"
    );

    assert.equal(
      evaluateRouteAccess({
        status: "authenticated",
        profile: {
          userId: "adm-u1",
          email: "admin@example.com",
          name: "Admin",
          role: "ADMIN",
          emailVerified: true,
          approvalStatus: "ACTIVE",
        },
        accountRestriction: null,
        allowedRoles: ["ADMIN"],
      }),
      "allowed"
    );

    assert.equal(getDefaultDashboardForRole("PATIENT"), "/patient/dashboard");
    assert.equal(getDefaultDashboardForRole("DOCTOR"), "/doctor/dashboard");
    assert.equal(getDefaultDashboardForRole("ADMIN"), "/admin/dashboard");
  });

  it("validates IST clinic slots (08:00-20:00, 15-120m in 15m steps) and S3 report constraints", () => {
    assert.equal(
      validateDoctorSlotInput({
        date: "2026-12-10",
        startTime: "09:00",
        endTime: "09:30",
      }).ok,
      true
    );
    assert.equal(
      validateDoctorSlotInput({
        date: "2026-02-30",
        startTime: "09:00",
        endTime: "09:30",
      }).ok,
      false
    );
    assert.equal(
      validateDoctorSlotInput({
        date: "2026-12-10",
        startTime: "07:30",
        endTime: "08:30",
      }).ok,
      false
    );
    assert.equal(
      validateDoctorSlotInput({
        date: "2026-12-10",
        startTime: "10:00",
        endTime: "10:20",
      }).ok,
      false
    );
    assert.equal(
      validateDoctorSlotInput({
        date: "2026-12-10",
        startTime: "10:00",
        endTime: "13:00",
      }).ok,
      false
    );

    assert.deepEqual(
      validateReportFile({
        name: "cbc-report.pdf",
        type: "application/pdf",
        size: 1024,
      }),
      { ok: true, contentType: "application/pdf" }
    );
    assert.equal(
      validateReportFile({
        name: "malicious.exe",
        type: "application/octet-stream",
        size: 1024,
      }).ok,
      false
    );
    assert.equal(
      validateReportFile({
        name: "mismatch.pdf",
        type: "image/png",
        size: 1024,
      }).ok,
      false
    );
    assert.equal(
      validateReportFile({
        name: "oversized.png",
        type: "image/png",
        size: 5 * 1024 * 1024 + 1,
      }).ok,
      false
    );
  });

  it("uploads directly to pre-signed S3 URL without Authorization Bearer header and calls required endpoints with Idempotency-Key", async () => {
    const sm = createAuthenticatedSessionManager();
    const apiRequests: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: Record<string, unknown>;
    }> = [];
    const s3Requests: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
    }> = [];

    const apiFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      apiRequests.push({ url, method, headers, body });

      if (url.endsWith("/appointments")) {
        return jsonResponse(
          { appointment: { appointmentId: "appt-1", status: "PENDING" }, replayed: false },
          201
        );
      }
      if (url.endsWith("/prescriptions")) {
        return jsonResponse(
          { prescription: { prescriptionId: "rx-1", currentVersion: 1 }, replayed: false },
          201
        );
      }
      if (url.endsWith("/amend")) {
        return jsonResponse({
          prescription: { prescriptionId: "rx-1", currentVersion: 2 },
          replayed: false,
        });
      }
      if (url.endsWith("/payments/order")) {
        return jsonResponse(
          {
            paymentOrder: { appointmentId: "appt-1" },
            checkout: { keyId: "rzp_test_1", orderId: "order_1", amountPaise: 50000, currency: "INR", receipt: "rcpt-1", appointmentId: "appt-1" },
            reusedOrder: false,
          },
          201
        );
      }
      if (url.endsWith("/payments/refund")) {
        return jsonResponse({
          refund: { refundId: "ref-1", amountPaise: 50000, status: "PROCESSED" },
          paymentOrder: { appointmentId: "appt-1" },
          appointmentPaymentStatus: "REFUNDED",
          replayed: false,
        });
      }
      if (url.includes("/notifications/read-all")) {
        const callCount = apiRequests.filter((r) =>
          r.url.includes("/notifications/read-all")
        ).length;
        return jsonResponse({
          updatedCount: 25,
          unreadCount: callCount === 1 ? 5 : 0,
          hasMore: callCount === 1,
        });
      }
      return jsonResponse({ ok: true });
    };

    const s3Fetch: typeof fetch = async (input, init) => {
      const headersObj: Record<string, string> = {};
      if (init?.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headersObj[k] = v;
        });
      }
      s3Requests.push({
        url: String(input),
        method: init?.method ?? "PUT",
        headers: headersObj,
      });
      return new Response(null, { status: 200 });
    };

    const apiClient = createWebApiClient({
      apiBaseUrl: "http://localhost:3001",
      sessionManager: sm,
      fetchImpl: apiFetch,
    });

    const reportsApi = createReportsApi(apiClient, s3Fetch);
    await reportsApi.uploadFileToPresignedS3({
      uploadUrl: "https://s3.ap-south-1.amazonaws.com/bucket/staging/r1?X-Amz-Signature=abc",
      requiredHeaders: {
        "Content-Type": "application/pdf",
        Authorization: "should-be-stripped",
      },
      file: new Blob(["%PDF-1.4"], { type: "application/pdf" }),
    });

    assert.equal(s3Requests.length, 1);
    assert.equal(s3Requests[0]?.method, "PUT");
    assert.equal(s3Requests[0]?.headers["authorization"], undefined);
    assert.equal(s3Requests[0]?.headers["content-type"], "application/pdf");

    const appointmentsApi = createAppointmentsApi(apiClient);
    await appointmentsApi.bookAppointment(
      {
        doctorId: "doc-1",
        date: "2026-12-10",
        startTime: "10:00",
        reason: "Fever check",
      },
      "idem-book-1"
    );

    const prescriptionsApi = createPrescriptionsApi(apiClient);
    await prescriptionsApi.createPrescription(
      "appt-1",
      {
        medicines: [
          {
            name: "Paracetamol",
            dosage: "500mg",
            frequency: "Twice daily",
            duration: "3 days",
          },
        ],
      },
      "idem-rx-1"
    );
    await prescriptionsApi.amendPrescription(
      "appt-1",
      "rx-1",
      {
        expectedVersion: 1,
        amendmentReason: "Adjusted duration",
        medicines: [
          {
            name: "Paracetamol",
            dosage: "500mg",
            frequency: "Twice daily",
            duration: "5 days",
          },
        ],
      },
      "idem-rx-amend-1"
    );

    const paymentsApi = createPaymentsApi(apiClient);
    await paymentsApi.createPaymentOrder("appt-1", "idem-pay-order-1");

    const adminApi = createAdminApi(apiClient);
    await adminApi.initiateRefund(
      "appt-1",
      { reason: "Doctor unavailable" },
      "idem-refund-1"
    );

    const notificationsApi = createNotificationsApi(apiClient);
    const readAllSummary = await notificationsApi.markAllReadAllBatches();
    assert.equal(readAllSummary.updatedCount, 50);
    assert.equal(readAllSummary.unreadCount, 0);
    assert.equal(readAllSummary.hasMore, false);

    const doctorsApi = createDoctorsApi(apiClient);
    await doctorsApi.listApprovedDoctors({ specialty: "Cardiology" });

    assert.equal(
      apiRequests.find((r) => r.url.endsWith("/appointments"))?.headers[
        "Idempotency-Key"
      ],
      "idem-book-1"
    );
    assert.equal(
      apiRequests.find((r) => r.url.endsWith("/prescriptions"))?.headers[
        "Idempotency-Key"
      ],
      "idem-rx-1"
    );
    assert.equal(
      apiRequests.find((r) => r.url.endsWith("/amend"))?.headers[
        "Idempotency-Key"
      ],
      "idem-rx-amend-1"
    );
    assert.equal(
      apiRequests.find((r) => r.url.endsWith("/payments/order"))?.headers[
        "Idempotency-Key"
      ],
      "idem-pay-order-1"
    );
    assert.equal(
      apiRequests.find((r) => r.url.endsWith("/payments/refund"))?.headers[
        "Idempotency-Key"
      ],
      "idem-refund-1"
    );
    assert.match(generateIdempotencyKey("test"), /^test-/);
  });

  it("enforces Admin privacy statically: Admin portal and adminApi never reference reports or clinical prescriptions", () => {
    const repoRoot = path.resolve(process.cwd(), "doctor-appointment-web");
    const effectiveRoot = fs.existsSync(path.join(repoRoot, "features"))
      ? repoRoot
      : process.cwd();

    const adminPaths = [
      path.join(effectiveRoot, "features/admin/services/adminApi.ts"),
      path.join(effectiveRoot, "features/admin/components/AdminCharts.tsx"),
      path.join(effectiveRoot, "app/admin/dashboard/page.tsx"),
      path.join(effectiveRoot, "app/admin/doctors/page.tsx"),
      path.join(effectiveRoot, "app/admin/users/page.tsx"),
      path.join(effectiveRoot, "app/admin/appointments/page.tsx"),
      path.join(effectiveRoot, "app/admin/payments/page.tsx"),
      path.join(effectiveRoot, "app/admin/audit-logs/page.tsx"),
      path.join(effectiveRoot, "app/admin/settings/page.tsx"),
    ];

    for (const filePath of adminPaths) {
      const content = fs.readFileSync(filePath, "utf8");
      assert.equal(
        content.includes("reportsApi") || content.includes("download-url"),
        false,
        `Admin file ${filePath} must never access medical report APIs or download URLs`
      );
      assert.equal(
        content.includes("prescriptionsApi") || content.includes("/prescriptions"),
        false,
        `Admin file ${filePath} must never access clinical prescription endpoints`
      );
    }
  });

  it("clears tokens on structured 403 account restrictions during OTP verify/me hydration and strips client role fields on register", async () => {
    const storage = createMemoryStorage();
    const sm = new AuthSessionManager({ storage, nowMs: () => 1_700_000_000_000 });
    const postedBodies: Array<{ url: string; body?: Record<string, unknown> }> = [];
    let mode: "pending_verify" | "suspended_me" = "pending_verify";

    const apiClient = createWebApiClient({
      apiBaseUrl: "http://localhost:3001",
      sessionManager: sm,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        postedBodies.push({ url, body });

        if (url.endsWith("/auth/register")) {
          return jsonResponse(
            {
              status: "CONFIRMATION_REQUIRED",
              email: "pat***@example.com",
              message: "Confirmation sent",
            },
            201
          );
        }
        if (url.endsWith("/auth/otp/verify")) {
          if (mode === "pending_verify") {
            return jsonResponse(
              {
                error: {
                  code: "FORBIDDEN",
                  message: "Doctor account is awaiting approval",
                  details: {
                    reason: "DOCTOR_PENDING_APPROVAL",
                    approvalStatus: "PENDING_APPROVAL",
                  },
                },
              },
              403
            );
          }
          return jsonResponse({
            accessToken: "temp-access",
            idToken: "temp-id",
            refreshToken: "temp-refresh",
            expiresIn: 3600,
            user: {
              userId: "doc-u1",
              email: "doc@example.com",
              name: "Dr. Temp",
              role: "DOCTOR",
              doctorId: "doc-1",
            },
          });
        }
        if (url.endsWith("/me")) {
          return jsonResponse(
            {
              error: {
                code: "FORBIDDEN",
                message: "Account suspended",
                details: {
                  reason: "ACCOUNT_SUSPENDED",
                  approvalStatus: "SUSPENDED",
                },
              },
            },
            403
          );
        }
        return jsonResponse({ ok: true });
      },
    });

    const authApi = createAuthApi({ apiClient, sessionManager: sm });

    await authApi.register({
      name: "Patient One",
      email: "  PAT@Example.com ",
      role: "ADMIN",
    } as unknown as { name: string; email: string });
    const regReq = postedBodies.find((p) => p.url.endsWith("/auth/register"));
    assert.deepEqual(regReq?.body, {
      name: "Patient One",
      email: "pat@example.com",
    });

    await assert.rejects(
      () =>
        authApi.verifyLoginOtp({
          challengeId: "ch-1",
          email: "doc@example.com",
          otp: "123456",
        }),
      (err) => {
        const info = parseAccountRestriction(err);
        assert.equal(info?.reason, "DOCTOR_PENDING_APPROVAL");
        assert.equal(info?.approvalStatus, "PENDING_APPROVAL");
        return true;
      }
    );
    assert.equal(sm.hasStoredSession(), false);

    mode = "suspended_me";
    await assert.rejects(
      () =>
        authApi.verifyLoginOtp({
          challengeId: "ch-2",
          email: "doc@example.com",
          otp: "654321",
        }),
      (err) => {
        const info = parseAccountRestriction(err);
        assert.equal(info?.reason, "ACCOUNT_SUSPENDED");
        assert.equal(info?.approvalStatus, "SUSPENDED");
        return true;
      }
    );
    assert.equal(sm.hasStoredSession(), false);
    assert.equal(sm.getAccessToken(), null);
  });

  it("executes full 3-step report S3 upload -> confirm -> list -> download-url and aborts confirm if S3 PUT fails", async () => {
    const sm = createAuthenticatedSessionManager();
    const apiCalls: string[] = [];
    let failS3 = false;

    const apiClient = createWebApiClient({
      apiBaseUrl: "http://localhost:3001",
      sessionManager: sm,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        apiCalls.push(`${method} ${url}`);
        if (url.endsWith("/reports/upload-url")) {
          return jsonResponse(
            {
              report: {
                reportId: "rep-1",
                appointmentId: "appt-1",
                patientId: "pat-1",
                doctorId: "doc-1",
                fileName: "scan.pdf",
                contentType: "application/pdf",
                declaredSizeBytes: 512,
                status: "PENDING_UPLOAD",
                expiresAt: 1_700_003_600,
                createdAt: "2026-12-06T00:00:00Z",
                updatedAt: "2026-12-06T00:00:00Z",
              },
              uploadUrl: "https://s3.ap-south-1.amazonaws.com/clinic/rep-1",
              expiresInSeconds: 300,
              requiredHeaders: { "Content-Type": "application/pdf" },
            },
            201
          );
        }
        if (url.endsWith("/reports/rep-1/confirm")) {
          return jsonResponse({
            report: { reportId: "rep-1", status: "CONFIRMED", fileName: "scan.pdf" },
            idempotent: false,
          });
        }
        if (url.includes("/reports/rep-1/download-url")) {
          return jsonResponse({
            report: { reportId: "rep-1", status: "CONFIRMED", fileName: "scan.pdf" },
            downloadUrl: "https://s3.ap-south-1.amazonaws.com/clinic/confirmed/rep-1",
            expiresInSeconds: 120,
          });
        }
        if (url.includes("/reports?")) {
          return jsonResponse({
            items: [{ reportId: "rep-1", status: "CONFIRMED", fileName: "scan.pdf" }],
          });
        }
        return jsonResponse({});
      },
    });

    const reportsApi = createReportsApi(apiClient, async () => {
      if (failS3) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 200 });
    });

    const presigned = await reportsApi.requestUploadUrl("appt-1", {
      fileName: "scan.pdf",
      contentType: "application/pdf",
      sizeBytes: 512,
    });
    await reportsApi.uploadFileToPresignedS3({
      uploadUrl: presigned.uploadUrl,
      requiredHeaders: presigned.requiredHeaders,
      file: new Blob(["%PDF"], { type: "application/pdf" }),
    });
    const confirmed = await reportsApi.confirmUpload("appt-1", presigned.report.reportId);
    assert.equal(confirmed.report.status, "CONFIRMED");

    const listed = await reportsApi.listReports("appt-1", { status: "CONFIRMED" });
    assert.equal(listed.items.length, 1);

    const download = await reportsApi.getDownloadUrl("appt-1", "rep-1");
    assert.match(download.downloadUrl, /^https:\/\/s3\./);

    failS3 = true;
    const beforeFailureCount = apiCalls.length;
    await assert.rejects(() =>
      reportsApi.uploadFileToPresignedS3({
        uploadUrl: presigned.uploadUrl,
        requiredHeaders: presigned.requiredHeaders,
        file: new Blob(["%PDF"], { type: "application/pdf" }),
      })
    );
    assert.equal(apiCalls.length, beforeFailureCount);
  });

  it("covers payment verification/failure recording, doctor slots/transitions, appointment pagination budget, and admin operational contracts", async () => {
    const sm = createAuthenticatedSessionManager();
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: Record<string, unknown> }> = [];

    const apiClient = createWebApiClient({
      apiBaseUrl: "http://localhost:3001",
      sessionManager: sm,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        calls.push({ url, method, headers, body });

        if (url.endsWith("/payments/verify")) {
          return jsonResponse({
            paymentOrder: { appointmentId: "appt-1", appointmentPaymentStatus: "PAID" },
            appointmentPaymentStatus: "PAID",
            alreadyPaid: false,
          });
        }
        if (url.endsWith("/payments/fail")) {
          return jsonResponse({
            attempt: { attemptId: "att-1", status: "FAILED" },
            appointmentPaymentStatus: "FAILED",
            replayed: false,
          });
        }
        if (url.includes("/appointments?")) {
          return jsonResponse({
            items: [],
            nextCursor: "cur-2",
            hasMore: true,
            pageBudgetExhausted: true,
          });
        }
        if (url.endsWith("/admin/dashboard/charts?days=30")) {
          return jsonResponse({
            timezone: "Asia/Kolkata",
            days: 30,
            startDate: "2026-11-07",
            endDate: "2026-12-06",
            dailyCounts: [],
            upcomingDailyCounts: [],
            statusCounts: { PENDING: 1, CONFIRMED: 2, COMPLETED: 3, REJECTED: 0, CANCELLED: 0 },
            totalBookedInRange: 6,
            totalUpcomingBookedInRange: 2,
            totalStatusAppointments: 6,
            serverTime: "2026-12-06T00:00:00Z",
          });
        }
        return jsonResponse({ ok: true });
      },
    });

    const paymentsApi = createPaymentsApi(apiClient);
    const verified = await paymentsApi.verifyPayment("appt-1", {
      razorpay_order_id: "order_123",
      razorpay_payment_id: "pay_123456",
      razorpay_signature: "sig_abcdef1234567890",
    });
    assert.equal(verified.appointmentPaymentStatus, "PAID");

    const failed = await paymentsApi.recordClientFailure(
      "appt-1",
      {
        razorpay_order_id: "order_123",
        errorCode: "BAD_REQUEST_ERROR",
        errorDescription: "Card declined",
      },
      "idem-fail-1"
    );
    assert.equal(failed.appointmentPaymentStatus, "FAILED");
    assert.equal(
      calls.find((c) => c.url.endsWith("/payments/fail"))?.headers["Idempotency-Key"],
      "idem-fail-1"
    );

    const doctorsApi = createDoctorsApi(apiClient);
    await doctorsApi.createDoctorSlot({
      date: "2026-12-10",
      startTime: "10:00",
      endTime: "10:30",
    });
    await doctorsApi.getDoctorSlotsForDate("doc-1", "2026-12-10");
    await doctorsApi.deleteDoctorSlot("2026-12-10", "10:00");
    await doctorsApi.getDoctorProfile();
    await doctorsApi.updateDoctorProfile({
      name: "Dr. Nair",
      specialty: "Cardiology",
      qualifications: "MBBS, DM",
      experienceYears: 11,
      consultationFeeInr: 850,
    });
    await doctorsApi.listAuthorizedPatients({ q: "Asha" });
    assert.ok(calls.some((c) => c.method === "POST" && c.url.endsWith("/doctor/slots")));
    assert.ok(calls.some((c) => c.method === "PATCH" && c.url.endsWith("/doctor/profile")));
    assert.ok(calls.some((c) => c.method === "GET" && c.url.includes("/doctor/patients")));
    assert.ok(
      calls.some((c) => c.method === "DELETE" && c.url.endsWith("/doctor/slots/2026-12-10/10%3A00"))
    );

    const appointmentsApi = createAppointmentsApi(apiClient);
    const page1 = await appointmentsApi.listAppointments({ q: "Asha", limit: 20 });
    assert.equal(page1.pageBudgetExhausted, true);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextCursor, "cur-2");
    await appointmentsApi.transitionStatus("appt-1", {
      status: "REJECTED",
      reason: "Doctor unavailable",
    });

    const adminApi = createAdminApi(apiClient);
    const charts = await adminApi.getDashboardCharts(30);
    assert.equal(charts.totalBookedInRange, 6);
    await adminApi.listAuditLogs({ date: "2026-12-06", limit: 20 });
    await adminApi.updateDoctorApproval("doc-1", {
      approvalStatus: "SUSPENDED",
      reason: "Verification expired",
    });
    await adminApi.updateDoctorApproval("doc-2", {
      approvalStatus: "REJECTED",
      reason: "Invalid credentials",
    });
    await adminApi.listUsers({ role: "PATIENT", q: "Asha" });
    await adminApi.updateUserStatus("u-pat-1", { approvalStatus: "SUSPENDED" });
    await adminApi.updateUserRole("u-pat-1", { role: "ADMIN" });
    await adminApi.getSystemConfig();
    await adminApi.updateSystemConfig({
      clinicName: "CarePortal Central",
      patientSelfRegistrationEnabled: true,
      doctorSelfRegistrationEnabled: true,
      defaultConsultationFeeInr: 600,
      maxSlotDurationMinutes: 60,
      maintenanceBanner: "",
      expectedVersion: 1,
    });
    await adminApi.reconcileDoctorSync();
    await adminApi.listAdminPayments({ kind: "REFUND", status: "PENDING" });
    await adminApi.reconcileRefund("appt-1", "ref-1");
    assert.ok(
      calls.some(
        (c) =>
          c.method === "PATCH" && c.url.endsWith("/admin/doctors/doc-1/approval")
      )
    );
    assert.ok(
      calls.some(
        (c) => c.method === "PATCH" && c.url.endsWith("/admin/users/u-pat-1/role")
      )
    );
    assert.ok(
      calls.some((c) => c.method === "PATCH" && c.url.endsWith("/admin/config"))
    );
    assert.ok(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.url.endsWith("/appointments/appt-1/payments/refund/ref-1/reconcile")
      )
    );
  });
});
