import type { APIGatewayProxyEvent } from "aws-lambda";
import { beforeEach, describe, expect, it } from "vitest";
import { createAdminRoutes } from "../../../backend/src/handlers/adminRoutes.js";
import { createApiRouter } from "../../../backend/src/middleware/http.js";
import type { JwtVerifier } from "../../../backend/src/middleware/auth.js";
import { AppointmentRepository } from "../../../backend/src/repositories/appointmentRepository.js";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import { AdminService } from "../../../backend/src/services/adminService.js";
import type { AuthenticatedUser } from "../../../backend/src/types/common.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";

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
  let clockEpoch: number;
  let adminService: AdminService;
  let router: ReturnType<typeof createApiRouter>;

  beforeEach(() => {
    db = new InMemoryDynamoDbAdapter();
    const doctors = new DoctorRepository(db);
    appointments = new AppointmentRepository(db, doctors);
    audit = new AuditRepository(db);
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
