import type { APIGatewayProxyEvent } from "aws-lambda";
import { beforeEach, describe, expect, it } from "vitest";
import { createAdminRoutes } from "../../../backend/src/handlers/adminRoutes.js";
import { createAuthRoutes } from "../../../backend/src/handlers/authRoutes.js";
import { createApiRouter } from "../../../backend/src/middleware/http.js";
import type { JwtVerifier } from "../../../backend/src/middleware/auth.js";
import { RateLimiter } from "../../../backend/src/middleware/rateLimit.js";
import { AppointmentRepository } from "../../../backend/src/repositories/appointmentRepository.js";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import { UserRepository } from "../../../backend/src/repositories/userRepository.js";
import { AdminService } from "../../../backend/src/services/adminService.js";
import { AuthService } from "../../../backend/src/services/authService.js";
import type { AuthenticatedUser } from "../../../backend/src/types/common.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";
import { LocalCognitoTestHarness } from "../helpers/mockCognitoAndEmail.js";

const adminCaller: AuthenticatedUser = {
  userId: "usr_admin_1",
  email: "admin@example.com",
  role: "ADMIN",
  groups: ["ADMIN"],
};

const patientCaller: AuthenticatedUser = {
  userId: "usr_patient_1",
  email: "patient@example.com",
  role: "PATIENT",
  groups: ["PATIENT"],
};

const doctorCaller: AuthenticatedUser = {
  userId: "usr_doctor_1",
  email: "doctor@example.com",
  role: "DOCTOR",
  groups: ["DOCTOR"],
  doctorId: "doc_1",
};

const TOKENS = new Map<string, AuthenticatedUser>([
  ["tok-admin", adminCaller],
  ["tok-patient", patientCaller],
  ["tok-doctor", doctorCaller],
]);

const testVerifier: JwtVerifier = {
  async verify(token: string) {
    const user = TOKENS.get(token);
    if (!user) throw new Error("Unauthorized");
    return {
      sub: user.userId,
      email: user.email,
      "cognito:groups": user.groups,
      ...(user.doctorId ? { "custom:doctorId": user.doctorId } : {}),
    };
  },
};

function makeEvent(params: {
  path: string;
  token?: string;
  query?: Record<string, string>;
}): APIGatewayProxyEvent {
  return {
    httpMethod: "GET",
    path: params.path,
    resource: params.path,
    headers: {
      Origin: "http://localhost:3000",
      ...(params.token ? { Authorization: `Bearer ${params.token}` } : {}),
    },
    multiValueHeaders: {},
    queryStringParameters: params.query ?? null,
    multiValueQueryStringParameters: null,
    pathParameters: null,
    stageVariables: null,
    body: null,
    isBase64Encoded: false,
    requestContext: {
      accountId: "123456789012",
      apiId: "test",
      protocol: "HTTP/1.1",
      httpMethod: "GET",
      path: params.path,
      stage: "test",
      requestId: "req_admin_test_1",
      requestTimeEpoch: Date.now(),
      resourceId: "res",
      resourcePath: params.path,
      identity: { sourceIp: "203.0.113.10" } as never,
      authorizer: null,
    },
  };
}

describe("AdminService & Admin Routes Unit Tests", () => {
  let db: InMemoryDynamoDbAdapter;
  let appointments: AppointmentRepository;
  let audit: AuditRepository;
  let users: UserRepository;
  let clockEpoch: number;
  let adminService: AdminService;
  let router: ReturnType<typeof createApiRouter>;

  beforeEach(async () => {
    db = new InMemoryDynamoDbAdapter();
    const doctors = new DoctorRepository(db);
    appointments = new AppointmentRepository(db, doctors);
    audit = new AuditRepository(db);
    users = new UserRepository(db);
    for (const caller of [
      { ...adminCaller, approvalStatus: "ACTIVE" as const },
      { ...patientCaller, approvalStatus: "ACTIVE" as const },
      { ...doctorCaller, approvalStatus: "APPROVED" as const },
    ]) {
      await users.createUserProfile({
        userId: caller.userId,
        name: caller.userId,
        email: caller.email,
        role: caller.role,
        status: "CONFIRMED",
        emailVerified: true,
        approvalStatus: caller.approvalStatus,
        ...(caller.doctorId ? { doctorId: caller.doctorId } : {}),
      });
    }
    // 2026-12-09T20:00:00Z == 2026-12-10 01:30:00 IST (cross-day IST boundary!)
    clockEpoch = Math.floor(new Date("2026-12-09T20:00:00Z").getTime() / 1000);
    adminService = new AdminService({
      appointments,
      audit,
      nowSeconds: () => clockEpoch,
    });
    router = createApiRouter({
      routes: createAdminRoutes(adminService),
      jwtVerifier: testVerifier,
      users,
      corsOrigin: "http://localhost:3000",
    });
  });

  it("enforces authentication (401) and ADMIN RBAC (403) on charts and audit routes", async () => {
    expect(
      (await router(makeEvent({ path: "/admin/dashboard/charts" }))).statusCode
    ).toBe(401);
    expect(
      (await router(makeEvent({ path: "/admin/audit-logs" }))).statusCode
    ).toBe(401);

    for (const nonAdminTok of ["tok-patient", "tok-doctor"]) {
      expect(
        (
          await router(
            makeEvent({ path: "/admin/dashboard/charts", token: nonAdminTok })
          )
        ).statusCode
      ).toBe(403);
      expect(
        (await router(makeEvent({ path: "/admin/audit-logs", token: nonAdminTok })))
          .statusCode
      ).toBe(403);
    }

    // Also verify missing user guard directly on handler route definitions
    const routes = createAdminRoutes(adminService);
    await expect(
      routes[0]!.handler({
        event: makeEvent({ path: "/admin/dashboard/charts" }),
        requestId: "r1",
        params: {},
        query: {},
      })
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      routes[1]!.handler({
        event: makeEvent({ path: "/admin/audit-logs" }),
        requestId: "r2",
        params: {},
        query: {},
      })
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it("returns zero-filled IST chart data when counters are missing or empty", async () => {
    const res = await router(
      makeEvent({ path: "/admin/dashboard/charts", token: "tok-admin" })
    );
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      timezone: "Asia/Kolkata",
      days: 14,
      startDate: "2026-11-27",
      endDate: "2026-12-10",
      totalBookedInRange: 0,
      totalUpcomingBookedInRange: 0,
      totalStatusAppointments: 0,
      statusCounts: {
        PENDING: 0,
        CONFIRMED: 0,
        REJECTED: 0,
        CANCELLED: 0,
        COMPLETED: 0,
      },
    });
    expect(body.dailyCounts).toHaveLength(14);
    expect(body.upcomingDailyCounts).toHaveLength(14);
  });

  it("aggregates STATS#DAILY and STATS#STATUS across exact IST date boundaries and clamps negative counters", async () => {
    await db.put({
      item: { PK: "STATS#DAILY", SK: "DATE#2026-12-03", bookedCount: 99 }, // outside 7d window (starts 2026-12-04)
    });
    await db.put({
      item: { PK: "STATS#DAILY", SK: "DATE#2026-12-04", bookedCount: 3 },
    });
    await db.put({
      item: { PK: "STATS#DAILY", SK: "DATE#2026-12-10", bookedCount: 5 }, // IST "today" (UTC still Dec 9!)
    });
    await db.put({
      item: { PK: "STATS#DAILY", SK: "DATE#2026-12-12", bookedCount: 8 }, // upcoming booked slot
    });
    await db.put({
      item: { PK: "STATS#STATUS", SK: "STATUS#PENDING", count: 4 },
    });
    await db.put({
      item: { PK: "STATS#STATUS", SK: "STATUS#CONFIRMED", count: 9 },
    });
    await db.put({
      item: { PK: "STATS#STATUS", SK: "STATUS#CANCELLED", count: -2 }, // clamped defensively to 0
    });

    const res = await router(
      makeEvent({
        path: "/admin/dashboard/charts",
        token: "tok-admin",
        query: { days: "7" },
      })
    );
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.startDate).toBe("2026-12-04");
    expect(body.endDate).toBe("2026-12-10");
    expect(body.totalBookedInRange).toBe(8); // 3 + 5 (excludes Dec 3 and Dec 12)
    expect(body.totalUpcomingBookedInRange).toBe(8); // Dec 12 in upcoming window [Dec 11..Dec 17]
    expect(body.dailyCounts.find((d: { date: string }) => d.date === "2026-12-10")?.bookedCount).toBe(5);
    expect(
      body.upcomingDailyCounts.find((d: { date: string }) => d.date === "2026-12-12")?.bookedCount
    ).toBe(8);
    expect(body.statusCounts).toEqual({
      PENDING: 4,
      CONFIRMED: 9,
      REJECTED: 0,
      CANCELLED: 0,
      COMPLETED: 0,
    });
    expect(body.totalStatusAppointments).toBe(13);
  });

  it("rejects invalid query parameters on charts and audit endpoints with 400", async () => {
    for (const badQuery of [
      { days: "0" },
      { days: "-3" },
      { days: "91" },
      { days: "14.5" },
      { days: "not-a-number" },
      { days: "7", extra: "1" },
    ]) {
      const res = await router(
        makeEvent({
          path: "/admin/dashboard/charts",
          token: "tok-admin",
          query: badQuery,
        })
      );
      expect(res.statusCode).toBe(400);
    }

    for (const badAuditQuery of [
      { date: "2026-02-30" },
      { date: "12-10-2026" },
      { limit: "0" },
      { limit: "51" },
      { actorId: "usr_1", entityId: "appt_1" },
      { date: "2026-12-09", actorId: "usr_1" },
      { actorId: "<script>alert(1)</script>" },
      { entityId: "1' OR '1'='1" },
      { cursor: "invalid-not-base64url-json" },
      { unknownParam: "x" },
    ]) {
      const res = await router(
        makeEvent({
          path: "/admin/audit-logs",
          token: "tok-admin",
          query: badAuditQuery,
        })
      );
      expect(res.statusCode).toBe(400);
    }
  });

  it("supports date, actor, and entity filters with cursor pagination and strict redaction", async () => {
    const baseIso = "2026-12-09T19:00:00.000Z";
    await audit.record({
      actorId: "usr_p1",
      actorRole: "PATIENT",
      action: "LOGIN_OTP_SUCCEEDED",
      entityType: "USER",
      entityId: "usr_p1",
      after: { otp: "123456", accessToken: "secret-access", safeNote: "ok" },
      requestId: "r1",
      now: new Date(baseIso),
    });
    await audit.record({
      actorId: "usr_doc_1",
      actorRole: "DOCTOR",
      action: "PRESCRIPTION_CREATED",
      entityType: "PRESCRIPTION",
      entityId: "rx_1",
      after: {
        medicines: [{ name: "DrugA" }],
        diagnosisSummary: "Private diagnosis",
        version: 1,
      },
      requestId: "r2",
      now: new Date("2026-12-09T19:01:00.000Z"),
    });
    // Raw legacy unredacted record directly in DB -> service must still redact defensively!
    await db.put({
      item: {
        PK: "AUDIT#2026-12-09",
        SK: "TS#2026-12-09T19:02:00.000Z#aud-raw",
        GSI1PK: "AUDIT#ACTOR#usr_p1",
        GSI1SK: "TS#2026-12-09T19:02:00.000Z#aud-raw",
        GSI2PK: "AUDIT#ENTITY#appt_99",
        GSI2SK: "TS#2026-12-09T19:02:00.000Z#aud-raw",
        entityKind: "AUDIT_LOG",
        auditId: "aud-raw",
        actorId: "usr_p1",
        actorRole: "PATIENT",
        action: "PAYMENT_VERIFY",
        entityType: "PAYMENT",
        entityId: "appt_99",
        before: { signature: "raw_sig_leak", signedUrl: "https://s3.example/raw" },
        after: { razorpayKeySecret: "rzp_raw_secret", status: "PAID" },
        requestId: "r3",
        createdAt: "2026-12-09T19:02:00.000Z",
      },
    });

    // Paginate by default date (UTC 2026-12-09 from clockEpoch 2026-12-09T20:00:00Z), limit=2
    const page1Res = await router(
      makeEvent({
        path: "/admin/audit-logs",
        token: "tok-admin",
        query: { limit: "2" },
      })
    );
    expect(page1Res.statusCode).toBe(200);
    const page1 = JSON.parse(page1Res.body);
    expect(page1.items).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    // Verify internal DynamoDB keys stripped & sensitive fields redacted
    expect(page1.items[0].PK).toBeUndefined();
    expect(page1.items[0].GSI1PK).toBeUndefined();
    expect(page1.items[0].before).toEqual({
      signature: "[REDACTED]",
      signedUrl: "[REDACTED]",
    });
    expect(page1.items[0].after).toEqual({
      razorpayKeySecret: "[REDACTED]",
      status: "PAID",
    });
    expect(page1.items[1].after).toEqual({
      medicines: "[REDACTED]",
      diagnosisSummary: "[REDACTED]",
      version: 1,
    });

    const page2Res = await router(
      makeEvent({
        path: "/admin/audit-logs",
        token: "tok-admin",
        query: { limit: "2", cursor: page1.nextCursor },
      })
    );
    expect(page2Res.statusCode).toBe(200);
    const page2 = JSON.parse(page2Res.body);
    expect(page2.items).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
    expect(page2.items[0].after).toEqual({
      otp: "[REDACTED]",
      accessToken: "[REDACTED]",
      safeNote: "ok",
    });

    // Filter by actorId
    const actorRes = await router(
      makeEvent({
        path: "/admin/audit-logs",
        token: "tok-admin",
        query: { actorId: "usr_p1" },
      })
    );
    expect(actorRes.statusCode).toBe(200);
    expect(JSON.parse(actorRes.body).items).toHaveLength(2);

    // Filter by entityId
    const entityRes = await router(
      makeEvent({
        path: "/admin/audit-logs",
        token: "tok-admin",
        query: { entityId: "rx_1" },
      })
    );
    expect(entityRes.statusCode).toBe(200);
    expect(JSON.parse(entityRes.body).items).toHaveLength(1);
    expect(JSON.parse(entityRes.body).items[0].action).toBe("PRESCRIPTION_CREATED");
  });
});

function makeJsonEvent(params: {
  method: "GET" | "POST" | "PATCH";
  path: string;
  token?: string;
  body?: unknown;
  query?: Record<string, string>;
}): APIGatewayProxyEvent {
  return {
    ...makeEvent({ path: params.path, token: params.token, query: params.query }),
    httpMethod: params.method,
    body: params.body === undefined ? null : JSON.stringify(params.body),
    requestContext: {
      ...makeEvent({ path: params.path }).requestContext,
      httpMethod: params.method,
    },
  };
}

describe("Admin Governance — User Accounts, Roles & System Config RBAC", () => {
  it("manages user accounts, enforces role promotion invariants & self-lockout protection, and gates registration via system config", async () => {
    const db = new InMemoryDynamoDbAdapter();
    const doctors = new DoctorRepository(db);
    const appointments = new AppointmentRepository(db, doctors);
    const audit = new AuditRepository(db);
    const users = new UserRepository(db);
    const cognito = new LocalCognitoTestHarness(
      "local-test-only-hmac-secret-at-least-32-bytes"
    );
    const rateLimiter = new RateLimiter(db);
    const clockEpoch = Math.floor(new Date("2026-12-10T10:00:00Z").getTime() / 1000);

    const adminService = new AdminService({
      appointments,
      audit,
      users,
      doctors,
      cognito,
      nowSeconds: () => clockEpoch,
    });
    const authService = new AuthService({
      users,
      doctors,
      cognito,
      audit,
      rateLimiter,
      jwtVerifier: testVerifier,
      sessionEncryptionKey: "test-session-encryption-secret-min-32b",
      nowSeconds: () => clockEpoch,
    });
    const router = createApiRouter({
      routes: [...createAdminRoutes(adminService), ...createAuthRoutes(authService)],
      jwtVerifier: testVerifier,
      users,
      corsOrigin: "http://localhost:3000",
    });

    await users.createUserProfile({
      userId: "usr_admin_1",
      name: "Platform Admin",
      email: "admin@example.com",
      role: "ADMIN",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    await users.createUserProfile({
      userId: "usr_patient_1",
      name: "Asha Patient",
      email: "patient@example.com",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    cognito.seedConfirmedUser({
      sub: "usr_patient_1",
      email: "patient@example.com",
      name: "Asha Patient",
      groups: ["PATIENT"],
    });

    // Non-admin roles strictly get 403 on all user & config governance routes
    for (const tok of ["tok-patient", "tok-doctor"]) {
      expect(
        (await router(makeJsonEvent({ method: "GET", path: "/admin/users", token: tok })))
          .statusCode
      ).toBe(403);
      expect(
        (
          await router(
            makeJsonEvent({
              method: "PATCH",
              path: "/admin/users/usr_patient_1/status",
              token: tok,
              body: { approvalStatus: "SUSPENDED" },
            })
          )
        ).statusCode
      ).toBe(403);
      expect(
        (
          await router(
            makeJsonEvent({
              method: "PATCH",
              path: "/admin/users/usr_patient_1/role",
              token: tok,
              body: { role: "ADMIN" },
            })
          )
        ).statusCode
      ).toBe(403);
      expect(
        (await router(makeJsonEvent({ method: "GET", path: "/admin/config", token: tok })))
          .statusCode
      ).toBe(403);
    }

    // List & filter users
    const listAll = await router(
      makeJsonEvent({ method: "GET", path: "/admin/users", token: "tok-admin" })
    );
    expect(listAll.statusCode).toBe(200);
    expect(JSON.parse(listAll.body).items).toHaveLength(2);
    expect(JSON.parse(listAll.body).items[0].PK).toBeUndefined();

    // Prevent self-suspension & self-demotion
    expect(
      (
        await router(
          makeJsonEvent({
            method: "PATCH",
            path: "/admin/users/usr_admin_1/status",
            token: "tok-admin",
            body: { approvalStatus: "SUSPENDED" },
          })
        )
      ).statusCode
    ).toBe(409);
    expect(
      (
        await router(
          makeJsonEvent({
            method: "PATCH",
            path: "/admin/users/usr_admin_1/role",
            token: "tok-admin",
            body: { role: "PATIENT" },
          })
        )
      ).statusCode
    ).toBe(409);

    // Suspend & activate patient
    const suspendPat = await router(
      makeJsonEvent({
        method: "PATCH",
        path: "/admin/users/usr_patient_1/status",
        token: "tok-admin",
        body: { approvalStatus: "SUSPENDED", reason: "Policy review" },
      })
    );
    expect(suspendPat.statusCode).toBe(200);
    expect(JSON.parse(suspendPat.body).approvalStatus).toBe("SUSPENDED");

    const activatePat = await router(
      makeJsonEvent({
        method: "PATCH",
        path: "/admin/users/usr_patient_1/status",
        token: "tok-admin",
        body: { approvalStatus: "ACTIVE" },
      })
    );
    expect(activatePat.statusCode).toBe(200);
    expect(JSON.parse(activatePat.body).approvalStatus).toBe("ACTIVE");

    // Promote patient -> DOCTOR requires doctorProfile; succeeds when supplied
    const missingDocFields = await router(
      makeJsonEvent({
        method: "PATCH",
        path: "/admin/users/usr_patient_1/role",
        token: "tok-admin",
        body: { role: "DOCTOR" },
      })
    );
    expect(missingDocFields.statusCode).toBe(400);

    const promoteDoc = await router(
      makeJsonEvent({
        method: "PATCH",
        path: "/admin/users/usr_patient_1/role",
        token: "tok-admin",
        body: {
          role: "DOCTOR",
          doctorProfile: {
            specialty: "Dermatology",
            qualifications: "MBBS, DDVL",
            experienceYears: 6,
            consultationFeeInr: 650,
          },
        },
      })
    );
    expect(promoteDoc.statusCode).toBe(200);
    const promoted = JSON.parse(promoteDoc.body);
    expect(promoted.role).toBe("DOCTOR");
    expect(promoted.approvalStatus).toBe("APPROVED");
    expect(promoted.doctorId).toBeTruthy();
    expect(cognito.users.get("patient@example.com")?.groups).toContain("DOCTOR");

    // Demote back to PATIENT suspends doctor directory profile cleanly
    const demotePat = await router(
      makeJsonEvent({
        method: "PATCH",
        path: "/admin/users/usr_patient_1/role",
        token: "tok-admin",
        body: { role: "PATIENT" },
      })
    );
    expect(demotePat.statusCode).toBe(200);
    expect(JSON.parse(demotePat.body).role).toBe("PATIENT");
    const docRecord = await doctors.getDoctorById(promoted.doctorId);
    expect(docRecord?.approvalStatus).toBe("SUSPENDED");

    // System Config GET, PATCH (with CAS), and registration toggle enforcement
    const cfgGet = await router(
      makeJsonEvent({ method: "GET", path: "/admin/config", token: "tok-admin" })
    );
    expect(cfgGet.statusCode).toBe(200);
    expect(JSON.parse(cfgGet.body).version).toBe(0);

    const cfgPatch = await router(
      makeJsonEvent({
        method: "PATCH",
        path: "/admin/config",
        token: "tok-admin",
        body: {
          clinicName: "CarePortal Central",
          patientSelfRegistrationEnabled: false,
          doctorSelfRegistrationEnabled: false,
          defaultConsultationFeeInr: 800,
          maxSlotDurationMinutes: 45,
          maintenanceBanner: "Scheduled Sunday maintenance",
          expectedVersion: 0,
        },
      })
    );
    expect(cfgPatch.statusCode).toBe(200);
    expect(JSON.parse(cfgPatch.body).version).toBe(1);

    // Stale CAS version returns 409 CONFLICT
    expect(
      (
        await router(
          makeJsonEvent({
            method: "PATCH",
            path: "/admin/config",
            token: "tok-admin",
            body: {
              clinicName: "CarePortal Stale",
              patientSelfRegistrationEnabled: true,
              doctorSelfRegistrationEnabled: true,
              defaultConsultationFeeInr: 800,
              maxSlotDurationMinutes: 45,
              maintenanceBanner: "",
              expectedVersion: 0,
            },
          })
        )
      ).statusCode
    ).toBe(409);

    // Public registrations blocked when toggled off in system config
    const patRegBlocked = await router(
      makeJsonEvent({
        method: "POST",
        path: "/auth/register",
        body: { name: "New Patient", email: "newpat@example.com" },
      })
    );
    expect(patRegBlocked.statusCode).toBe(403);
    const docRegBlocked = await router(
      makeJsonEvent({
        method: "POST",
        path: "/auth/doctor/register",
        body: {
          name: "New Doc",
          email: "newdoc@example.com",
          specialty: "General Medicine",
          qualifications: "MBBS",
          experienceYears: 4,
          consultationFeeInr: 500,
        },
      })
    );
    expect(docRegBlocked.statusCode).toBe(403);
  });

  it("immediately rejects stale JWTs and revokes Cognito refresh tokens on role reassignment and user suspension", async () => {
    const db = new InMemoryDynamoDbAdapter();
    const doctors = new DoctorRepository(db);
    const appointments = new AppointmentRepository(db, doctors);
    const audit = new AuditRepository(db);
    const users = new UserRepository(db);
    const cognito = new LocalCognitoTestHarness(
      "local-test-only-hmac-secret-at-least-32-bytes"
    );
    const rateLimiter = new RateLimiter(db);
    let clockEpoch = Math.floor(new Date("2026-12-10T10:00:00Z").getTime() / 1000);

    const adminService = new AdminService({
      appointments,
      audit,
      users,
      doctors,
      cognito,
      nowSeconds: () => clockEpoch,
    });
    const authService = new AuthService({
      users,
      doctors,
      cognito,
      audit,
      rateLimiter,
      jwtVerifier: cognito,
      sessionEncryptionKey: "test-session-encryption-secret-min-32b",
      nowSeconds: () => clockEpoch,
    });
    const router = createApiRouter({
      routes: [...createAdminRoutes(adminService), ...createAuthRoutes(authService)],
      jwtVerifier: cognito,
      users,
      corsOrigin: "http://localhost:3000",
    });

    await users.createUserProfile({
      userId: "usr_admin_1",
      name: "Primary Admin",
      email: "admin1@example.com",
      role: "ADMIN",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    cognito.seedConfirmedUser({
      sub: "usr_admin_1",
      email: "admin1@example.com",
      name: "Primary Admin",
      groups: ["ADMIN"],
    });
    cognito.tokens.set("tok-admin-1", {
      sub: "usr_admin_1",
      email: "admin1@example.com",
      groups: ["ADMIN"],
    });

    await users.createUserProfile({
      userId: "usr_admin_2",
      name: "Secondary Admin",
      email: "admin2@example.com",
      role: "ADMIN",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    cognito.seedConfirmedUser({
      sub: "usr_admin_2",
      email: "admin2@example.com",
      name: "Secondary Admin",
      groups: ["ADMIN"],
    });

    await users.createUserProfile({
      userId: "usr_pat_2",
      name: "Patient Two",
      email: "pat2@example.com",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    cognito.seedConfirmedUser({
      sub: "usr_pat_2",
      email: "pat2@example.com",
      name: "Patient Two",
      groups: ["PATIENT"],
    });

    // Helper for OTP login against Cognito harness
    const loginOtp = async (email: string) => {
      const reqRes = await router(
        makeJsonEvent({ method: "POST", path: "/auth/otp/request", body: { email } })
      );
      expect(reqRes.statusCode).toBe(200);
      const { challengeId } = JSON.parse(reqRes.body) as { challengeId: string };
      const otp = cognito.emailProvider.extractLatestOtp(email)!;
      const verRes = await router(
        makeJsonEvent({
          method: "POST",
          path: "/auth/otp/verify",
          body: { challengeId, email, otp },
        })
      );
      expect(verRes.statusCode).toBe(200);
      return JSON.parse(verRes.body) as {
        accessToken: string;
        refreshToken: string;
        user: { role: string };
      };
    };

    const admin2Session = await loginOtp("admin2@example.com");
    const pat2Session = await loginOtp("pat2@example.com");

    // Admin2 currently succeeds on /admin/users and /me
    expect(
      (
        await router(
          makeJsonEvent({
            method: "GET",
            path: "/admin/users",
            token: admin2Session.accessToken,
          })
        )
      ).statusCode
    ).toBe(200);
    expect(
      (
        await router(
          makeJsonEvent({
            method: "GET",
            path: "/me",
            token: admin2Session.accessToken,
          })
        )
      ).statusCode
    ).toBe(200);

    // Primary Admin demotes Admin2 -> PATIENT
    const demoteRes = await router(
      makeJsonEvent({
        method: "PATCH",
        path: "/admin/users/usr_admin_2/role",
        token: "tok-admin-1",
        body: { role: "PATIENT" },
      })
    );
    expect(demoteRes.statusCode).toBe(200);

    // 1. Stale ADMIN JWT is immediately rejected on BOTH /admin/users and /me with 403 ROLE_CHANGED
    const staleAdminRouteRes = await router(
      makeJsonEvent({
        method: "GET",
        path: "/admin/users",
        token: admin2Session.accessToken,
      })
    );
    expect(staleAdminRouteRes.statusCode).toBe(403);
    expect(JSON.parse(staleAdminRouteRes.body).error.details?.reason).toBe("ROLE_CHANGED");

    const staleMeRes = await router(
      makeJsonEvent({
        method: "GET",
        path: "/me",
        token: admin2Session.accessToken,
      })
    );
    expect(staleMeRes.statusCode).toBe(403);
    expect(JSON.parse(staleMeRes.body).error.details?.reason).toBe("ROLE_CHANGED");

    // 2. Old refresh token was revoked via Cognito globalSignOut -> 401 on POST /auth/refresh
    const revokedRefreshRes = await router(
      makeJsonEvent({
        method: "POST",
        path: "/auth/refresh",
        body: { refreshToken: admin2Session.refreshToken },
      })
    );
    expect(revokedRefreshRes.statusCode).toBe(401);

    // 3. Even if Cognito group removal lags behind and a refresh token emits an ADMIN group claim,
    // AuthService.refreshSession validates DynamoDB USER# and blocks with 403 ROLE_CHANGED
    cognito.users.get("admin2@example.com")!.groups = ["ADMIN"];
    cognito.refreshStore.set("rtk-lagging-admin2", "admin2@example.com");
    const lagRefreshRes = await router(
      makeJsonEvent({
        method: "POST",
        path: "/auth/refresh",
        body: { refreshToken: "rtk-lagging-admin2" },
      })
    );
    expect(lagRefreshRes.statusCode).toBe(403);
    expect(JSON.parse(lagRefreshRes.body).error.details?.reason).toBe("ROLE_CHANGED");
    cognito.users.get("admin2@example.com")!.groups = ["PATIENT"];

    // 4. Fresh OTP sign-in works with reassigned PATIENT role and stays blocked from /admin/users
    clockEpoch += 65;
    const demotedFresh = await loginOtp("admin2@example.com");
    expect(demotedFresh.user.role).toBe("PATIENT");
    expect(
      (
        await router(
          makeJsonEvent({
            method: "GET",
            path: "/admin/users",
            token: demotedFresh.accessToken,
          })
        )
      ).statusCode
    ).toBe(403);

    // 5. Primary Admin suspends Patient Two -> stale token fails /me (403) and refresh token fails (401)
    const suspendRes = await router(
      makeJsonEvent({
        method: "PATCH",
        path: "/admin/users/usr_pat_2/status",
        token: "tok-admin-1",
        body: { approvalStatus: "SUSPENDED", reason: "Abuse review" },
      })
    );
    expect(suspendRes.statusCode).toBe(200);

    const patStaleMe = await router(
      makeJsonEvent({
        method: "GET",
        path: "/me",
        token: pat2Session.accessToken,
      })
    );
    expect(patStaleMe.statusCode).toBe(403);
    expect(JSON.parse(patStaleMe.body).error.details?.reason).toBe("ACCOUNT_SUSPENDED");

    const patRevokedRefresh = await router(
      makeJsonEvent({
        method: "POST",
        path: "/auth/refresh",
        body: { refreshToken: pat2Session.refreshToken },
      })
    );
    expect(patRevokedRefresh.statusCode).toBe(401);
  });
});
