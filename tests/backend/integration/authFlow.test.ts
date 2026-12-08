import type { APIGatewayProxyEvent } from "aws-lambda";
import { beforeEach, describe, expect, it } from "vitest";
import { createAuthRoutes } from "../../../backend/src/handlers/authRoutes.js";
import { createApiRouter } from "../../../backend/src/middleware/http.js";
import { RateLimiter } from "../../../backend/src/middleware/rateLimit.js";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import { UserRepository } from "../../../backend/src/repositories/userRepository.js";
import { AuthService } from "../../../backend/src/services/authService.js";
import { DoctorService } from "../../../backend/src/services/doctorService.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";
import { LocalCognitoTestHarness } from "../helpers/mockCognitoAndEmail.js";

const TEST_HMAC_SECRET = "local-test-only-hmac-secret-at-least-32-bytes";
const TEST_SESSION_KEY = "local-test-only-session-key-at-least-32-bytes";

function apiEvent(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): APIGatewayProxyEvent {
  return {
    body: body === undefined ? null : JSON.stringify(body),
    headers,
    multiValueHeaders: {},
    httpMethod: method,
    isBase64Encoded: false,
    path,
    pathParameters: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: path,
    requestContext: {
      accountId: "123",
      apiId: "api",
      authorizer: null,
      httpMethod: method,
      identity: { sourceIp: "203.0.113.55" } as APIGatewayProxyEvent["requestContext"]["identity"],
      path,
      protocol: "HTTP/1.1",
      requestId: `req-${Math.random().toString(36).slice(2)}`,
      requestTimeEpoch: 0,
      resourceId: "res",
      resourcePath: path,
      stage: "test",
    },
  };
}

describe("Auth Flow Integration (SignUp/ConfirmSignUp + CUSTOM_AUTH OTP)", () => {
  let db: InMemoryDynamoDbAdapter;
  let cognito: LocalCognitoTestHarness;
  let users: UserRepository;
  let doctors: DoctorRepository;
  let doctorService: DoctorService;
  let router: ReturnType<typeof createApiRouter>;

  beforeEach(() => {
    db = new InMemoryDynamoDbAdapter();
    cognito = new LocalCognitoTestHarness(TEST_HMAC_SECRET);
    users = new UserRepository(db);
    doctors = new DoctorRepository(db);
    const audit = new AuditRepository(db);
    const rateLimiter = new RateLimiter(db);
    const authService = new AuthService({
      users,
      doctors,
      cognito,
      audit,
      rateLimiter,
      jwtVerifier: cognito,
      sessionEncryptionKey: TEST_SESSION_KEY,
      nowSeconds: () => cognito.currentTimeEpoch,
    });
    doctorService = new DoctorService({
      doctors,
      users,
      cognito,
      audit,
      nowSeconds: () => cognito.currentTimeEpoch,
    });
    router = createApiRouter({
      routes: createAuthRoutes(authService),
      jwtVerifier: cognito,
      users,
      corsOrigin: "http://localhost:3000",
    });
  });

  it("completes registration, email confirmation, CUSTOM_AUTH OTP login, refresh, and /me", async () => {
    // 1. Register (PATIENT only; role escalation blocked)
    const escalated = await router(
      apiEvent("POST", "/auth/register", {
        name: "Mallory",
        email: "mallory@example.com",
        role: "ADMIN",
      })
    );
    expect(escalated.statusCode).toBe(400);

    const regRes = await router(
      apiEvent("POST", "/auth/register", {
        name: "Asha Patient",
        email: "asha@example.com",
      })
    );
    expect(regRes.statusCode).toBe(201);
    const createdProfile = await users.getByEmail("asha@example.com");
    expect(createdProfile?.status).toBe("UNCONFIRMED");
    expect(createdProfile?.emailVerified).toBe(false);
    expect(createdProfile?.role).toBe("PATIENT");

    // Unconfirmed user must NOT trigger CUSTOM_AUTH login OTP, while returning uniform 200
    const unconfirmedOtpReq = await router(
      apiEvent("POST", "/auth/otp/request", { email: "asha@example.com" })
    );
    expect(unconfirmedOtpReq.statusCode).toBe(200);
    const unconfirmedBody = JSON.parse(unconfirmedOtpReq.body);
    expect(await users.getOtpSession(unconfirmedBody.challengeId)).toBeNull();

    // Advance past 60s cooldown & confirm registration email
    cognito.currentTimeEpoch += 65;
    const regCode = cognito.emailProvider.extractLatestOtp("asha@example.com")!;
    const confirmRes = await router(
      apiEvent("POST", "/auth/register/confirm", {
        email: "asha@example.com",
        code: regCode,
      })
    );
    expect(confirmRes.statusCode).toBe(200);
    expect(JSON.parse(confirmRes.body)).toEqual({
      confirmed: true,
      role: "PATIENT",
      nextStep: "LOGIN_WITH_OTP",
    });

    // 2. Request Login OTP
    const otpReqRes = await router(
      apiEvent("POST", "/auth/otp/request", { email: "asha@example.com" })
    );
    expect(otpReqRes.statusCode).toBe(200);
    const { challengeId } = JSON.parse(otpReqRes.body);
    expect(otpReqRes.body).not.toContain("cognito-sess-");

    // Verify stored DynamoDB OTP_SESSION encrypts Cognito session (never plaintext)
    const storedOtpSession = await users.getOtpSession(challengeId);
    expect(storedOtpSession?.encryptedSession).toBeTruthy();
    expect(storedOtpSession?.encryptedSession).not.toContain("cognito-sess-");

    // 3. Verify OTP
    const loginOtp = cognito.emailProvider.extractLatestOtp("asha@example.com")!;
    const verifyRes = await router(
      apiEvent("POST", "/auth/otp/verify", {
        challengeId,
        email: "asha@example.com",
        otp: loginOtp,
      })
    );
    expect(verifyRes.statusCode).toBe(200);
    const tokens = JSON.parse(verifyRes.body);
    expect(tokens.accessToken).toBeTruthy();
    expect(tokens.refreshToken).toBeTruthy();
    expect(tokens.user.role).toBe("PATIENT");

    // Consumed OTP session removes encryptedSession attribute and blocks replay
    const consumedSession = await users.getOtpSession(challengeId);
    expect(consumedSession?.state).toBe("CONSUMED");
    expect(consumedSession?.encryptedSession).toBeUndefined();

    const replayRes = await router(
      apiEvent("POST", "/auth/otp/verify", {
        challengeId,
        email: "asha@example.com",
        otp: loginOtp,
      })
    );
    expect(replayRes.statusCode).toBe(401);

    // 4. Refresh tokens + failure on bad refresh token
    const refreshOk = await router(
      apiEvent("POST", "/auth/refresh", { refreshToken: tokens.refreshToken })
    );
    expect(refreshOk.statusCode).toBe(200);
    const refreshed = JSON.parse(refreshOk.body);

    const refreshBad = await router(
      apiEvent("POST", "/auth/refresh", { refreshToken: "invalid-refresh-token-value" })
    );
    expect(refreshBad.statusCode).toBe(401);

    // 5. /me with verified token
    const meRes = await router(
      apiEvent("GET", "/me", undefined, {
        Authorization: `Bearer ${refreshed.accessToken}`,
      })
    );
    expect(meRes.statusCode).toBe(200);
    expect(JSON.parse(meRes.body).role).toBe("PATIENT");

    // Verify audit logs contain zero OTPs, tokens, or raw Cognito session strings
    const auditDump = JSON.stringify(
      await db.query({
        keyConditionExpression: "PK = :pk",
        expressionAttributeValues: {
          ":pk": `AUDIT#${new Date(cognito.currentTimeEpoch * 1000).toISOString().slice(0, 10)}`,
        },
      })
    );
    expect(auditDump).not.toContain(loginOtp);
    expect(auditDump).not.toContain(tokens.accessToken);
    expect(auditDump).not.toContain("cognito-sess-");
  });

  it("enforces 60s resend cooldown, 5-min expiry, 3-attempt lockout, and uniform enumeration protection", async () => {
    await users.createUserProfile({
      userId: "sub-p1",
      name: "Ravi",
      email: "ravi@example.com",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    cognito.seedConfirmedUser({
      sub: "sub-p1",
      email: "ravi@example.com",
      name: "Ravi",
      groups: ["PATIENT"],
    });

    // Enumeration check: nonexistent email gives identical 200 shape
    const unknownReq = await router(
      apiEvent("POST", "/auth/otp/request", { email: "nobody@example.com" })
    );
    expect(unknownReq.statusCode).toBe(200);
    expect(JSON.parse(unknownReq.body).expiresInSeconds).toBe(300);

    // Cooldown enforced at 60s even on nonexistent email
    const cooldownReq = await router(
      apiEvent("POST", "/auth/otp/request", { email: "nobody@example.com" })
    );
    expect(cooldownReq.statusCode).toBe(429);

    // Confirmed user requests OTP
    const req1 = await router(
      apiEvent("POST", "/auth/otp/request", { email: "ravi@example.com" })
    );
    expect(req1.statusCode).toBe(200);
    const { challengeId } = JSON.parse(req1.body);

    // 3 wrong attempts lock the challenge
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const bad = await router(
        apiEvent("POST", "/auth/otp/verify", {
          challengeId,
          email: "ravi@example.com",
          otp: "999999",
        })
      );
      expect(bad.statusCode).toBe(401);
    }
    const lockedSession = await users.getOtpSession(challengeId);
    expect(lockedSession?.state).toBe("LOCKED");
    expect(lockedSession?.encryptedSession).toBeUndefined();

    // Advance 65s for fresh challenge & test 5-minute expiry
    cognito.currentTimeEpoch += 65;
    const req2 = await router(
      apiEvent("POST", "/auth/otp/request", { email: "ravi@example.com" })
    );
    const ch2 = JSON.parse(req2.body).challengeId;
    const otp2 = cognito.emailProvider.extractLatestOtp("ravi@example.com")!;

    cognito.currentTimeEpoch += 305; // > 5 min
    const expiredRes = await router(
      apiEvent("POST", "/auth/otp/verify", {
        challengeId: ch2,
        email: "ravi@example.com",
        otp: otp2,
      })
    );
    expect(expiredRes.statusCode).toBe(401);
  });

  it("prevents concurrent OTP verification races and blocks unapproved DOCTOR access", async () => {
    await users.createUserProfile({
      userId: "sub-p2",
      name: "Neha",
      email: "neha@example.com",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    cognito.seedConfirmedUser({
      sub: "sub-p2",
      email: "neha@example.com",
      name: "Neha",
      groups: ["PATIENT"],
    });

    const reqRes = await router(
      apiEvent("POST", "/auth/otp/request", { email: "neha@example.com" })
    );
    const { challengeId } = JSON.parse(reqRes.body);
    const otp = cognito.emailProvider.extractLatestOtp("neha@example.com")!;

    cognito.verifyDelayMs = 20;
    const [r1, r2] = await Promise.all([
      router(
        apiEvent("POST", "/auth/otp/verify", {
          challengeId,
          email: "neha@example.com",
          otp,
        })
      ),
      router(
        apiEvent("POST", "/auth/otp/verify", {
          challengeId,
          email: "neha@example.com",
          otp,
        })
      ),
    ]);
    const statuses = [r1.statusCode, r2.statusCode].sort();
    expect(statuses).toEqual([200, 409]);

    // Unapproved DOCTOR blocked at /me with 403
    await users.createUserProfile({
      userId: "sub-doc1",
      name: "Dr. Pending",
      email: "docpending@example.com",
      role: "DOCTOR",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "PENDING_APPROVAL",
      doctorId: "doc-1",
    });
    cognito.tokens.set("doc-pending-atk", {
      sub: "sub-doc1",
      email: "docpending@example.com",
      groups: ["DOCTOR"],
      doctorId: "doc-1",
    });

    const docMe = await router(
      apiEvent("GET", "/me", undefined, { Authorization: "Bearer doc-pending-atk" })
    );
    expect(docMe.statusCode).toBe(403);
    expect(JSON.parse(docMe.body).error.details).toEqual({
      reason: "DOCTOR_PENDING_APPROVAL",
      approvalStatus: "PENDING_APPROVAL",
    });
  });

  it("handles pending, suspended, and approved doctor contracts across otp/request, otp/verify, and /me", async () => {
    await users.createUserProfile({
      userId: "sub-doc-pending",
      name: "Dr. Pending Verify",
      email: "docp2@example.com",
      role: "DOCTOR",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "PENDING_APPROVAL",
      doctorId: "doc-p2",
    });
    cognito.seedConfirmedUser({
      sub: "sub-doc-pending",
      email: "docp2@example.com",
      name: "Dr. Pending Verify",
      groups: ["DOCTOR"],
      doctorId: "doc-p2",
    });
    cognito.tokens.set("tok-doc-pending", {
      sub: "sub-doc-pending",
      email: "docp2@example.com",
      groups: ["DOCTOR"],
      doctorId: "doc-p2",
    });

    await users.createUserProfile({
      userId: "sub-doc-suspended",
      name: "Dr. Suspended",
      email: "docsusp@example.com",
      role: "DOCTOR",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "SUSPENDED",
      doctorId: "doc-s1",
    });
    cognito.seedConfirmedUser({
      sub: "sub-doc-suspended",
      email: "docsusp@example.com",
      name: "Dr. Suspended",
      groups: ["DOCTOR"],
      doctorId: "doc-s1",
    });
    cognito.tokens.set("tok-doc-suspended", {
      sub: "sub-doc-suspended",
      email: "docsusp@example.com",
      groups: ["DOCTOR"],
      doctorId: "doc-s1",
    });

    await users.createUserProfile({
      userId: "sub-doc-approved",
      name: "Dr. Approved",
      email: "docapp@example.com",
      role: "DOCTOR",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "APPROVED",
      doctorId: "doc-a1",
    });
    cognito.seedConfirmedUser({
      sub: "sub-doc-approved",
      email: "docapp@example.com",
      name: "Dr. Approved",
      groups: ["DOCTOR"],
      doctorId: "doc-a1",
    });

    // 1. /auth/otp/request stays identical (uniform 200, no OTP generated) for pending & suspended doctors
    const pendingReq = await router(
      apiEvent("POST", "/auth/otp/request", { email: "docp2@example.com" })
    );
    const suspendedReq = await router(
      apiEvent("POST", "/auth/otp/request", { email: "docsusp@example.com" })
    );
    expect(pendingReq.statusCode).toBe(200);
    expect(suspendedReq.statusCode).toBe(200);
    const pendingReqBody = JSON.parse(pendingReq.body);
    const suspendedReqBody = JSON.parse(suspendedReq.body);
    expect(pendingReqBody.message).toBe(suspendedReqBody.message);
    expect(pendingReqBody.expiresInSeconds).toBe(suspendedReqBody.expiresInSeconds);
    expect(pendingReqBody.cooldownSeconds).toBe(suspendedReqBody.cooldownSeconds);
    expect(await users.getOtpSession(pendingReqBody.challengeId)).toBeNull();
    expect(await users.getOtpSession(suspendedReqBody.challengeId)).toBeNull();
    expect(cognito.emailProvider.extractLatestOtp("docp2@example.com")).toBeUndefined();
    expect(cognito.emailProvider.extractLatestOtp("docsusp@example.com")).toBeUndefined();

    // 2. /me returns distinct structured 403 details for suspended vs pending doctors
    const suspendedMe = await router(
      apiEvent("GET", "/me", undefined, { Authorization: "Bearer tok-doc-suspended" })
    );
    expect(suspendedMe.statusCode).toBe(403);
    expect(JSON.parse(suspendedMe.body).error).toMatchObject({
      code: "FORBIDDEN",
      message: "Account is suspended",
      details: { reason: "ACCOUNT_SUSPENDED", approvalStatus: "SUSPENDED" },
    });

    const pendingMe = await router(
      apiEvent("GET", "/me", undefined, { Authorization: "Bearer tok-doc-pending" })
    );
    expect(pendingMe.statusCode).toBe(403);
    expect(JSON.parse(pendingMe.body).error).toMatchObject({
      code: "FORBIDDEN",
      message: "Doctor account requires Admin approval",
      details: {
        reason: "DOCTOR_PENDING_APPROVAL",
        approvalStatus: "PENDING_APPROVAL",
      },
    });

    // 3. Approved doctor can request OTP, transition to SUSPENDED/PENDING before verify returns 403 w/ structured details and zero tokens
    const appOtpReq1 = await router(
      apiEvent("POST", "/auth/otp/request", { email: "docapp@example.com" })
    );
    expect(appOtpReq1.statusCode).toBe(200);
    const chSusp = JSON.parse(appOtpReq1.body).challengeId as string;
    const otpSusp = cognito.emailProvider.extractLatestOtp("docapp@example.com")!;

    await db.update({
      key: { PK: "USER#sub-doc-approved", SK: "PROFILE" },
      updateExpression: "SET #ap = :susp",
      expressionAttributeNames: { "#ap": "approvalStatus" },
      expressionAttributeValues: { ":susp": "SUSPENDED" },
    });

    const verifySuspended = await router(
      apiEvent("POST", "/auth/otp/verify", {
        challengeId: chSusp,
        email: "docapp@example.com",
        otp: otpSusp,
      })
    );
    expect(verifySuspended.statusCode).toBe(403);
    expect(JSON.parse(verifySuspended.body).error).toMatchObject({
      code: "FORBIDDEN",
      message: "Account is suspended",
      details: { reason: "ACCOUNT_SUSPENDED", approvalStatus: "SUSPENDED" },
    });
    expect(verifySuspended.body).not.toContain("accessToken");

    // Re-approve, issue second OTP after cooldown, revert to PENDING_APPROVAL before verify
    await db.update({
      key: { PK: "USER#sub-doc-approved", SK: "PROFILE" },
      updateExpression: "SET #ap = :app",
      expressionAttributeNames: { "#ap": "approvalStatus" },
      expressionAttributeValues: { ":app": "APPROVED" },
    });
    cognito.currentTimeEpoch += 65;
    const appOtpReq2 = await router(
      apiEvent("POST", "/auth/otp/request", { email: "docapp@example.com" })
    );
    expect(appOtpReq2.statusCode).toBe(200);
    const chPend = JSON.parse(appOtpReq2.body).challengeId as string;
    const otpPend = cognito.emailProvider.extractLatestOtp("docapp@example.com")!;

    await db.update({
      key: { PK: "USER#sub-doc-approved", SK: "PROFILE" },
      updateExpression: "SET #ap = :pend",
      expressionAttributeNames: { "#ap": "approvalStatus" },
      expressionAttributeValues: { ":pend": "PENDING_APPROVAL" },
    });

    const verifyPending = await router(
      apiEvent("POST", "/auth/otp/verify", {
        challengeId: chPend,
        email: "docapp@example.com",
        otp: otpPend,
      })
    );
    expect(verifyPending.statusCode).toBe(403);
    expect(JSON.parse(verifyPending.body).error).toMatchObject({
      code: "FORBIDDEN",
      message: "Doctor account requires Admin approval",
      details: {
        reason: "DOCTOR_PENDING_APPROVAL",
        approvalStatus: "PENDING_APPROVAL",
      },
    });
    expect(verifyPending.body).not.toContain("accessToken");

    // 4. Approved doctor login & /me still succeed unchanged
    await db.update({
      key: { PK: "USER#sub-doc-approved", SK: "PROFILE" },
      updateExpression: "SET #ap = :app",
      expressionAttributeNames: { "#ap": "approvalStatus" },
      expressionAttributeValues: { ":app": "APPROVED" },
    });
    cognito.currentTimeEpoch += 65;
    const appOtpReq3 = await router(
      apiEvent("POST", "/auth/otp/request", { email: "docapp@example.com" })
    );
    const chOk = JSON.parse(appOtpReq3.body).challengeId as string;
    const otpOk = cognito.emailProvider.extractLatestOtp("docapp@example.com")!;
    const verifyOk = await router(
      apiEvent("POST", "/auth/otp/verify", {
        challengeId: chOk,
        email: "docapp@example.com",
        otp: otpOk,
      })
    );
    expect(verifyOk.statusCode).toBe(200);
    const appTokens = JSON.parse(verifyOk.body);
    expect(appTokens.user.role).toBe("DOCTOR");
    expect(appTokens.user.doctorId).toBe("doc-a1");

    const approvedMe = await router(
      apiEvent("GET", "/me", undefined, {
        Authorization: `Bearer ${appTokens.accessToken}`,
      })
    );
    expect(approvedMe.statusCode).toBe(200);
    expect(JSON.parse(approvedMe.body)).toMatchObject({
      userId: "sub-doc-approved",
      role: "DOCTOR",
      approvalStatus: "APPROVED",
      doctorId: "doc-a1",
    });
  });

  it("supports registration code resend with 60s cooldown", async () => {
    await router(
      apiEvent("POST", "/auth/register", {
        name: "Sita",
        email: "sita@example.com",
      })
    );
    const resend1 = await router(
      apiEvent("POST", "/auth/register/resend", { email: "sita@example.com" })
    );
    expect(resend1.statusCode).toBe(200);

    const resend2 = await router(
      apiEvent("POST", "/auth/register/resend", { email: "sita@example.com" })
    );
    expect(resend2.statusCode).toBe(429);

    cognito.currentTimeEpoch += 65;
    const resend3 = await router(
      apiEvent("POST", "/auth/register/resend", { email: "sita@example.com" })
    );
    expect(resend3.statusCode).toBe(200);
    const newCode = cognito.emailProvider.extractLatestOtp("sita@example.com")!;
    expect(newCode).toBe("777888");
  });

  it("resends confirmation code when an unconfirmed user re-submits registration after cooldown", async () => {
    await router(
      apiEvent("POST", "/auth/register", {
        name: "Meera",
        email: "meera@example.com",
      })
    );
    const initialCode = cognito.emailProvider.extractLatestOtp("meera@example.com");
    expect(initialCode).toBe("654321");

    const again = await router(
      apiEvent("POST", "/auth/register", {
        name: "Meera",
        email: "meera@example.com",
      })
    );
    expect(again.statusCode).toBe(201);
    expect(cognito.emailProvider.extractLatestOtp("meera@example.com")).toBe("777888");

    // Cooldown prevents repeated resends on rapid re-registration
    const throttled = await router(
      apiEvent("POST", "/auth/register", {
        name: "Meera",
        email: "meera@example.com",
      })
    );
    expect(throttled.statusCode).toBe(429);

    // Symmetric anti-enumeration: confirmed accounts enforce the exact same cooldown threshold
    await users.createUserProfile({
      userId: "sub-confirmed-reg",
      name: "Confirmed User",
      email: "confirmed@example.com",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    const c1 = await router(
      apiEvent("POST", "/auth/register", {
        name: "Confirmed User",
        email: "confirmed@example.com",
      })
    );
    const c2 = await router(
      apiEvent("POST", "/auth/register", {
        name: "Confirmed User",
        email: "confirmed@example.com",
      })
    );
    const c3 = await router(
      apiEvent("POST", "/auth/register", {
        name: "Confirmed User",
        email: "confirmed@example.com",
      })
    );
    expect(c1.statusCode).toBe(201);
    expect(c2.statusCode).toBe(201);
    expect(c3.statusCode).toBe(429);
  });

  it("supports doctor self-registration in PENDING_APPROVAL until Admin approves, then allows OTP login", async () => {
    // Reject extra privileged fields on doctor signup
    const escalated = await router(
      apiEvent("POST", "/auth/doctor/register", {
        name: "Dr. Mallory",
        email: "doc.mallory@example.com",
        specialty: "Cardiology",
        qualifications: "MBBS",
        experienceYears: 5,
        consultationFeeInr: 600,
        approvalStatus: "APPROVED",
      })
    );
    expect(escalated.statusCode).toBe(400);

    const regRes = await router(
      apiEvent("POST", "/auth/doctor/register", {
        name: "Dr. Asha Mehta",
        email: "dr.asha@example.com",
        specialty: "Cardiology",
        qualifications: "MBBS, MD",
        experienceYears: 9,
        consultationFeeInr: 750,
      })
    );
    expect(regRes.statusCode).toBe(201);

    const userProfile = await users.getByEmail("dr.asha@example.com");
    expect(userProfile?.role).toBe("DOCTOR");
    expect(userProfile?.status).toBe("UNCONFIRMED");
    expect(userProfile?.approvalStatus).toBe("PENDING_APPROVAL");
    expect(userProfile?.doctorId).toBeTruthy();

    const docProfile = await doctors.getDoctorByUserId(userProfile!.userId);
    expect(docProfile?.approvalStatus).toBe("PENDING_APPROVAL");
    expect(docProfile?.specialty).toBe("Cardiology");

    // Confirm email via verification code
    const regCode = cognito.emailProvider.extractLatestOtp("dr.asha@example.com")!;
    const confirmRes = await router(
      apiEvent("POST", "/auth/doctor/register/confirm", {
        email: "dr.asha@example.com",
        code: regCode,
      })
    );
    expect(confirmRes.statusCode).toBe(200);
    expect(JSON.parse(confirmRes.body)).toEqual({
      confirmed: true,
      role: "DOCTOR",
      approvalStatus: "PENDING_APPROVAL",
      nextStep: "ADMIN_APPROVAL_REQUIRED",
    });

    // Pending doctor cannot initiate login OTP yet
    const pendingOtpReq = await router(
      apiEvent("POST", "/auth/otp/request", { email: "dr.asha@example.com" })
    );
    expect(pendingOtpReq.statusCode).toBe(200);
    const pendingChallengeId = JSON.parse(pendingOtpReq.body).challengeId;
    expect(await users.getOtpSession(pendingChallengeId)).toBeNull();

    // Admin approves doctor
    await doctorService.updateDoctorApproval(
      {
        userId: "admin-1",
        email: "admin@example.com",
        role: "ADMIN",
        groups: ["ADMIN"],
      },
      docProfile!.doctorId,
      { approvalStatus: "APPROVED", reason: "Verified credentials" },
      { ipAddress: "127.0.0.1", requestId: "req-approve-1" }
    );

    cognito.currentTimeEpoch += 65;
    const approvedOtpReq = await router(
      apiEvent("POST", "/auth/otp/request", { email: "dr.asha@example.com" })
    );
    expect(approvedOtpReq.statusCode).toBe(200);
    const { challengeId } = JSON.parse(approvedOtpReq.body);
    expect(await users.getOtpSession(challengeId)).not.toBeNull();

    const loginOtp = cognito.emailProvider.extractLatestOtp("dr.asha@example.com")!;
    const verifyRes = await router(
      apiEvent("POST", "/auth/otp/verify", {
        challengeId,
        email: "dr.asha@example.com",
        otp: loginOtp,
      })
    );
    expect(verifyRes.statusCode).toBe(200);
    const body = JSON.parse(verifyRes.body);
    expect(body.user.role).toBe("DOCTOR");
    expect(body.user.doctorId).toBe(docProfile!.doctorId);
  });

  it("blocks POST /auth/refresh and active JWTs for rejected doctors, suspended users, and pending doctors", async () => {
    // Onboard + approve doctor, then log in to obtain live access + refresh tokens
    const { doctor } = await doctorService.createDoctorByAdmin(
      {
        userId: "admin-1",
        email: "admin@example.com",
        role: "ADMIN",
        groups: ["ADMIN"],
      },
      {
        name: "Dr. Refresh Check",
        email: "dr.refresh@example.com",
        specialty: "Medicine",
        qualifications: "MBBS",
        experienceYears: 5,
        consultationFeeInr: 600,
      },
      { ipAddress: "127.0.0.1", requestId: "req-onboard-rf" }
    );
    await doctorService.updateDoctorApproval(
      {
        userId: "admin-1",
        email: "admin@example.com",
        role: "ADMIN",
        groups: ["ADMIN"],
      },
      doctor.doctorId,
      { approvalStatus: "APPROVED" },
      { ipAddress: "127.0.0.1", requestId: "req-app-rf" }
    );

    const reqRes = await router(
      apiEvent("POST", "/auth/otp/request", { email: "dr.refresh@example.com" })
    );
    const { challengeId } = JSON.parse(reqRes.body) as { challengeId: string };
    const docOtp = cognito.emailProvider.extractLatestOtp("dr.refresh@example.com")!;
    const verRes = await router(
      apiEvent("POST", "/auth/otp/verify", {
        challengeId,
        email: "dr.refresh@example.com",
        otp: docOtp,
      })
    );
    expect(verRes.statusCode).toBe(200);
    const docTokens = JSON.parse(verRes.body) as {
      accessToken: string;
      refreshToken: string;
    };

    // Admin rejects doctor -> active access token fails /me (403) & refresh token revoked (401)
    await doctorService.updateDoctorApproval(
      {
        userId: "admin-1",
        email: "admin@example.com",
        role: "ADMIN",
        groups: ["ADMIN"],
      },
      doctor.doctorId,
      { approvalStatus: "REJECTED", reason: "License expired" },
      { ipAddress: "127.0.0.1", requestId: "req-rej-rf" }
    );

    const rejectedMe = await router(
      apiEvent("GET", "/me", undefined, {
        Authorization: `Bearer ${docTokens.accessToken}`,
      })
    );
    expect(rejectedMe.statusCode).toBe(403);
    expect(JSON.parse(rejectedMe.body).error.details?.reason).toBe("DOCTOR_REJECTED");

    const rejectedRevokedRefresh = await router(
      apiEvent("POST", "/auth/refresh", { refreshToken: docTokens.refreshToken })
    );
    expect(rejectedRevokedRefresh.statusCode).toBe(401);

    // Simulate pre-revocation refresh attempt for rejected doctor -> 403 DOCTOR_REJECTED + revokes token
    cognito.refreshStore.set("rtk-rej-race", "dr.refresh@example.com");
    const rejectedRaceRefresh = await router(
      apiEvent("POST", "/auth/refresh", { refreshToken: "rtk-rej-race" })
    );
    expect(rejectedRaceRefresh.statusCode).toBe(403);
    expect(JSON.parse(rejectedRaceRefresh.body).error.details?.reason).toBe("DOCTOR_REJECTED");
    expect(cognito.refreshStore.has("rtk-rej-race")).toBe(false);

    // Suspended patient refresh attempt -> 403 ACCOUNT_SUSPENDED + revokes token
    await users.createUserProfile({
      userId: "pat-rf-susp",
      name: "Suspended Pat",
      email: "pat.susp@example.com",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "SUSPENDED",
    });
    cognito.seedConfirmedUser({
      sub: "pat-rf-susp",
      email: "pat.susp@example.com",
      name: "Suspended Pat",
      groups: ["PATIENT"],
    });
    cognito.refreshStore.set("rtk-pat-susp", "pat.susp@example.com");
    const suspRefresh = await router(
      apiEvent("POST", "/auth/refresh", { refreshToken: "rtk-pat-susp" })
    );
    expect(suspRefresh.statusCode).toBe(403);
    expect(JSON.parse(suspRefresh.body).error.details?.reason).toBe("ACCOUNT_SUSPENDED");
    expect(cognito.refreshStore.has("rtk-pat-susp")).toBe(false);

    // Pending doctor refresh attempt -> 403 DOCTOR_PENDING_APPROVAL
    await users.createUserProfile({
      userId: "doc-rf-pend",
      name: "Pending Doc",
      email: "doc.pend@example.com",
      role: "DOCTOR",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "PENDING_APPROVAL",
      doctorId: "doc-pend-rf",
    });
    cognito.seedConfirmedUser({
      sub: "doc-rf-pend",
      email: "doc.pend@example.com",
      name: "Pending Doc",
      groups: ["DOCTOR"],
      doctorId: "doc-pend-rf",
    });
    cognito.refreshStore.set("rtk-doc-pend", "doc.pend@example.com");
    const pendRefresh = await router(
      apiEvent("POST", "/auth/refresh", { refreshToken: "rtk-doc-pend" })
    );
    expect(pendRefresh.statusCode).toBe(403);
    expect(JSON.parse(pendRefresh.body).error.details?.reason).toBe(
      "DOCTOR_PENDING_APPROVAL"
    );
  });

  it("isolates login-otp cooldown from register-resend and maps Cognito/SES delivery errors cleanly", async () => {
    const regRes = await router(
      apiEvent("POST", "/auth/register", {
        name: "Unconfirmed User",
        email: "unconfirmed.flow@example.com",
      })
    );
    expect(regRes.statusCode).toBe(201);

    // Requesting login OTP while UNCONFIRMED returns uniform 200 without blocking /auth/register/resend
    const otpReq = await router(
      apiEvent("POST", "/auth/otp/request", { email: "unconfirmed.flow@example.com" })
    );
    expect(otpReq.statusCode).toBe(200);

    const resendRes = await router(
      apiEvent("POST", "/auth/register/resend", { email: "unconfirmed.flow@example.com" })
    );
    expect(resendRes.statusCode).toBe(200);

    // Sandbox rejection and Cognito rate limits map cleanly instead of opaque 500s
    const origSignUp = cognito.signUp.bind(cognito);
    cognito.signUp = async () => {
      throw Object.assign(
        new Error("Email address is not verified in SES sandbox."),
        { name: "InvalidParameterException" }
      );
    };
    const sandboxErr = await router(
      apiEvent("POST", "/auth/register", {
        name: "Sandbox Blocked",
        email: "sandbox.blocked@example.com",
      })
    );
    expect(sandboxErr.statusCode).toBe(400);
    expect(JSON.parse(sandboxErr.body).error.details?.reason).toBe("EMAIL_DELIVERY_FAILED");

    cognito.signUp = async () => {
      throw Object.assign(new Error("Attempt limit exceeded"), {
        name: "LimitExceededException",
      });
    };
    const rateErr = await router(
      apiEvent("POST", "/auth/register", {
        name: "Limit Exceeded",
        email: "limit.exceeded@example.com",
      })
    );
    expect(rateErr.statusCode).toBe(429);
    expect(JSON.parse(rateErr.body).error.code).toBe("TOO_MANY_REQUESTS");

    cognito.signUp = origSignUp;
  });

  it("authenticates ADMIN via CUSTOM_AUTH OTP and rejects invalid or reused ADMIN OTPs", async () => {
    await users.createUserProfile({
      userId: "sub-admin-otp",
      name: "Clinic Admin",
      email: "admin.otp@example.com",
      role: "ADMIN",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    cognito.seedConfirmedUser({
      sub: "sub-admin-otp",
      email: "admin.otp@example.com",
      name: "Clinic Admin",
      groups: ["ADMIN"],
    });

    const otpReq = await router(
      apiEvent("POST", "/auth/otp/request", { email: "admin.otp@example.com" })
    );
    expect(otpReq.statusCode).toBe(200);
    const { challengeId } = JSON.parse(otpReq.body);

    // Wrong OTP must fail
    const badVerify = await router(
      apiEvent("POST", "/auth/otp/verify", {
        challengeId,
        email: "admin.otp@example.com",
        otp: "000000",
      })
    );
    expect(badVerify.statusCode).toBe(401);

    // Valid OTP succeeds & grants ADMIN /me access
    const validOtp = cognito.emailProvider.extractLatestOtp("admin.otp@example.com")!;
    const okVerify = await router(
      apiEvent("POST", "/auth/otp/verify", {
        challengeId,
        email: "admin.otp@example.com",
        otp: validOtp,
      })
    );
    expect(okVerify.statusCode).toBe(200);
    const tokens = JSON.parse(okVerify.body);
    expect(tokens.user.role).toBe("ADMIN");

    const meRes = await router(
      apiEvent("GET", "/me", undefined, {
        Authorization: `Bearer ${tokens.accessToken}`,
      })
    );
    expect(meRes.statusCode).toBe(200);
    expect(JSON.parse(meRes.body).role).toBe("ADMIN");

    // Reusing the same OTP challenge fails closed
    const replayRes = await router(
      apiEvent("POST", "/auth/otp/verify", {
        challengeId,
        email: "admin.otp@example.com",
        otp: validOtp,
      })
    );
    expect(replayRes.statusCode).toBe(401);
  });
});
