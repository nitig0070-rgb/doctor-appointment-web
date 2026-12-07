import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDefaultSessionManager } from "../../lib/auth/session";
import { AppShell } from "../../components/layout/AppShell";
import { DataState } from "../../components/ui/DataState";
import { PaginationControls } from "../../components/ui/PaginationControls";
import { AdminCharts } from "../../features/admin/components/AdminCharts";
import { AuthProvider } from "../../features/auth/hooks/useAuth";
import { NotificationProvider } from "../../features/notifications/hooks/useNotifications";
import AdminAppointmentsPage from "../../app/admin/appointments/page";
import AdminAuditLogsPage from "../../app/admin/audit-logs/page";
import AdminSettingsPage from "../../app/admin/settings/page";
import AdminUsersPage from "../../app/admin/users/page";
import DoctorAppointmentWorkspacePage from "../../app/doctor/appointments/[apptId]/page";
import DoctorPatientsPage from "../../app/doctor/patients/page";
import DoctorProfilePage from "../../app/doctor/profile/page";
import PatientAppointmentDetailPage from "../../app/patient/appointments/[apptId]/page";
import PatientDoctorsPage from "../../app/patient/doctors/page";

const navMocks = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  pathname: "/patient/doctors",
  apptId: "appt-101",
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: navMocks.replace, push: navMocks.push }),
  usePathname: () => navMocks.pathname,
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({ apptId: navMocks.apptId }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function seedRoleSession(role: "PATIENT" | "DOCTOR" | "ADMIN") {
  getDefaultSessionManager().setLoginSession({
    accessToken: `tok-${role.toLowerCase()}`,
    idToken: `id-${role.toLowerCase()}`,
    refreshToken: `ref-${role.toLowerCase()}`,
    expiresIn: 3600,
    user: {
      userId: `u-${role.toLowerCase()}`,
      email: `${role.toLowerCase()}@example.com`,
      name: `Test ${role}`,
      role,
      ...(role === "DOCTOR" ? { doctorId: "doc-1" } : {}),
    },
  });
}

function meResponseFor(role: "PATIENT" | "DOCTOR" | "ADMIN") {
  return {
    userId: `u-${role.toLowerCase()}`,
    email: `${role.toLowerCase()}@example.com`,
    name: `Test ${role}`,
    role,
    emailVerified: true,
    approvalStatus: role === "DOCTOR" ? "APPROVED" : "ACTIVE",
    ...(role === "DOCTOR" ? { doctorId: "doc-1" } : {}),
  };
}

describe("Stage W4 RTL — Shared Primitives, Portals, S3/Razorpay UI & Admin Privacy", () => {
  const prevWsEndpoint = process.env.NEXT_PUBLIC_WS_ENDPOINT;

  beforeEach(() => {
    window.sessionStorage.clear();
    getDefaultSessionManager().clearSession("manual");
    navMocks.replace.mockReset();
    navMocks.push.mockReset();
    navMocks.pathname = "/patient/doctors";
    navMocks.apptId = "appt-101";
    delete (window as { Razorpay?: unknown }).Razorpay;
    process.env.NEXT_PUBLIC_WS_ENDPOINT = "";
  });

  afterEach(() => {
    process.env.NEXT_PUBLIC_WS_ENDPOINT = prevWsEndpoint;
  });

  it("renders DataState, PaginationControls (pageBudgetExhausted), and responsive AppShell role links", async () => {
    const onRetry = vi.fn();
    const onLoadMore = vi.fn();

    const { rerender } = render(
      <DataState loading={true} error={null} isEmpty={true} loadingText="Loading slice..." onRetry={onRetry}>
        <div>Loaded Child</div>
      </DataState>
    );
    expect(screen.getByText("Loading slice...")).toBeInTheDocument();

    rerender(
      <DataState loading={false} error="Boom" isEmpty={true} onRetry={onRetry}>
        <div>Loaded Child</div>
      </DataState>
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <PaginationControls
        hasMore={true}
        nextCursor="cur-9"
        pageBudgetExhausted={true}
        itemCount={0}
        onLoadMore={onLoadMore}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /continue searching/i }));
    expect(onLoadMore).toHaveBeenCalledWith("cur-9");

    // Admin AppShell shows admin routes only and toggles responsive mobile menu
    seedRoleSession("ADMIN");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/me")) return jsonResponse(meResponseFor("ADMIN"));
      if (url.endsWith("/realtime/ws-ticket")) {
        return jsonResponse({ ticket: "t", expiresInSeconds: 30, wsEndpoint: "" });
      }
      return jsonResponse({ items: [], unreadCount: 0, hasMore: false, pageBudgetExhausted: false, serverTime: "2026-12-06T00:00:00Z" });
    });

    render(
      <AuthProvider>
        <NotificationProvider>
          <AppShell title="Admin Console">
            <div>Admin Body</div>
          </AppShell>
        </NotificationProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Audit Logs" })).toHaveAttribute(
        "href",
        "/admin/audit-logs"
      );
    });
    const menuBtn = screen.getByRole("button", { name: /toggle navigation menu/i });
    expect(menuBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(menuBtn);
    expect(menuBtn).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("link", { name: "Find Doctors" })).not.toBeInTheDocument();
  });

  it("executes Patient doctor slot selection, idempotent booking, invalid/valid S3 upload, and Razorpay verify flow", async () => {
    seedRoleSession("PATIENT");
    const s3Requests: Array<{ url: string; authHeader: string | null }> = [];
    const apiPosts: Array<{ url: string; headers: Record<string, string> }> = [];
    let currentApptStatus: "CONFIRMED" | "COMPLETED" = "CONFIRMED";
    let currentPaymentStatus: "UNPAID" | "PAID" = "UNPAID";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.startsWith("https://s3.ap-south-1.amazonaws.com/")) {
        const hdrs = init?.headers instanceof Headers ? init.headers : new Headers(init?.headers);
        s3Requests.push({ url, authHeader: hdrs.get("Authorization") });
        return new Response(null, { status: 200 });
      }

      if (url.endsWith("/me")) return jsonResponse(meResponseFor("PATIENT"));
      if (url.endsWith("/realtime/ws-ticket")) {
        return jsonResponse({ ticket: "t", expiresInSeconds: 30, wsEndpoint: "" });
      }
      if (url.includes("/notifications")) {
        return jsonResponse({ items: [], unreadCount: 0, hasMore: false, pageBudgetExhausted: false, serverTime: "2026-12-06T00:00:00Z" });
      }
      if (url.includes("/doctors?") && method === "GET") {
        return jsonResponse({
          items: [
            {
              doctorId: "doc-1",
              userId: "u-doc-1",
              name: "Dr. Asha Nair",
              email: "nair@clinic.example",
              specialty: "Cardiology",
              qualifications: "MBBS, MD",
              experienceYears: 12,
              consultationFeeInr: 700,
              approvalStatus: "APPROVED",
              version: 1,
              createdAt: "2026-12-01T00:00:00Z",
              updatedAt: "2026-12-01T00:00:00Z",
            },
          ],
        });
      }
      if (url.includes("/doctors/doc-1/slots")) {
        return jsonResponse({
          doctorId: "doc-1",
          date: "2026-12-10",
          timezone: "Asia/Kolkata",
          slots: [
            {
              slotId: "slot-1",
              doctorId: "doc-1",
              date: "2026-12-10",
              startTime: "10:00",
              endTime: "10:30",
              startMinutes: 600,
              endMinutes: 630,
              durationMinutes: 30,
              timezone: "Asia/Kolkata",
              status: "AVAILABLE",
              version: 1,
              createdAt: "2026-12-01T00:00:00Z",
              updatedAt: "2026-12-01T00:00:00Z",
            },
            {
              slotId: "slot-2",
              doctorId: "doc-1",
              date: "2026-12-10",
              startTime: "11:00",
              endTime: "11:30",
              startMinutes: 660,
              endMinutes: 690,
              durationMinutes: 30,
              timezone: "Asia/Kolkata",
              status: "BOOKED",
              version: 1,
              createdAt: "2026-12-01T00:00:00Z",
              updatedAt: "2026-12-01T00:00:00Z",
            },
          ],
        });
      }
      if (url.endsWith("/appointments") && method === "POST") {
        apiPosts.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
        return jsonResponse(
          {
            appointment: {
              appointmentId: "appt-101",
              status: "PENDING",
              paymentStatus: "UNPAID",
            },
            replayed: false,
          },
          201
        );
      }
      if (url.endsWith("/appointments/appt-101") && method === "GET") {
        return jsonResponse({
          appointmentId: "appt-101",
          patientId: "u-patient",
          patientName: "Test PATIENT",
          doctorId: "doc-1",
          doctorName: "Dr. Asha Nair",
          specialty: "Cardiology",
          date: "2026-12-10",
          startTime: "10:00",
          endTime: "10:30",
          reason: "Chest discomfort",
          status: currentApptStatus,
          paymentStatus: currentPaymentStatus,
          consultationFeeInr: 700,
          createdAt: "2026-12-06T00:00:00Z",
          updatedAt: "2026-12-06T00:00:00Z",
        });
      }
      if (url.includes("/appointments/appt-101/reports/upload-url")) {
        return jsonResponse(
          {
            report: {
              reportId: "rep-1",
              appointmentId: "appt-101",
              patientId: "u-patient",
              doctorId: "doc-1",
              fileName: "ecg.pdf",
              contentType: "application/pdf",
              declaredSizeBytes: 256,
              status: "PENDING_UPLOAD",
              expiresAt: 1700003600,
              createdAt: "2026-12-06T00:00:00Z",
              updatedAt: "2026-12-06T00:00:00Z",
            },
            uploadUrl: "https://s3.ap-south-1.amazonaws.com/bucket/staging/rep-1",
            expiresInSeconds: 300,
            requiredHeaders: { "Content-Type": "application/pdf" },
          },
          201
        );
      }
      if (url.endsWith("/appointments/appt-101/reports/rep-1/confirm")) {
        return jsonResponse({
          report: {
            reportId: "rep-1",
            appointmentId: "appt-101",
            patientId: "u-patient",
            doctorId: "doc-1",
            fileName: "ecg.pdf",
            contentType: "application/pdf",
            declaredSizeBytes: 256,
            actualSizeBytes: 256,
            status: "CONFIRMED",
            expiresAt: 1700003600,
            createdAt: "2026-12-06T00:00:00Z",
            updatedAt: "2026-12-06T00:00:00Z",
          },
          idempotent: false,
        });
      }
      if (url.includes("/appointments/appt-101/reports")) {
        return jsonResponse({ items: [] });
      }
      if (url.includes("/appointments/appt-101/prescriptions")) {
        return jsonResponse({ items: [] });
      }
      if (url.endsWith("/appointments/appt-101/payments/order")) {
        return jsonResponse(
          {
            paymentOrder: {
              appointmentId: "appt-101",
              orderGeneration: 1,
              razorpayOrderId: "order_rzp_1",
              receipt: "rcpt_101",
              amountPaise: 70000,
              currency: "INR",
              orderStatus: "CREATED",
              appointmentPaymentStatus: "ORDER_CREATED",
              capturedAmountPaise: 0,
              refundedAmountPaise: 0,
              pendingRefundAmountPaise: 0,
              attemptCount: 0,
              createdAt: "2026-12-06T00:00:00Z",
              updatedAt: "2026-12-06T00:00:00Z",
            },
            checkout: {
              keyId: "rzp_test_public",
              orderId: "order_rzp_1",
              amountPaise: 70000,
              currency: "INR",
              receipt: "rcpt_101",
              appointmentId: "appt-101",
            },
            reusedOrder: false,
          },
          201
        );
      }
      if (url.endsWith("/appointments/appt-101/payments/verify")) {
        currentPaymentStatus = "PAID";
        return jsonResponse({
          paymentOrder: {
            appointmentId: "appt-101",
            orderGeneration: 1,
            razorpayOrderId: "order_rzp_1",
            receipt: "rcpt_101",
            amountPaise: 70000,
            currency: "INR",
            orderStatus: "CAPTURED",
            appointmentPaymentStatus: "PAID",
            capturedAmountPaise: 70000,
            refundedAmountPaise: 0,
            pendingRefundAmountPaise: 0,
            attemptCount: 1,
            createdAt: "2026-12-06T00:00:00Z",
            updatedAt: "2026-12-06T00:00:00Z",
          },
          appointmentPaymentStatus: "PAID",
          alreadyPaid: false,
        });
      }
      if (url.includes("/appointments/appt-101/payments")) {
        return jsonResponse({ order: null, attempts: [], refunds: [], hasMore: false });
      }
      return jsonResponse({});
    });

    const { unmount } = render(
      <AuthProvider>
        <NotificationProvider>
          <PatientDoctorsPage />
        </NotificationProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByText("Dr. Asha Nair")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /view slots/i }));

    await waitFor(() => {
      expect(screen.getByText(/10:00–10:30/)).toBeInTheDocument();
    });
    const bookedButton = screen.getByText(/11:00–11:30/).closest("button");
    expect(bookedButton).toBeDisabled();

    fireEvent.click(screen.getByText(/10:00–10:30/).closest("button")!);
    fireEvent.change(screen.getByLabelText(/reason for visit/i), {
      target: { value: "Persistent chest tightness" },
    });
    fireEvent.click(screen.getByRole("button", { name: /request appointment/i }));

    await waitFor(() => {
      expect(screen.getByText(/awaiting doctor confirmation/i)).toBeInTheDocument();
    });
    expect(apiPosts[0]?.headers["Idempotency-Key"]).toMatch(/^book-/);
    unmount();

    // Now render PatientAppointmentDetailPage to test invalid upload block, valid S3 PUT without Auth, and Razorpay verify
    navMocks.pathname = "/patient/appointments/appt-101";
    type MockCheckoutOpts = {
      key: string;
      order_id: string;
      handler: (res: {
        razorpay_order_id: string;
        razorpay_payment_id: string;
        razorpay_signature: string;
      }) => void;
    };
    const capturedCheckout: { opts: MockCheckoutOpts | null } = { opts: null };

    (window as unknown as { Razorpay: unknown }).Razorpay = class MockRazorpay {
      constructor(opts: MockCheckoutOpts) {
        capturedCheckout.opts = opts;
      }
      open() {
        capturedCheckout.opts?.handler({
          razorpay_order_id: "order_rzp_1",
          razorpay_payment_id: "pay_test_999",
          razorpay_signature: "sig_server_verified_123456",
        });
      }
      on() {
        // noop
      }
    };

    const { unmount: unmountDetail } = render(
      <AuthProvider>
        <NotificationProvider>
          <PatientAppointmentDetailPage />
        </NotificationProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByText(/dr\. asha nair/i)).toBeInTheDocument();
    });

    // Reject .exe upload client-side
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const badFile = new File(["MZ"], "malware.exe", {
      type: "application/octet-stream",
    });
    fireEvent.change(fileInput, { target: { files: [badFile] } });
    await waitFor(() => {
      expect(
        screen.getByText(/only pdf, jpg, jpeg, and png files are allowed/i)
      ).toBeInTheDocument();
    });
    expect(s3Requests.length).toBe(0);

    // Valid PDF upload sends S3 PUT without Authorization header
    const goodFile = new File(["%PDF-1.4"], "ecg.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [goodFile] } });
    await waitFor(() => {
      expect(screen.getByText(/confirmed upload: ecg\.pdf/i)).toBeInTheDocument();
    });
    expect(s3Requests.length).toBe(1);
    expect(s3Requests[0]!.authHeader).toBeNull();

    // Pay with Razorpay Test Mode -> opens server order & verifies via backend
    fireEvent.click(
      screen.getByRole("button", { name: /pay with razorpay test mode/i })
    );
    await waitFor(() => {
      expect(
        screen.getByText(/server verification complete: paid/i)
      ).toBeInTheDocument();
    });
    expect(capturedCheckout.opts?.key).toBe("rzp_test_public");
    expect(capturedCheckout.opts?.order_id).toBe("order_rzp_1");
    unmountDetail();

    // COMPLETED unpaid appointment must NOT show Pay button (matches backend 409 guard)
    currentApptStatus = "COMPLETED";
    currentPaymentStatus = "UNPAID";
    render(
      <AuthProvider>
        <NotificationProvider>
          <PatientAppointmentDetailPage />
        </NotificationProvider>
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByText("COMPLETED")).toBeInTheDocument();
    });
    expect(
      screen.queryByRole("button", { name: /pay with razorpay/i })
    ).not.toBeInTheDocument();
  });

  it("enforces CONFIRMED status before Doctor prescription create & amend and preserves Admin chart/audit privacy", async () => {
    seedRoleSession("DOCTOR");
    navMocks.pathname = "/doctor/appointments/appt-101";

    let apptStatus: "PENDING" | "CONFIRMED" = "PENDING";
    let rxVersion = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/me")) return jsonResponse(meResponseFor("DOCTOR"));
      if (url.endsWith("/realtime/ws-ticket")) {
        return jsonResponse({ ticket: "t", expiresInSeconds: 30, wsEndpoint: "" });
      }
      if (url.includes("/notifications")) {
        return jsonResponse({ items: [], unreadCount: 0, hasMore: false, pageBudgetExhausted: false, serverTime: "2026-12-06T00:00:00Z" });
      }
      if (url.endsWith("/appointments/appt-101") && method === "GET") {
        return jsonResponse({
          appointmentId: "appt-101",
          patientId: "u-pat-1",
          patientName: "Patient Asha",
          doctorId: "doc-1",
          doctorName: "Dr. Nair",
          specialty: "Cardiology",
          date: "2026-12-10",
          startTime: "10:00",
          endTime: "10:30",
          status: apptStatus,
          paymentStatus: "UNPAID",
          createdAt: "2026-12-06T00:00:00Z",
          updatedAt: "2026-12-06T00:00:00Z",
        });
      }
      if (url.endsWith("/appointments/appt-101/status") && method === "PATCH") {
        apptStatus = "CONFIRMED";
        return jsonResponse({
          appointmentId: "appt-101",
          patientId: "u-pat-1",
          patientName: "Patient Asha",
          doctorId: "doc-1",
          doctorName: "Dr. Nair",
          specialty: "Cardiology",
          date: "2026-12-10",
          startTime: "10:00",
          endTime: "10:30",
          status: "CONFIRMED",
          paymentStatus: "UNPAID",
          createdAt: "2026-12-06T00:00:00Z",
          updatedAt: "2026-12-06T00:00:00Z",
        });
      }
      if (url.includes("/appointments/appt-101/reports")) {
        return jsonResponse({ items: [] });
      }
      if (url.includes("/appointments/appt-101/prescriptions") && method === "GET") {
        return jsonResponse({
          items:
            rxVersion === 0
              ? []
              : [
                  {
                    prescriptionId: "rx-1",
                    appointmentId: "appt-101",
                    patientId: "u-pat-1",
                    doctorId: "doc-1",
                    currentVersion: rxVersion,
                    status: "ACTIVE",
                    prescribedDate: "2026-12-06",
                    medicines: [
                      {
                        name: "Paracetamol",
                        dosage: "500mg",
                        frequency: "Twice daily",
                        duration: "3 days",
                      },
                    ],
                    createdByDoctorId: "doc-1",
                    createdAt: "2026-12-06T00:00:00Z",
                    updatedAt: "2026-12-06T00:00:00Z",
                  },
                ],
        });
      }
      if (url.endsWith("/appointments/appt-101/prescriptions") && method === "POST") {
        rxVersion = 1;
        return jsonResponse(
          {
            prescription: {
              prescriptionId: "rx-1",
              currentVersion: 1,
              medicines: [
                {
                  name: "Paracetamol",
                  dosage: "500mg",
                  frequency: "Twice daily",
                  duration: "3 days",
                },
              ],
            },
            replayed: false,
          },
          201
        );
      }
      if (url.endsWith("/appointments/appt-101/prescriptions/rx-1/amend") && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { expectedVersion: number };
        expect(body.expectedVersion).toBe(1);
        rxVersion = 2;
        return jsonResponse({
          prescription: { prescriptionId: "rx-1", currentVersion: 2 },
          replayed: false,
        });
      }
      return jsonResponse({});
    });

    const { unmount } = render(
      <AuthProvider>
        <NotificationProvider>
          <DoctorAppointmentWorkspacePage />
        </NotificationProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByText(/patient: patient asha/i)).toBeInTheDocument();
    });
    // Cannot issue prescription while PENDING
    expect(
      screen.queryByRole("button", { name: /create prescription \(v1\)/i })
    ).not.toBeInTheDocument();

    // Confirm appointment -> Create Prescription (v1) becomes available
    fireEvent.click(screen.getByRole("button", { name: /confirm appointment/i }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /create prescription \(v1\)/i })
      ).toBeInTheDocument();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /create prescription \(v1\)/i })
    );
    fireEvent.change(screen.getByPlaceholderText(/medicine name \*/i), {
      target: { value: "Paracetamol" },
    });
    fireEvent.change(screen.getByPlaceholderText(/dosage/i), {
      target: { value: "500mg" },
    });
    fireEvent.change(screen.getByPlaceholderText(/frequency/i), {
      target: { value: "Twice daily" },
    });
    fireEvent.change(screen.getByPlaceholderText(/duration/i), {
      target: { value: "3 days" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /issue prescription \(v1\)/i })
    );

    await waitFor(() => {
      expect(screen.getByText("Prescription v1")).toBeInTheDocument();
    });

    // Amend Rx (creates v2 with expectedVersion: 1)
    fireEvent.click(screen.getByRole("button", { name: /amend \(create v2\)/i }));
    fireEvent.change(screen.getByLabelText(/amendment reason/i), {
      target: { value: "Extend duration safely" },
    });
    fireEvent.click(screen.getByRole("button", { name: /submit amendment/i }));

    await waitFor(() => {
      expect(screen.getByText("Prescription v2")).toBeInTheDocument();
    });
    unmount();

    // AdminCharts accessible SVG + zero-count rendering + series toggle
    const { unmount: unmountCharts } = render(
      <AdminCharts
        data={{
          timezone: "Asia/Kolkata",
          days: 7,
          startDate: "2026-11-30",
          endDate: "2026-12-06",
          dailyCounts: [
            { date: "2026-12-05", bookedCount: 0 },
            { date: "2026-12-06", bookedCount: 4 },
          ],
          upcomingDailyCounts: [{ date: "2026-12-07", bookedCount: 2 }],
          statusCounts: {
            PENDING: 1,
            CONFIRMED: 2,
            COMPLETED: 1,
            REJECTED: 0,
            CANCELLED: 0,
          },
          totalBookedInRange: 4,
          totalUpcomingBookedInRange: 2,
          totalStatusAppointments: 4,
          serverTime: "2026-12-06T00:00:00Z",
        }}
      />
    );
    expect(
      screen.getByRole("img", { name: /bar chart showing daily/i })
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /upcoming load/i }));
    expect(
      screen.getByRole("img", { name: /bar chart showing upcoming/i })
    ).toBeInTheDocument();
    unmountCharts();

    // Admin Audit Logs single-filter selector + Admin Appointments privacy boundary
    seedRoleSession("ADMIN");
    navMocks.pathname = "/admin/audit-logs";
    const auditUrls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/me")) return jsonResponse(meResponseFor("ADMIN"));
      if (url.endsWith("/realtime/ws-ticket")) {
        return jsonResponse({ ticket: "t", expiresInSeconds: 30, wsEndpoint: "" });
      }
      if (url.includes("/notifications")) {
        return jsonResponse({ items: [], unreadCount: 0, hasMore: false, pageBudgetExhausted: false, serverTime: "2026-12-06T00:00:00Z" });
      }
      if (url.includes("/admin/audit-logs")) {
        auditUrls.push(url);
        return jsonResponse({
          items: [
            {
              auditId: "aud-1",
              actorId: "u-admin",
              actorRole: "ADMIN",
              action: "DOCTOR_APPROVED",
              entityType: "DOCTOR",
              entityId: "doc-1",
              before: { approvalStatus: "PENDING_APPROVAL" },
              after: { approvalStatus: "APPROVED" },
              requestId: "req-1",
              createdAt: "2026-12-06T12:00:00.000Z",
            },
          ],
          hasMore: false,
        });
      }
      if (url.includes("/appointments")) {
        return jsonResponse({
          items: [
            {
              appointmentId: "appt-101",
              patientId: "u-pat-1",
              patientName: "Patient Asha",
              doctorId: "doc-1",
              doctorName: "Nair",
              specialty: "Cardiology",
              date: "2026-12-10",
              startTime: "10:00",
              endTime: "10:30",
              status: "CONFIRMED",
              paymentStatus: "PAID",
              createdAt: "2026-12-06T00:00:00Z",
              updatedAt: "2026-12-06T00:00:00Z",
            },
          ],
          hasMore: false,
          pageBudgetExhausted: false,
        });
      }
      return jsonResponse({});
    });

    const { unmount: unmountAudit } = render(
      <AuthProvider>
        <NotificationProvider>
          <AdminAuditLogsPage />
        </NotificationProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByText("DOCTOR_APPROVED")).toBeInTheDocument();
    });
    // Switch active filter mode to Actor ID and verify date is omitted
    fireEvent.change(screen.getByLabelText(/active filter mode/i), {
      target: { value: "actorId" },
    });
    fireEvent.change(screen.getByLabelText("Actor ID"), {
      target: { value: "u-admin" },
    });
    fireEvent.click(screen.getByRole("button", { name: /query audit logs/i }));

    await waitFor(() => {
      expect(
        auditUrls.some((u) => u.includes("actorId=u-admin") && !u.includes("date="))
      ).toBe(true);
    });
    unmountAudit();

    // Admin Appointments Monitor never renders report download or Rx clinical buttons
    navMocks.pathname = "/admin/appointments";
    await act(async () => {
      render(
        <AuthProvider>
          <NotificationProvider>
            <AdminAppointmentsPage />
          </NotificationProvider>
        </AuthProvider>
      );
    });
    await waitFor(() => {
      expect(screen.getByText(/patient asha → dr\. nair/i)).toBeInTheDocument();
    });
    expect(
      screen.queryByRole("button", { name: /download/i })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /prescription/i })
    ).not.toBeInTheDocument();
  });

  it("safely escapes XSS payloads in rendered records, blocks >5MB report uploads, and validates 1-char doctor status notes", async () => {
    seedRoleSession("PATIENT");
    navMocks.pathname = "/patient/appointments/appt-101";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/me")) return jsonResponse(meResponseFor("PATIENT"));
      if (url.endsWith("/realtime/ws-ticket")) {
        return jsonResponse({ ticket: "t", expiresInSeconds: 30, wsEndpoint: "" });
      }
      if (url.includes("/notifications")) {
        return jsonResponse({ items: [], unreadCount: 0, hasMore: false, pageBudgetExhausted: false, serverTime: "2026-12-06T00:00:00Z" });
      }
      if (url.endsWith("/appointments/appt-101")) {
        return jsonResponse({
          appointmentId: "appt-101",
          patientId: "u-patient",
          patientName: "Asha",
          doctorId: "doc-1",
          doctorName: "<script>alert('xss')</script>",
          specialty: "Cardiology",
          date: "2026-12-10",
          startTime: "10:00",
          endTime: "10:30",
          reason: "<img src=x onerror=alert(1)>",
          status: "PENDING",
          paymentStatus: "UNPAID",
          createdAt: "2026-12-06T00:00:00Z",
          updatedAt: "2026-12-06T00:00:00Z",
        });
      }
      if (url.includes("/reports")) return jsonResponse({ items: [] });
      if (url.includes("/prescriptions")) return jsonResponse({ items: [] });
      if (url.includes("/payments")) {
        return jsonResponse({ order: null, attempts: [], refunds: [], hasMore: false });
      }
      return jsonResponse({});
    });

    const { unmount } = render(
      <AuthProvider>
        <NotificationProvider>
          <PatientAppointmentDetailPage />
        </NotificationProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByText(/<script>alert\('xss'\)<\/script>/)).toBeInTheDocument();
    });
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("img")).toBeNull();

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const oversized = new File(["a"], "huge.pdf", { type: "application/pdf" });
    Object.defineProperty(oversized, "size", { value: 5 * 1024 * 1024 + 1 });
    fireEvent.change(fileInput, { target: { files: [oversized] } });
    await waitFor(() => {
      expect(screen.getByText(/report size must not exceed 5 mb/i)).toBeInTheDocument();
    });
    unmount();

    // Doctor workspace rejects 1-char status transition note client-side
    seedRoleSession("DOCTOR");
    navMocks.pathname = "/doctor/appointments/appt-101";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/me")) return jsonResponse(meResponseFor("DOCTOR"));
      if (url.endsWith("/realtime/ws-ticket")) {
        return jsonResponse({ ticket: "t", expiresInSeconds: 30, wsEndpoint: "" });
      }
      if (url.includes("/notifications")) {
        return jsonResponse({ items: [], unreadCount: 0, hasMore: false, pageBudgetExhausted: false, serverTime: "2026-12-06T00:00:00Z" });
      }
      if (url.endsWith("/appointments/appt-101")) {
        return jsonResponse({
          appointmentId: "appt-101",
          patientId: "u-pat-1",
          patientName: "Asha",
          doctorId: "doc-1",
          doctorName: "Dr. Nair",
          specialty: "Cardiology",
          date: "2026-12-10",
          startTime: "10:00",
          endTime: "10:30",
          status: "PENDING",
          paymentStatus: "UNPAID",
          createdAt: "2026-12-06T00:00:00Z",
          updatedAt: "2026-12-06T00:00:00Z",
        });
      }
      if (url.includes("/reports")) return jsonResponse({ items: [] });
      if (url.includes("/prescriptions")) return jsonResponse({ items: [] });
      return jsonResponse({});
    });

    render(
      <AuthProvider>
        <NotificationProvider>
          <DoctorAppointmentWorkspacePage />
        </NotificationProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByLabelText(/optional status \/ rejection note/i)).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText(/optional status \/ rejection note/i), {
      target: { value: "x" },
    });
    fireEvent.click(screen.getByRole("button", { name: /reject appointment/i }));
    await waitFor(() => {
      expect(screen.getByText(/status note must be between 2 and 200 characters/i)).toBeInTheDocument();
    });
  });

  it("renders Doctor Profile, Doctor Authorized Patients, Admin Users & Roles, and Admin System Settings UI flows", async () => {
    seedRoleSession("DOCTOR");
    navMocks.pathname = "/doctor/profile";

    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      calls.push({ url, method, body });

      if (url.endsWith("/me")) {
        return jsonResponse(
          navMocks.pathname.startsWith("/admin")
            ? meResponseFor("ADMIN")
            : meResponseFor("DOCTOR")
        );
      }
      if (url.endsWith("/realtime/ws-ticket")) {
        return jsonResponse({ ticket: "t", expiresInSeconds: 30, wsEndpoint: "" });
      }
      if (url.includes("/notifications")) {
        return jsonResponse({
          items: [],
          unreadCount: 0,
          hasMore: false,
          pageBudgetExhausted: false,
          serverTime: "2026-12-06T00:00:00Z",
        });
      }
      if (url.endsWith("/doctor/profile") && method === "GET") {
        return jsonResponse({
          doctor: {
            doctorId: "doc-1",
            userId: "u-doctor",
            name: "Dr. Nair",
            email: "doctor@example.com",
            specialty: "Cardiology",
            qualifications: "MBBS, DM",
            experienceYears: 10,
            consultationFeeInr: 700,
            approvalStatus: "APPROVED",
            version: 1,
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-01T00:00:00Z",
          },
        });
      }
      if (url.endsWith("/doctor/profile") && method === "PATCH") {
        return jsonResponse({
          doctor: {
            doctorId: "doc-1",
            userId: "u-doctor",
            name: body?.name ?? "Dr. Nair",
            email: "doctor@example.com",
            specialty: body?.specialty ?? "Cardiology",
            qualifications: body?.qualifications ?? "MBBS, DM",
            experienceYears: body?.experienceYears ?? 10,
            consultationFeeInr: body?.consultationFeeInr ?? 900,
            approvalStatus: "APPROVED",
            version: 2,
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-07T00:00:00Z",
          },
        });
      }
      if (url.includes("/doctor/patients")) {
        return jsonResponse({
          items: [
            {
              patientId: "pat-1",
              patientName: "Asha Verma",
              appointmentCount: 3,
              latestAppointmentId: "appt-101",
              latestAppointmentDate: "2026-12-10",
              latestStartTime: "10:00",
              latestStatus: "CONFIRMED",
            },
          ],
          hasMore: false,
        });
      }
      if (url.includes("/admin/users") && method === "GET") {
        return jsonResponse({
          items: [
            {
              userId: "u-pat-1",
              name: "Asha Verma",
              email: "asha@example.com",
              role: "PATIENT",
              status: "CONFIRMED",
              emailVerified: true,
              approvalStatus: "ACTIVE",
              createdAt: "2026-12-01T00:00:00Z",
              updatedAt: "2026-12-01T00:00:00Z",
            },
          ],
          hasMore: false,
        });
      }
      if (url.endsWith("/admin/users/u-pat-1/status") && method === "PATCH") {
        return jsonResponse({
          userId: "u-pat-1",
          name: "Asha Verma",
          email: "asha@example.com",
          role: "PATIENT",
          status: "CONFIRMED",
          emailVerified: true,
          approvalStatus: "SUSPENDED",
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-07T00:00:00Z",
        });
      }
      if (url.endsWith("/admin/config") && method === "GET") {
        return jsonResponse({
          configId: "SYSTEM",
          clinicName: "CarePortal Clinic",
          patientSelfRegistrationEnabled: true,
          doctorSelfRegistrationEnabled: true,
          defaultConsultationFeeInr: 500,
          maxSlotDurationMinutes: 120,
          maintenanceBanner: "",
          version: 1,
          updatedAt: "2026-12-01T00:00:00Z",
        });
      }
      if (url.endsWith("/admin/config") && method === "PATCH") {
        return jsonResponse({
          configId: "SYSTEM",
          clinicName: body?.clinicName ?? "CarePortal Prime",
          patientSelfRegistrationEnabled: body?.patientSelfRegistrationEnabled ?? false,
          doctorSelfRegistrationEnabled: body?.doctorSelfRegistrationEnabled ?? true,
          defaultConsultationFeeInr: body?.defaultConsultationFeeInr ?? 500,
          maxSlotDurationMinutes: body?.maxSlotDurationMinutes ?? 60,
          maintenanceBanner: body?.maintenanceBanner ?? "",
          version: 2,
          updatedAt: "2026-12-07T00:00:00Z",
        });
      }
      return jsonResponse({});
    });

    // 1. Doctor Profile Page
    const docProfileRender = render(
      <AuthProvider>
        <NotificationProvider>
          <DoctorProfilePage />
        </NotificationProvider>
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByDisplayValue("Dr. Nair")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText(/consultation fee/i), {
      target: { value: "900" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save doctor profile/i }));
    await waitFor(() => {
      expect(screen.getByText(/doctor profile updated successfully/i)).toBeInTheDocument();
    });
    docProfileRender.unmount();

    // 2. Doctor Authorized Patients Page
    navMocks.pathname = "/doctor/patients";
    const docPatientsRender = render(
      <AuthProvider>
        <NotificationProvider>
          <DoctorPatientsPage />
        </NotificationProvider>
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByText("Asha Verma")).toBeInTheDocument();
    });
    expect(
      screen.getByRole("link", { name: /open latest consultation & reports/i })
    ).toHaveAttribute("href", "/doctor/appointments/appt-101");
    docPatientsRender.unmount();

    // 3. Admin Users & Roles Page
    seedRoleSession("ADMIN");
    navMocks.pathname = "/admin/users";
    const adminUsersRender = render(
      <AuthProvider>
        <NotificationProvider>
          <AdminUsersPage />
        </NotificationProvider>
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByText("Asha Verma")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /suspend/i }));
    await waitFor(() => {
      expect(screen.getByText(/updated asha verma .* status to suspended/i)).toBeInTheDocument();
    });
    adminUsersRender.unmount();

    // 4. Admin System Config Page
    navMocks.pathname = "/admin/settings";
    const adminSettingsRender = render(
      <AuthProvider>
        <NotificationProvider>
          <AdminSettingsPage />
        </NotificationProvider>
      </AuthProvider>
    );
    await waitFor(() => {
      expect(screen.getByDisplayValue("CarePortal Clinic")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText(/clinic display name/i), {
      target: { value: "CarePortal Prime" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save configuration/i }));
    await waitFor(() => {
      expect(screen.getByText(/saved system configuration \(version 2\)/i)).toBeInTheDocument();
    });
    adminSettingsRender.unmount();
    expect(calls.some((c) => c.method === "PATCH" && c.url.endsWith("/admin/config"))).toBe(true);
  });
});
