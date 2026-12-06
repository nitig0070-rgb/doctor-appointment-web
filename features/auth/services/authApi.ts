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

export function createAuthApi(deps?: {
  apiClient?: WebApiClient;
  sessionManager?: AuthSessionManager;
}) {
  const api = deps?.apiClient ?? getDefaultApiClient();
  const session = deps?.sessionManager ?? getDefaultSessionManager();

  return {
    async register(input: RegisterRequest): Promise<RegisterResponse> {
      const name = input.name.trim();
      if (name.length < 2 || name.length > 80) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "Name must be between 2 and 80 characters",
        });
      }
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
