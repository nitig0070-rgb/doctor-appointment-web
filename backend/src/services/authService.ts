import { randomUUID } from "node:crypto";
import { z } from "zod";
import { resolveRoleFromGroups, type JwtVerifier } from "../middleware/auth.js";
import type { RateLimiter } from "../middleware/rateLimit.js";
import type { CognitoAuthProvider } from "../providers/cognitoAuthProvider.js";
import type { AuditRepository } from "../repositories/auditRepository.js";
import type { DoctorRepository } from "../repositories/doctorRepository.js";
import type { UserProfileRecord, UserRepository } from "../repositories/userRepository.js";
import {
  OTP_COOLDOWN_SECONDS,
  OTP_MAX_ATTEMPTS,
  OTP_TTL_SECONDS,
  assertStrongSecret,
  decryptSessionToken,
  encryptSessionToken,
  generateInternalCognitoPassword,
  hashEmailIdentifier,
  maskEmail,
} from "../security/otpCrypto.js";
import { safeTextSchema } from "../security/sanitize.js";
import { AppError, type AuthenticatedUser } from "../types/common.js";

const emailInputSchema = z
  .string()
  .trim()
  .email("Valid email address is required")
  .max(254)
  .transform((v) => v.toLowerCase());

export const registerSchema = z
  .object({
    name: safeTextSchema({ field: "name", min: 2, max: 80 }),
    email: emailInputSchema,
  })
  .strict();

export const doctorRegisterSchema = z
  .object({
    name: safeTextSchema({ field: "name", min: 2, max: 80 }),
    email: emailInputSchema,
    specialty: safeTextSchema({ field: "specialty", min: 2, max: 60 }),
    qualifications: safeTextSchema({ field: "qualifications", min: 2, max: 120 }),
    experienceYears: z.coerce.number().int().min(0).max(70),
    consultationFeeInr: z.coerce.number().int().min(50).max(50000),
  })
  .strict();

export const confirmRegistrationSchema = z
  .object({
    email: emailInputSchema,
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "Verification code must be 6 digits"),
  })
  .strict();

export const emailOnlySchema = z
  .object({
    email: emailInputSchema,
  })
  .strict();

export const verifyLoginOtpSchema = z
  .object({
    challengeId: z.string().uuid("Invalid challengeId"),
    email: emailInputSchema,
    otp: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "OTP must be 6 digits"),
  })
  .strict();

export const refreshSessionSchema = z
  .object({
    refreshToken: z.string().trim().min(10).max(4096),
  })
  .strict();

export class AuthService {
  private readonly sessionEncryptionKey: string;
  private readonly minAuthResponseMs: number;

  constructor(
    private readonly deps: {
      users: UserRepository;
      doctors?: DoctorRepository;
      cognito: CognitoAuthProvider;
      audit: AuditRepository;
      rateLimiter: RateLimiter;
      sessionEncryptionKey: string;
      jwtVerifier?: JwtVerifier;
      nowSeconds?: () => number;
      minAuthResponseMs?: number;
    }
  ) {
    this.sessionEncryptionKey = assertStrongSecret(
      deps.sessionEncryptionKey,
      "SESSION_ENCRYPTION_KEY"
    );
    this.minAuthResponseMs = deps.minAuthResponseMs ?? 0;
  }

  private nowEpoch(): number {
    return this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000);
  }

  private async equalizeResponseTiming(startMs: number): Promise<void> {
    if (this.minAuthResponseMs <= 0) return;
    const elapsed = Date.now() - startMs;
    const remaining = this.minAuthResponseMs - elapsed;
    if (remaining > 0) {
      await new Promise((resolve) => setTimeout(resolve, remaining));
    }
  }

  private async enforceEmailCooldown(
    flow: "register-resend" | "login-otp",
    emailHash: string,
    nowEpoch: number
  ): Promise<void> {
    const scopedEmailHash = `${flow}:${emailHash}`;
    const existing = await this.deps.users.getOtpCooldown(scopedEmailHash);
    if (existing && nowEpoch - existing.lastSentAt < OTP_COOLDOWN_SECONDS) {
      const retryAfterSeconds = Math.max(
        OTP_COOLDOWN_SECONDS - (nowEpoch - existing.lastSentAt),
        1
      );
      throw new AppError(
        429,
        "TOO_MANY_REQUESTS",
        "Please wait before requesting another verification code.",
        { retryAfterSeconds }
      );
    }
    await this.deps.users.setOtpCooldown(scopedEmailHash, nowEpoch, OTP_COOLDOWN_SECONDS);
  }

  private async runCognitoDelivery<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (err) {
      const errName = (err as { name?: string })?.name ?? "";
      const errMessage = (err as { message?: string })?.message ?? "";
      if (/SES_FROM_EMAIL/i.test(errMessage)) {
        throw new AppError(
          500,
          "INTERNAL_ERROR",
          "OTP email configuration error: set SES_FROM_EMAIL to a sender address verified in Amazon SES."
        );
      }
      if (errName === "LimitExceededException" || errName === "TooManyRequestsException") {
        throw new AppError(
          429,
          "TOO_MANY_REQUESTS",
          "Email verification rate limit reached. Please wait a few minutes before requesting another code.",
          { retryAfterSeconds: OTP_COOLDOWN_SECONDS }
        );
      }
      if (
        errName === "CodeDeliveryFailureException" ||
        errName === "MessageRejected" ||
        (errName === "InvalidParameterException" &&
          /not verified|sandbox|delivery|ses|email/i.test(errMessage))
      ) {
        throw new AppError(
          400,
          "BAD_REQUEST",
          "Verification email could not be delivered. Confirm your email address is valid and authorized if email sending is in sandbox mode.",
          { reason: "EMAIL_DELIVERY_FAILED" }
        );
      }
      throw err;
    }
  }

  private async enforceRegisterRateLimits(
    ipAddress: string,
    emailHash: string,
    nowEpoch: number
  ): Promise<void> {
    await this.deps.rateLimiter.enforce({
      policy: { scope: "auth-register-ip", maxRequests: 10, windowSeconds: 900 },
      identifier: ipAddress,
      nowSeconds: nowEpoch,
    });
    await this.deps.rateLimiter.enforce({
      policy: { scope: "auth-register-email", maxRequests: 5, windowSeconds: 900 },
      identifier: emailHash,
      nowSeconds: nowEpoch,
    });
    await this.deps.rateLimiter.enforce({
      policy: { scope: "auth-register-cooldown", maxRequests: 2, windowSeconds: OTP_COOLDOWN_SECONDS },
      identifier: emailHash,
      nowSeconds: nowEpoch,
    });
  }

  async register(
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<{
    status: "CONFIRMATION_REQUIRED";
    email: string;
    message: string;
  }> {
    const input = registerSchema.parse(rawBody);
    const sysConfig = await this.deps.users.getSystemConfig();
    if (!sysConfig.patientSelfRegistrationEnabled) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Patient self-registration is currently disabled by administrator configuration.",
        { reason: "REGISTRATION_DISABLED" }
      );
    }
    const nowEpoch = this.nowEpoch();
    const emailHash = hashEmailIdentifier(input.email);

    await this.enforceRegisterRateLimits(meta.ipAddress, emailHash, nowEpoch);

    const existing = await this.deps.users.getByEmail(input.email);
    if (!existing) {
      const { userSub } = await this.runCognitoDelivery(() =>
        this.deps.cognito.signUp({
          email: input.email,
          name: input.name,
          password: generateInternalCognitoPassword(),
        })
      );

      await this.deps.users.createUserProfile({
        userId: userSub,
        name: input.name,
        email: input.email,
        role: "PATIENT",
        status: "UNCONFIRMED",
        emailVerified: false,
        approvalStatus: "ACTIVE",
        now: new Date(nowEpoch * 1000),
      });

      await this.deps.audit.record({
        actorId: userSub,
        actorRole: "PATIENT",
        action: "USER_REGISTERED",
        entityType: "USER",
        entityId: userSub,
        after: { role: "PATIENT", status: "UNCONFIRMED", emailVerified: false },
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        now: new Date(nowEpoch * 1000),
      });
    } else if (existing.status === "UNCONFIRMED" && existing.role === "PATIENT") {
      // Allow re-submitting registration for unconfirmed patient accounts under the symmetric cooldown
      await this.runCognitoDelivery(() =>
        this.deps.cognito.resendConfirmationCode({ email: input.email })
      );
      console.info(
        JSON.stringify({
          event: "AUTH_SIGNUP_CODE_RESENT",
          flow: "patient_register",
          emailHint: maskEmail(input.email),
        })
      );
    } else {
      console.info(
        JSON.stringify({
          event: "AUTH_SIGNUP_SKIPPED",
          flow: "patient_register",
          emailHint: maskEmail(input.email),
          reason: existing.status === "CONFIRMED" ? "ALREADY_CONFIRMED" : `ROLE_${existing.role}`,
        })
      );
    }

    // Uniform response avoids account enumeration during registration
    return {
      status: "CONFIRMATION_REQUIRED",
      email: maskEmail(input.email),
      message: "If eligible, a verification code has been sent to your email.",
    };
  }

  async registerDoctor(
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<{
    status: "CONFIRMATION_REQUIRED";
    email: string;
    message: string;
  }> {
    if (!this.deps.doctors) {
      throw new AppError(500, "INTERNAL_ERROR", "Doctor repository is not configured");
    }

    const input = doctorRegisterSchema.parse(rawBody);
    const sysConfig = await this.deps.users.getSystemConfig();
    if (!sysConfig.doctorSelfRegistrationEnabled) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Doctor self-registration is currently disabled by administrator configuration.",
        { reason: "REGISTRATION_DISABLED" }
      );
    }
    const nowEpoch = this.nowEpoch();
    const nowIso = new Date(nowEpoch * 1000).toISOString();
    const emailHash = hashEmailIdentifier(input.email);

    await this.enforceRegisterRateLimits(meta.ipAddress, emailHash, nowEpoch);

    const existing = await this.deps.users.getByEmail(input.email);
    if (!existing) {
      const { userSub } = await this.runCognitoDelivery(() =>
        this.deps.cognito.signUp({
          email: input.email,
          name: input.name,
          password: generateInternalCognitoPassword(),
        })
      );

      const doctorId = `doc-${randomUUID()}`;
      await this.deps.doctors.onboardDoctorTransaction({
        userId: userSub,
        doctorId,
        name: input.name,
        email: input.email,
        specialty: input.specialty,
        qualifications: input.qualifications,
        experienceYears: input.experienceYears,
        consultationFeeInr: input.consultationFeeInr,
        nowIso,
        status: "UNCONFIRMED",
        emailVerified: false,
      });

      await this.deps.audit.record({
        actorId: userSub,
        actorRole: "DOCTOR",
        action: "DOCTOR_REGISTERED",
        entityType: "DOCTOR",
        entityId: doctorId,
        after: {
          doctorId,
          userId: userSub,
          specialty: input.specialty,
          status: "UNCONFIRMED",
          emailVerified: false,
          approvalStatus: "PENDING_APPROVAL",
        },
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        now: new Date(nowEpoch * 1000),
      });
    } else if (existing.status === "UNCONFIRMED" && existing.role === "DOCTOR") {
      await this.runCognitoDelivery(() =>
        this.deps.cognito.resendConfirmationCode({ email: input.email })
      );
      console.info(
        JSON.stringify({
          event: "AUTH_SIGNUP_CODE_RESENT",
          flow: "doctor_register",
          emailHint: maskEmail(input.email),
        })
      );
    } else {
      console.info(
        JSON.stringify({
          event: "AUTH_SIGNUP_SKIPPED",
          flow: "doctor_register",
          emailHint: maskEmail(input.email),
          reason: existing.status === "CONFIRMED" ? "ALREADY_CONFIRMED" : `ROLE_${existing.role}`,
        })
      );
    }

    return {
      status: "CONFIRMATION_REQUIRED",
      email: maskEmail(input.email),
      message: "If eligible, a verification code has been sent to your email.",
    };
  }

  async confirmRegistration(
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<
    | {
        confirmed: true;
        role: "PATIENT";
        nextStep: "LOGIN_WITH_OTP";
      }
    | {
        confirmed: true;
        role: "DOCTOR";
        approvalStatus: "PENDING_APPROVAL";
        nextStep: "ADMIN_APPROVAL_REQUIRED";
      }
  > {
    const input = confirmRegistrationSchema.parse(rawBody);
    const nowEpoch = this.nowEpoch();
    const emailHash = hashEmailIdentifier(input.email);

    await this.deps.rateLimiter.enforce({
      policy: { scope: "auth-confirm", maxRequests: 8, windowSeconds: 900 },
      identifier: `${meta.ipAddress}:${emailHash}`,
      nowSeconds: nowEpoch,
    });

    try {
      await this.deps.cognito.confirmSignUp({
        email: input.email,
        code: input.code,
      });
    } catch {
      throw new AppError(401, "UNAUTHORIZED", "Invalid or expired verification code");
    }

    const user = await this.deps.users.getByEmail(input.email);
    if (user?.role === "DOCTOR") {
      // Doctor self-registration stays PENDING_APPROVAL until Admin approves; never grant DOCTOR group early.
      await this.deps.users.markEmailConfirmed(user.userId, new Date(nowEpoch * 1000));
      await this.deps.audit.record({
        actorId: user.userId,
        actorRole: "DOCTOR",
        action: "USER_EMAIL_CONFIRMED",
        entityType: "USER",
        entityId: user.userId,
        before: { status: user.status, emailVerified: user.emailVerified },
        after: {
          status: "CONFIRMED",
          emailVerified: true,
          role: "DOCTOR",
          approvalStatus: user.approvalStatus,
        },
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        now: new Date(nowEpoch * 1000),
      });

      return {
        confirmed: true,
        role: "DOCTOR",
        approvalStatus: "PENDING_APPROVAL",
        nextStep: "ADMIN_APPROVAL_REQUIRED",
      };
    }

    // Always assign PATIENT group server-side for patient self-registration
    await this.deps.cognito.addUserToGroup({
      username: input.email,
      group: "PATIENT",
    });

    if (user) {
      await this.deps.users.markEmailConfirmed(user.userId, new Date(nowEpoch * 1000));
      await this.deps.audit.record({
        actorId: user.userId,
        actorRole: "PATIENT",
        action: "USER_EMAIL_CONFIRMED",
        entityType: "USER",
        entityId: user.userId,
        before: { status: user.status, emailVerified: user.emailVerified },
        after: { status: "CONFIRMED", emailVerified: true, role: "PATIENT" },
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        now: new Date(nowEpoch * 1000),
      });
    }

    return {
      confirmed: true,
      role: "PATIENT",
      nextStep: "LOGIN_WITH_OTP",
    };
  }

  async resendRegistrationCode(
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<{ cooldownSeconds: number; message: string }> {
    const input = emailOnlySchema.parse(rawBody);
    const nowEpoch = this.nowEpoch();
    const emailHash = hashEmailIdentifier(input.email);

    await this.deps.rateLimiter.enforce({
      policy: { scope: "auth-resend-ip", maxRequests: 10, windowSeconds: 900 },
      identifier: meta.ipAddress,
      nowSeconds: nowEpoch,
    });
    await this.enforceEmailCooldown("register-resend", emailHash, nowEpoch);

    const existing = await this.deps.users.getByEmail(input.email);
    if (existing && existing.status === "UNCONFIRMED") {
      await this.runCognitoDelivery(() =>
        this.deps.cognito.resendConfirmationCode({ email: input.email })
      );
      console.info(
        JSON.stringify({
          event: "AUTH_SIGNUP_CODE_RESENT",
          flow: "register_resend",
          emailHint: maskEmail(input.email),
        })
      );
    } else {
      console.info(
        JSON.stringify({
          event: "AUTH_SIGNUP_RESEND_SKIPPED",
          emailHint: maskEmail(input.email),
          reason: existing ? "ALREADY_CONFIRMED" : "NOT_FOUND",
        })
      );
    }

    return {
      cooldownSeconds: OTP_COOLDOWN_SECONDS,
      message: "If your registration is awaiting verification, a new code has been sent.",
    };
  }

  async requestLoginOtp(
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<{
    challengeId: string;
    expiresInSeconds: number;
    cooldownSeconds: number;
    message: string;
  }> {
    const startMs = Date.now();
    const input = emailOnlySchema.parse(rawBody);
    const nowEpoch = this.nowEpoch();
    const emailHash = hashEmailIdentifier(input.email);

    await this.deps.rateLimiter.enforce({
      policy: { scope: "auth-otp-ip", maxRequests: 15, windowSeconds: 900 },
      identifier: meta.ipAddress,
      nowSeconds: nowEpoch,
    });
    await this.enforceEmailCooldown("login-otp", emailHash, nowEpoch);

    const challengeId = randomUUID();
    try {
      const profile = await this.deps.users.getByEmail(input.email);

      // Never initiate CUSTOM_AUTH for nonexistent, unconfirmed, or unapproved accounts
      const eligible =
        profile !== null &&
        profile.status === "CONFIRMED" &&
        profile.emailVerified &&
        (profile.role !== "DOCTOR" || profile.approvalStatus === "APPROVED") &&
        profile.approvalStatus !== "SUSPENDED" &&
        profile.approvalStatus !== "REJECTED";

      if (eligible) {
        const { session } = await this.runCognitoDelivery(() =>
          this.deps.cognito.initiateCustomAuth({
            email: input.email,
          })
        );
        const encryptedSession = encryptSessionToken(session, this.sessionEncryptionKey);
        const expiresAt = nowEpoch + OTP_TTL_SECONDS;

        await this.deps.users.createOtpSession({
          challengeId,
          emailHash,
          encryptedSession,
          expiresAt,
          maxAttempts: OTP_MAX_ATTEMPTS,
          nowEpoch,
        });

        await this.deps.audit.record({
          actorId: profile.userId,
          actorRole: profile.role,
          action: "LOGIN_OTP_REQUESTED",
          entityType: "USER",
          entityId: profile.userId,
          after: { challengeId },
          ipAddress: meta.ipAddress,
          requestId: meta.requestId,
          now: new Date(nowEpoch * 1000),
        });
      } else {
        // Constant-cost cryptographic work on ineligible path to reduce timing side-channel
        encryptSessionToken(`decoy:${challengeId}`, this.sessionEncryptionKey);
        const skipReason = !profile
          ? "NOT_FOUND"
          : profile.status !== "CONFIRMED" || !profile.emailVerified
            ? "UNCONFIRMED"
            : profile.role === "DOCTOR" && profile.approvalStatus !== "APPROVED"
              ? `DOCTOR_${profile.approvalStatus}`
              : profile.approvalStatus;
        console.info(
          JSON.stringify({
            event: "AUTH_LOGIN_OTP_SKIPPED",
            emailHint: maskEmail(input.email),
            reason: skipReason,
          })
        );
      }

      // Uniform response protects against email/account enumeration
      return {
        challengeId,
        expiresInSeconds: OTP_TTL_SECONDS,
        cooldownSeconds: OTP_COOLDOWN_SECONDS,
        message: "If a confirmed account exists for this email, a login OTP has been sent.",
      };
    } finally {
      await this.equalizeResponseTiming(startMs);
    }
  }

  async verifyLoginOtp(
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<{
    accessToken: string;
    idToken: string;
    refreshToken: string;
    expiresIn: number;
    user: {
      userId: string;
      email: string;
      name: string;
      role: UserProfileRecord["role"];
      doctorId?: string;
    };
  }> {
    const input = verifyLoginOtpSchema.parse(rawBody);
    const nowEpoch = this.nowEpoch();
    const emailHash = hashEmailIdentifier(input.email);

    await this.deps.rateLimiter.enforce({
      policy: { scope: "auth-otp-verify", maxRequests: 15, windowSeconds: 900 },
      identifier: meta.ipAddress,
      nowSeconds: nowEpoch,
    });

    const existing = await this.deps.users.getOtpSession(input.challengeId);
    if (!existing || existing.emailHash !== emailHash) {
      throw new AppError(401, "UNAUTHORIZED", "Invalid or expired OTP");
    }
    if (existing.state === "CONSUMED" || existing.state === "LOCKED") {
      throw new AppError(401, "UNAUTHORIZED", "OTP challenge is no longer active");
    }
    if (existing.state === "VERIFYING") {
      throw new AppError(409, "CONFLICT", "OTP verification already in progress");
    }
    if (nowEpoch > existing.expiresAt || existing.attempts >= existing.maxAttempts) {
      throw new AppError(401, "UNAUTHORIZED", "Invalid or expired OTP");
    }

    let lockedSession;
    try {
      lockedSession = await this.deps.users.lockOtpSessionForVerification({
        challengeId: input.challengeId,
        emailHash,
        maxAttempts: OTP_MAX_ATTEMPTS,
        nowEpoch,
      });
    } catch {
      throw new AppError(409, "CONFLICT", "OTP verification conflict or expired session");
    }

    const rawSession = decryptSessionToken(
      existing.encryptedSession,
      this.sessionEncryptionKey
    );

    let challengeResult;
    try {
      challengeResult = await this.deps.cognito.respondToCustomAuthChallenge({
        email: input.email,
        otp: input.otp,
        session: rawSession,
      });
    } catch {
      const nextAttempts = (lockedSession?.attempts ?? existing.attempts) + 1;
      await this.deps.users.releaseOtpSessionOnFailure({
        challengeId: input.challengeId,
        nextAttempts,
        maxAttempts: OTP_MAX_ATTEMPTS,
      });
      throw new AppError(401, "UNAUTHORIZED", "Invalid or expired OTP");
    }

    if (!challengeResult.authenticated) {
      const nextAttempts = (lockedSession?.attempts ?? existing.attempts) + 1;
      const nextEncryptedSession = challengeResult.nextSession
        ? encryptSessionToken(challengeResult.nextSession, this.sessionEncryptionKey)
        : undefined;
      await this.deps.users.releaseOtpSessionOnFailure({
        challengeId: input.challengeId,
        nextAttempts,
        maxAttempts: OTP_MAX_ATTEMPTS,
        nextEncryptedSession,
      });
      throw new AppError(401, "UNAUTHORIZED", "Invalid or expired OTP");
    }

    await this.deps.users.markOtpSessionConsumed(input.challengeId);

    const profile = await this.deps.users.getByEmail(input.email);
    if (!profile || profile.status !== "CONFIRMED") {
      throw new AppError(403, "FORBIDDEN", "Account is not confirmed");
    }
    if (profile.approvalStatus === "SUSPENDED") {
      throw new AppError(403, "FORBIDDEN", "Account is suspended", {
        reason: "ACCOUNT_SUSPENDED",
        approvalStatus: "SUSPENDED",
      });
    }
    if (profile.role === "DOCTOR" && profile.approvalStatus === "REJECTED") {
      throw new AppError(403, "FORBIDDEN", "Doctor application was rejected by Admin", {
        reason: "DOCTOR_REJECTED",
        approvalStatus: "REJECTED",
      });
    }
    if (profile.role === "DOCTOR" && profile.approvalStatus !== "APPROVED") {
      throw new AppError(403, "FORBIDDEN", "Doctor account requires Admin approval", {
        reason: "DOCTOR_PENDING_APPROVAL",
        approvalStatus: "PENDING_APPROVAL",
      });
    }

    await this.deps.audit.record({
      actorId: profile.userId,
      actorRole: profile.role,
      action: "LOGIN_OTP_SUCCEEDED",
      entityType: "USER",
      entityId: profile.userId,
      after: { challengeId: input.challengeId, role: profile.role },
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      now: new Date(nowEpoch * 1000),
    });

    return {
      ...challengeResult.tokens,
      user: {
        userId: profile.userId,
        email: profile.email,
        name: profile.name,
        role: profile.role,
        ...(profile.doctorId ? { doctorId: profile.doctorId } : {}),
      },
    };
  }

  private async extractRefreshedIdentity(accessToken: string): Promise<{
    sub?: string;
    tokenRole?: AuthenticatedUser["role"];
  } | null> {
    if (this.deps.jwtVerifier) {
      let claims;
      try {
        claims = await this.deps.jwtVerifier.verify(accessToken);
      } catch {
        throw new AppError(401, "UNAUTHORIZED", "Invalid refreshed token");
      }
      let tokenRole: AuthenticatedUser["role"] | undefined;
      if (claims["cognito:groups"]?.length) {
        tokenRole = resolveRoleFromGroups(claims["cognito:groups"]).role;
      }
      return { sub: claims.sub, tokenRole };
    }

    const parts = accessToken.split(".");
    if (parts.length !== 3) {
      return null;
    }
    try {
      const payload = JSON.parse(
        Buffer.from(parts[1]!, "base64url").toString("utf8")
      ) as Record<string, unknown>;
      const sub = typeof payload.sub === "string" ? payload.sub : undefined;
      const rawGroups = Array.isArray(payload["cognito:groups"])
        ? payload["cognito:groups"].filter((g): g is string => typeof g === "string")
        : [];
      const tokenRole = rawGroups.length
        ? resolveRoleFromGroups(rawGroups).role
        : undefined;
      return { sub, tokenRole };
    } catch {
      return null;
    }
  }

  async refreshSession(
    rawBody: unknown,
    meta: { ipAddress: string }
  ): Promise<{ accessToken: string; idToken: string; expiresIn: number }> {
    const input = refreshSessionSchema.parse(rawBody);
    await this.deps.rateLimiter.enforce({
      policy: { scope: "auth-refresh", maxRequests: 30, windowSeconds: 900 },
      identifier: meta.ipAddress,
      nowSeconds: this.nowEpoch(),
    });

    let refreshed: { accessToken: string; idToken: string; expiresIn: number };
    try {
      refreshed = await this.deps.cognito.refreshTokens({
        refreshToken: input.refreshToken,
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(401, "UNAUTHORIZED", "Invalid or expired refresh token");
    }

    const identity = await this.extractRefreshedIdentity(refreshed.accessToken);
    if (identity?.sub) {
      const profile = await this.deps.users.getByUserId(identity.sub);
      if (!profile || profile.status !== "CONFIRMED" || !profile.emailVerified) {
        throw new AppError(403, "FORBIDDEN", "Account is inactive or unconfirmed");
      }
      if (profile.approvalStatus === "SUSPENDED") {
        await this.deps.cognito.globalSignOut?.({ username: profile.email }).catch(() => undefined);
        throw new AppError(403, "FORBIDDEN", "Account is suspended", {
          reason: "ACCOUNT_SUSPENDED",
          approvalStatus: "SUSPENDED",
        });
      }
      if (profile.role === "DOCTOR" && profile.approvalStatus === "REJECTED") {
        await this.deps.cognito.globalSignOut?.({ username: profile.email }).catch(() => undefined);
        throw new AppError(403, "FORBIDDEN", "Doctor application was rejected by Admin", {
          reason: "DOCTOR_REJECTED",
          approvalStatus: "REJECTED",
        });
      }
      if (profile.role === "DOCTOR" && profile.approvalStatus !== "APPROVED") {
        throw new AppError(403, "FORBIDDEN", "Doctor account requires Admin approval", {
          reason: "DOCTOR_PENDING_APPROVAL",
          approvalStatus: "PENDING_APPROVAL",
        });
      }
      if (
        profile.role !== "DOCTOR" &&
        profile.approvalStatus !== "ACTIVE" &&
        profile.approvalStatus !== "APPROVED"
      ) {
        throw new AppError(403, "FORBIDDEN", "Account access is restricted");
      }
      if (identity.tokenRole && identity.tokenRole !== profile.role) {
        throw new AppError(
          403,
          "FORBIDDEN",
          "Session role changed; please sign in again",
          { reason: "ROLE_CHANGED", currentRole: profile.role }
        );
      }
    }

    return refreshed;
  }

  async getMe(user: AuthenticatedUser): Promise<{
    userId: string;
    email: string;
    name: string;
    role: AuthenticatedUser["role"];
    emailVerified: boolean;
    approvalStatus: UserProfileRecord["approvalStatus"];
    doctorId?: string;
  }> {
    const profile = await this.deps.users.getByUserId(user.userId);
    if (!profile) {
      throw new AppError(404, "NOT_FOUND", "User profile not found");
    }
    if (profile.status !== "CONFIRMED" || !profile.emailVerified) {
      throw new AppError(403, "FORBIDDEN", "Account email verification required");
    }
    if (profile.approvalStatus === "SUSPENDED") {
      throw new AppError(403, "FORBIDDEN", "Account is suspended", {
        reason: "ACCOUNT_SUSPENDED",
        approvalStatus: "SUSPENDED",
      });
    }
    if (user.role === "DOCTOR" && profile.approvalStatus === "REJECTED") {
      throw new AppError(403, "FORBIDDEN", "Doctor application was rejected by Admin", {
        reason: "DOCTOR_REJECTED",
        approvalStatus: "REJECTED",
      });
    }
    if (user.role === "DOCTOR" && profile.approvalStatus !== "APPROVED") {
      throw new AppError(403, "FORBIDDEN", "Doctor account requires Admin approval", {
        reason: "DOCTOR_PENDING_APPROVAL",
        approvalStatus: "PENDING_APPROVAL",
      });
    }

    return {
      userId: profile.userId,
      email: profile.email,
      name: profile.name,
      role: user.role,
      emailVerified: profile.emailVerified,
      approvalStatus: profile.approvalStatus,
      ...(profile.doctorId ?? user.doctorId
        ? { doctorId: profile.doctorId ?? user.doctorId }
        : {}),
    };
  }
}
