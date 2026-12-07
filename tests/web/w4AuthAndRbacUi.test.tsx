import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDefaultSessionManager } from "../../lib/auth/session";
import { DoctorRegisterOtpForm } from "../../features/auth/components/DoctorRegisterOtpForm";
import { LoginOtpForm } from "../../features/auth/components/LoginOtpForm";
import { RegisterOtpForm } from "../../features/auth/components/RegisterOtpForm";
import { AuthProvider } from "../../features/auth/hooks/useAuth";
import { RoleGuard } from "../../components/layout/RoleGuard";

const navMocks = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  pathname: "/login",
  searchParams: new URLSearchParams(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: navMocks.replace, push: navMocks.push }),
  usePathname: () => navMocks.pathname,
  useSearchParams: () => navMocks.searchParams,
  useParams: () => ({}),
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

describe("Stage W4 RTL — Auth Flows & Authoritative RoleGuard UI", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    getDefaultSessionManager().clearSession("manual");
    navMocks.replace.mockReset();
    navMocks.push.mockReset();
    navMocks.pathname = "/login";
    navMocks.searchParams = new URLSearchParams();
  });

  it("redirects unauthenticated users from RoleGuard to /login and blocks tampered client hints with authoritative /me role", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({}, 401));

    const { unmount } = render(
      <AuthProvider>
        <RoleGuard allowedRoles={["PATIENT"]}>
          <div>Secret Patient Data</div>
        </RoleGuard>
      </AuthProvider>
    );

    expect(screen.queryByText("Secret Patient Data")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(navMocks.replace).toHaveBeenCalledWith("/login");
    });
    unmount();

    // Even if client sessionStorage claims ADMIN, /me returns PATIENT -> renders 403 Role Access Denied
    getDefaultSessionManager().setLoginSession({
      accessToken: "tok-access",
      idToken: "tok-id",
      refreshToken: "tok-refresh",
      expiresIn: 3600,
      user: {
        userId: "u-pat",
        email: "pat@example.com",
        name: "Tampered Hint",
        role: "ADMIN",
      },
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/me")) {
        return jsonResponse({
          userId: "u-pat",
          email: "pat@example.com",
          name: "Real Patient",
          role: "PATIENT",
          emailVerified: true,
          approvalStatus: "ACTIVE",
        });
      }
      return jsonResponse({});
    });

    render(
      <AuthProvider>
        <RoleGuard allowedRoles={["ADMIN"]}>
          <div>Secret Admin Console</div>
        </RoleGuard>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByText("Role Access Denied")).toBeInTheDocument();
    });
    expect(screen.queryByText("Secret Admin Console")).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /go to your dashboard/i })
    ).toHaveAttribute("href", "/patient/dashboard");
  });

  it("clears session and renders distinct restriction screens for pending vs suspended doctors on 403", async () => {
    getDefaultSessionManager().setLoginSession({
      accessToken: "doc-tok",
      idToken: "doc-id",
      refreshToken: "doc-ref",
      expiresIn: 3600,
      user: {
        userId: "u-doc",
        email: "doc@example.com",
        name: "Dr. Pending",
        role: "DOCTOR",
        doctorId: "doc-1",
      },
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: "FORBIDDEN",
            message: "Doctor awaiting admin review",
            details: {
              reason: "DOCTOR_PENDING_APPROVAL",
              approvalStatus: "PENDING_APPROVAL",
            },
          },
        },
        403
      )
    );

    const { unmount } = render(
      <AuthProvider>
        <RoleGuard allowedRoles={["DOCTOR"]}>
          <div>Doctor Portal</div>
        </RoleGuard>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(
        screen.getByText("Account Pending Admin Approval")
      ).toBeInTheDocument();
    });
    expect(screen.queryByText("Doctor Portal")).not.toBeInTheDocument();
    expect(getDefaultSessionManager().hasStoredSession()).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /return to sign in/i }));
    expect(navMocks.replace).toHaveBeenCalledWith("/login");
    unmount();

    // Suspended doctor login error in LoginOtpForm
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/auth/otp/request")) {
        return jsonResponse({
          challengeId: "11111111-1111-4111-8111-111111111111",
          expiresInSeconds: 300,
          cooldownSeconds: 60,
          message: "If your account is eligible, an OTP was sent.",
        });
      }
      if (url.endsWith("/auth/otp/verify")) {
        return jsonResponse(
          {
            error: {
              code: "FORBIDDEN",
              message: "Suspended by administrator",
              details: {
                reason: "ACCOUNT_SUSPENDED",
                approvalStatus: "SUSPENDED",
              },
            },
          },
          403
        );
      }
      return jsonResponse({});
    });

    render(
      <AuthProvider>
        <LoginOtpForm />
      </AuthProvider>
    );

    fireEvent.change(screen.getByLabelText(/email address/i), {
      target: { value: "suspended@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /send login otp/i }));

    await waitFor(() => {
      expect(
        screen.getByLabelText(/6-digit verification otp/i)
      ).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText(/6-digit verification otp/i), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: /verify & sign in/i }));

    await waitFor(() => {
      expect(screen.getByText("Account Suspended")).toBeInTheDocument();
    });
    expect(screen.getByText("SUSPENDED")).toBeInTheDocument();
    expect(getDefaultSessionManager().hasStoredSession()).toBe(false);
  });

  it("executes complete Patient OTP login and registration confirmation UI flows", async () => {
    navMocks.searchParams = new URLSearchParams(
      "reason=expired&email=asha@example.com"
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/auth/otp/request")) {
        return jsonResponse({
          challengeId: "22222222-2222-4222-8222-222222222222",
          expiresInSeconds: 300,
          cooldownSeconds: 60,
          message: "Check your email for a login code.",
        });
      }
      if (url.endsWith("/auth/otp/verify")) {
        return jsonResponse({
          accessToken: "acc-1",
          idToken: "id-1",
          refreshToken: "ref-1",
          expiresIn: 3600,
          user: {
            userId: "u-1",
            email: "asha@example.com",
            name: "Asha",
            role: "PATIENT",
          },
        });
      }
      if (url.endsWith("/me")) {
        return jsonResponse({
          userId: "u-1",
          email: "asha@example.com",
          name: "Asha",
          role: "DOCTOR",
          emailVerified: true,
          approvalStatus: "APPROVED",
          doctorId: "doc-9",
        });
      }
      if (url.endsWith("/auth/register")) {
        return jsonResponse(
          {
            status: "CONFIRMATION_REQUIRED",
            email: "new***@example.com",
            message: "Verification code sent to email.",
          },
          201
        );
      }
      if (url.endsWith("/auth/register/resend")) {
        return jsonResponse(
          {
            error: {
              code: "TOO_MANY_REQUESTS",
              message: "Please wait before resending",
              details: { retryAfterSeconds: 45 },
            },
          },
          429
        );
      }
      if (url.endsWith("/auth/register/confirm")) {
        return jsonResponse({
          confirmed: true,
          role: "PATIENT",
          nextStep: "LOGIN_WITH_OTP",
        });
      }
      return jsonResponse({});
    });

    const { unmount } = render(
      <AuthProvider>
        <LoginOtpForm />
      </AuthProvider>
    );

    expect(
      screen.getByText(/your session expired\. please request a fresh otp/i)
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/email address/i)).toHaveValue(
      "asha@example.com"
    );

    fireEvent.click(screen.getByRole("button", { name: /send login otp/i }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /resend otp in 60s/i })
      ).toBeDisabled();
    });

    fireEvent.change(screen.getByLabelText(/6-digit verification otp/i), {
      target: { value: "654321" },
    });
    fireEvent.click(screen.getByRole("button", { name: /verify & sign in/i }));

    // Authoritative /me overrides login snapshot role PATIENT -> DOCTOR
    await waitFor(() => {
      expect(navMocks.replace).toHaveBeenCalledWith("/doctor/dashboard");
    });
    unmount();

    // Now test RegisterOtpForm
    render(
      <AuthProvider>
        <RegisterOtpForm />
      </AuthProvider>
    );

    fireEvent.change(screen.getByLabelText(/full name/i), {
      target: { value: "New Patient" },
    });
    fireEvent.change(screen.getByLabelText(/email address/i), {
      target: { value: "newpat@example.com" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /send verification code/i })
    );

    await waitFor(() => {
      expect(
        screen.getByLabelText(/6-digit email verification code/i)
      ).toBeInTheDocument();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /resend verification code/i })
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /resend in 45s/i })).toBeDisabled();
    });

    fireEvent.change(
      screen.getByLabelText(/6-digit email verification code/i),
      { target: { value: "123456" } }
    );
    fireEvent.click(screen.getByRole("button", { name: /confirm email/i }));

    await waitFor(() => {
      expect(screen.getByText(/email verified!/i)).toBeInTheDocument();
    });
    expect(
      screen.getByRole("link", { name: /continue to sign in/i })
    ).toHaveAttribute("href", "/login?email=newpat%40example.com");
  });

  it("renders Doctor Signup and Doctor Sign In flows cleanly", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/auth/doctor/register")) {
        return jsonResponse(
          {
            status: "CONFIRMATION_REQUIRED",
            email: "dr***@clinic.com",
            message: "If eligible, a verification code has been sent to your email.",
          },
          201
        );
      }
      if (url.endsWith("/auth/register/confirm")) {
        return jsonResponse({
          confirmed: true,
          role: "DOCTOR",
          approvalStatus: "PENDING_APPROVAL",
          nextStep: "ADMIN_APPROVAL_REQUIRED",
        });
      }
      if (url.endsWith("/auth/otp/request")) {
        return jsonResponse({
          challengeId: "doc-chal-1",
          expiresInSeconds: 300,
          cooldownSeconds: 60,
          message: "If a confirmed account exists for this email, a login OTP has been sent.",
        });
      }
      if (url.endsWith("/auth/otp/verify")) {
        return jsonResponse({
          accessToken: "doc-acc",
          idToken: "doc-id",
          refreshToken: "doc-ref",
          expiresIn: 3600,
          user: {
            userId: "u-doc",
            email: "dr.asha@clinic.com",
            name: "Dr. Asha",
            role: "DOCTOR",
            doctorId: "doc-1",
          },
        });
      }
      if (url.endsWith("/me")) {
        return jsonResponse({
          userId: "u-doc",
          email: "dr.asha@clinic.com",
          name: "Dr. Asha",
          role: "DOCTOR",
          emailVerified: true,
          approvalStatus: "APPROVED",
          doctorId: "doc-1",
        });
      }
      return jsonResponse({});
    });

    const { unmount } = render(
      <AuthProvider>
        <DoctorRegisterOtpForm />
      </AuthProvider>
    );

    expect(screen.getByText("Doctor Registration")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/full name/i), {
      target: { value: "Dr. Asha Mehta" },
    });
    fireEvent.change(screen.getByLabelText(/email address/i), {
      target: { value: "dr.asha@clinic.com" },
    });
    fireEvent.change(screen.getByLabelText(/specialty/i), {
      target: { value: "Cardiology" },
    });
    fireEvent.change(screen.getByLabelText(/qualifications/i), {
      target: { value: "MBBS, MD" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /register & send verification code/i })
    );

    await waitFor(() => {
      expect(
        screen.getByLabelText(/6-digit email verification code/i)
      ).toBeInTheDocument();
    });

    fireEvent.change(
      screen.getByLabelText(/6-digit email verification code/i),
      { target: { value: "123456" } }
    );
    fireEvent.click(screen.getByRole("button", { name: /confirm email/i }));

    await waitFor(() => {
      expect(screen.getByText(/PENDING_APPROVAL/i)).toBeInTheDocument();
    });
    expect(
      screen.getByRole("link", { name: /continue to doctor sign in/i })
    ).toHaveAttribute("href", "/doctor/login?email=dr.asha%40clinic.com");
    unmount();

    render(
      <AuthProvider>
        <LoginOtpForm portal="doctor" />
      </AuthProvider>
    );

    expect(screen.getByText("Doctor Sign In")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /register as a doctor/i })
    ).toHaveAttribute("href", "/doctor/register");

    fireEvent.change(screen.getByLabelText(/email address/i), {
      target: { value: "dr.asha@clinic.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /send login otp/i }));
    await waitFor(() => {
      expect(screen.getByLabelText(/6-digit verification otp/i)).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText(/6-digit verification otp/i), {
      target: { value: "654321" },
    });
    fireEvent.click(screen.getByRole("button", { name: /verify & sign in/i }));

    await waitFor(() => {
      expect(navMocks.replace).toHaveBeenCalledWith("/doctor/dashboard");
    });
  });
});
