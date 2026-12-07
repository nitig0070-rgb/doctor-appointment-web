import {
  getDefaultApiClient,
  type WebApiClient,
  ApiClientError,
} from "../../../lib/api/client";
import {
  getDefaultSessionManager,
  type AuthSessionManager,
} from "../../../lib/auth/session";
import type {
  AuthoritativeUserProfile,
  ConfirmRegistrationRequest,
  ConfirmRegistrationResponse,
  DoctorRegisterRequest,
  OtpRequestPayload,
  OtpRequestResponse,
  OtpVerifyPayload,
  OtpVerifyResponse,
  RegisterRequest,
  RegisterResponse,
  ResendRegistrationRequest,
  ResendRegistrationResponse,
} from "../../../lib/types/api";

const SIX_DIGIT_RE = /^\d{6}$/;

function normalizeEmail(email: string): string {
  const cleaned = email.trim().toLowerCase();
  if (!cleaned || !cleaned.includes("@") || cleaned.length > 254) {
    throw new ApiClientError({
      status: 400,
      code: "BAD_REQUEST",
      message: "Valid email address is required",
    });
  }
  return cleaned;
}

function assertValidTextLength(value: string, label: string, min: number, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw new ApiClientError({
      status: 400,
      code: "BAD_REQUEST",
      message: `${label} must be between ${min} and ${max} characters`,
    });
  }
  return trimmed;
}

export function createAuthApi(deps?: {
  apiClient?: WebApiClient;
  sessionManager?: AuthSessionManager;
}) {
  const api = deps?.apiClient ?? getDefaultApiClient();
  const session = deps?.sessionManager ?? getDefaultSessionManager();

  return {
    async register(input: RegisterRequest): Promise<RegisterResponse> {
      const name = assertValidTextLength(input.name, "Name", 2, 80);
      // Strictly send only { name, email }; backend forces PATIENT role server-side.
      return api.post<RegisterResponse>(
        "/auth/register",
        {
          name,
          email: normalizeEmail(input.email),
        },
        { authRequired: false }
      );
    },

    async registerDoctor(input: DoctorRegisterRequest): Promise<RegisterResponse> {
      const name = assertValidTextLength(input.name, "Name", 2, 80);
      const specialty = assertValidTextLength(input.specialty, "Specialty", 2, 60);
      const qualifications = assertValidTextLength(
        input.qualifications,
        "Qualifications",
        2,
        120
      );
      if (
        !Number.isInteger(input.experienceYears) ||
        input.experienceYears < 0 ||
        input.experienceYears > 70
      ) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "Experience must be a whole number between 0 and 70 years",
        });
      }
      if (
        !Number.isInteger(input.consultationFeeInr) ||
        input.consultationFeeInr < 50 ||
        input.consultationFeeInr > 50000
      ) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "Consultation fee must be a whole number between 50 and 50000 INR",
        });
      }
      // Doctor self-registration enters PENDING_APPROVAL server-side until Admin approves.
      return api.post<RegisterResponse>(
        "/auth/doctor/register",
        {
          name,
          email: normalizeEmail(input.email),
          specialty,
          qualifications,
          experienceYears: input.experienceYears,
          consultationFeeInr: input.consultationFeeInr,
        },
        { authRequired: false }
      );
    },

    async confirmRegistration(
      input: ConfirmRegistrationRequest
    ): Promise<ConfirmRegistrationResponse> {
      const code = input.code.trim();
      if (!SIX_DIGIT_RE.test(code)) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "Verification code must be 6 digits",
        });
      }
      return api.post<ConfirmRegistrationResponse>(
        "/auth/register/confirm",
        {
          email: normalizeEmail(input.email),
          code,
        },
        { authRequired: false }
      );
    },

    async resendRegistrationCode(
      input: ResendRegistrationRequest
    ): Promise<ResendRegistrationResponse> {
      return api.post<ResendRegistrationResponse>(
        "/auth/register/resend",
        { email: normalizeEmail(input.email) },
        { authRequired: false }
      );
    },

    async requestLoginOtp(input: OtpRequestPayload): Promise<OtpRequestResponse> {
      return api.post<OtpRequestResponse>(
        "/auth/otp/request",
        { email: normalizeEmail(input.email) },
        { authRequired: false }
      );
    },

    async verifyLoginOtp(input: OtpVerifyPayload): Promise<{
      tokens: OtpVerifyResponse;
      profile: AuthoritativeUserProfile;
    }> {
      const challengeId = input.challengeId.trim();
      const otp = input.otp.trim();
      if (!challengeId) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "Missing OTP challengeId",
        });
      }
      if (!SIX_DIGIT_RE.test(otp)) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "OTP must be 6 digits",
        });
      }

      const verifyRes = await api.post<OtpVerifyResponse>(
        "/auth/otp/verify",
        {
          challengeId,
          email: normalizeEmail(input.email),
          otp,
        },
        { authRequired: false }
      );

      session.setLoginSession(verifyRes);

      try {
        // Hydrate authoritative role & approvalStatus directly from backend /me before continuing.
        const profile = await api.get<AuthoritativeUserProfile>("/me");
        session.setAuthoritativeProfile(profile);
        return { tokens: verifyRes, profile };
      } catch (err) {
        session.clearSession("unauthorized");
        throw err;
      }
    },

    async getMe(): Promise<AuthoritativeUserProfile> {
      const profile = await api.get<AuthoritativeUserProfile>("/me");
      session.setAuthoritativeProfile(profile);
      return profile;
    },

    async hydrateSession(): Promise<AuthoritativeUserProfile | null> {
      if (!session.hasStoredSession()) {
        return null;
      }
      try {
        const profile = await api.get<AuthoritativeUserProfile>("/me");
        session.setAuthoritativeProfile(profile);
        return profile;
      } catch {
        session.clearSession("expired");
        return null;
      }
    },

    logout(): void {
      session.clearSession("manual");
    },
  };
}

export type AuthApi = ReturnType<typeof createAuthApi>;
