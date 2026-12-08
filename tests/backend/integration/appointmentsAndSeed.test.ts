import type { APIGatewayProxyEvent } from "aws-lambda";
import { beforeEach, describe, expect, it } from "vitest";
import { createAppointmentRoutes } from "../../../backend/src/handlers/appointmentRoutes.js";
import { createDoctorRoutes } from "../../../backend/src/handlers/doctorRoutes.js";
import { createApiRouter } from "../../../backend/src/middleware/http.js";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import { AppointmentRepository } from "../../../backend/src/repositories/appointmentRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import { IdempotencyService } from "../../../backend/src/repositories/idempotencyRepository.js";
import { seedAppointmentsDataset } from "../../../backend/src/repositories/seedAppointments.js";
import { UserRepository } from "../../../backend/src/repositories/userRepository.js";
import { AppointmentService } from "../../../backend/src/services/appointmentService.js";
import { DoctorService } from "../../../backend/src/services/doctorService.js";
import { AppError } from "../../../backend/src/types/common.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";
import { LocalCognitoTestHarness } from "../helpers/mockCognitoAndEmail.js";

const TEST_HMAC_SECRET = "local-test-only-hmac-secret-at-least-32-bytes";

function makeReq(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  token: string,
  body?: unknown,
  query: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
): APIGatewayProxyEvent {
  return {
    body: body === undefined ? null : JSON.stringify(body),
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    multiValueHeaders: {},
    httpMethod: method,
    isBase64Encoded: false,
    path,
    pathParameters: null,
    queryStringParameters: Object.keys(query).length ? query : null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: path,
    requestContext: {
      accountId: "123",
      apiId: "api",
      authorizer: null,
      httpMethod: method,
      identity: { sourceIp: "198.51.100.33" } as APIGatewayProxyEvent["requestContext"]["identity"],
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

class InterleavingAppointmentDb extends InMemoryDynamoDbAdapter {
  override async transactWrite(
    operations: Parameters<InMemoryDynamoDbAdapter["transactWrite"]>[0]
  ): Promise<void> {
    await new Promise((r) => setTimeout(r, 5));
    return super.transactWrite(operations);
  }
}

describe("Appointments CRUD, Concurrency, RBAC & 1,050-Record Seed Integration", () => {
  let db: InterleavingAppointmentDb;
  let cognito: LocalCognitoTestHarness;
  let users: UserRepository;
  let doctors: DoctorRepository;
  let appointments: AppointmentRepository;
  let appointmentService: AppointmentService;
  let router: ReturnType<typeof createApiRouter>;
  let clockEpoch: number;

  let doc1Id: string;
  let doc2Id: string;

  beforeEach(async () => {
    db = new InterleavingAppointmentDb();
    cognito = new LocalCognitoTestHarness(TEST_HMAC_SECRET);
    users = new UserRepository(db);
    doctors = new DoctorRepository(db);
    const audit = new AuditRepository(db);
    const idempotency = new IdempotencyService(db);
    appointments = new AppointmentRepository(db, doctors);
    clockEpoch = Math.floor(Date.UTC(2026, 11, 10, 3, 30, 0) / 1000); // 2026-12-10 09:00 IST

    const doctorService = new DoctorService({
      doctors,
      users,
      cognito,
      audit,
      nowSeconds: () => clockEpoch,
    });
    appointmentService = new AppointmentService({
      appointments,
      doctors,
      doctorService,
      users,
      audit,
      idempotency,
      nowSeconds: () => clockEpoch,
    });

    router = createApiRouter({
      routes: [
        ...createDoctorRoutes(doctorService),
        ...createAppointmentRoutes(appointmentService),
      ],
      jwtVerifier: cognito,
      users,
      corsOrigin: "http://localhost:3000",
    });

    cognito.tokens.set("admin-tok", {
      sub: "admin-1",
      email: "admin@example.com",
      groups: ["ADMIN"],
    });
    await users.createUserProfile({
      userId: "admin-1",
      name: "Platform Admin",
      email: "admin@example.com",
      role: "ADMIN",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });

    for (const [sub, name, email, tok] of [
      ["pat-1", "Asha Patient", "pat1@example.com", "pat1-tok"],
      ["pat-2", "Vikram Patient", "pat2@example.com", "pat2-tok"],
    ] as const) {
      await users.createUserProfile({
        userId: sub,
        name,
        email,
        role: "PATIENT",
        status: "CONFIRMED",
        emailVerified: true,
        approvalStatus: "ACTIVE",
      });
      cognito.tokens.set(tok, { sub, email, groups: ["PATIENT"] });
    }

    const d1 = JSON.parse(
      (
        await router(
          makeReq("POST", "/admin/doctors", "admin-tok", {
            name: "Dr. Rao",
            email: "rao@clinic.example.com",
            specialty: "Cardiology",
            qualifications: "MD",
            experienceYears: 10,
            consultationFeeInr: 800,
          })
        )
      ).body
    ).doctor;
    const d2 = JSON.parse(
      (
        await router(
          makeReq("POST", "/admin/doctors", "admin-tok", {
            name: "Dr. Mehta",
            email: "mehta@clinic.example.com",
            specialty: "Dermatology",
            qualifications: "MD",
            experienceYears: 8,
            consultationFeeInr: 600,
          })
        )
      ).body
    ).doctor;
    await router(
      makeReq("PATCH", `/admin/doctors/${d1.doctorId}/approval`, "admin-tok", {
        approvalStatus: "APPROVED",
      })
    );
    await router(
      makeReq("PATCH", `/admin/doctors/${d2.doctorId}/approval`, "admin-tok", {
        approvalStatus: "APPROVED",
      })
    );

    doc1Id = d1.doctorId;
    doc2Id = d2.doctorId;
    cognito.tokens.set("doc1-tok", {
      sub: d1.userId,
      email: d1.email,
      groups: ["DOCTOR"],
      doctorId: doc1Id,
    });
    cognito.tokens.set("doc2-tok", {
      sub: d2.userId,
      email: d2.email,
      groups: ["DOCTOR"],
      doctorId: doc2Id,
    });

    await router(
      makeReq("POST", "/doctor/slots", "doc1-tok", {
        date: "2026-12-12",
        startTime: "10:00",
        endTime: "10:30",
      })
    );
    await router(
      makeReq("POST", "/doctor/slots", "doc1-tok", {
        date: "2026-12-12",
        startTime: "11:00",
        endTime: "11:30",
      })
    );
  });

  it("prevents concurrent double-booking, supports Idempotency-Key retries, and isolates patient/doctor access", async () => {
    // Concurrent double-booking on same slot -> strictly 1 succeeds (201), 1 gets 409
    const [b1, b2] = await Promise.all([
      router(
        makeReq("POST", "/appointments", "pat1-tok", {
          doctorId: doc1Id,
          date: "2026-12-12",
          startTime: "10:00",
          reason: "Chest tightness check",
        })
      ),
      router(
        makeReq("POST", "/appointments", "pat2-tok", {
          doctorId: doc1Id,
          date: "2026-12-12",
          startTime: "10:00",
          reason: "Second concurrent patient",
        })
      ),
    ]);
    expect([b1.statusCode, b2.statusCode].sort()).toEqual([201, 409]);
    const winnerBody = b1.statusCode === 201 ? JSON.parse(b1.body) : JSON.parse(b2.body);
    const winnerPatTok = b1.statusCode === 201 ? "pat1-tok" : "pat2-tok";
    const loserPatTok = b1.statusCode === 201 ? "pat2-tok" : "pat1-tok";
    const apptId = winnerBody.appointment.appointmentId as string;

    // Cross-patient & cross-doctor access blocked (403)
    expect((await router(makeReq("GET", `/appointments/${apptId}`, loserPatTok))).statusCode).toBe(403);
    expect((await router(makeReq("GET", `/appointments/${apptId}`, "doc2-tok"))).statusCode).toBe(403);
    expect((await router(makeReq("GET", `/appointments/${apptId}`, doc1Id ? "doc1-tok" : ""))).statusCode).toBe(200);

    // Idempotent booking on second slot with Idempotency-Key
    const idemp1 = await router(
      makeReq(
        "POST",
        "/appointments",
        "pat1-tok",
        {
          doctorId: doc1Id,
          date: "2026-12-12",
          startTime: "11:00",
          reason: "Offline queued booking",
        },
        {},
        { "Idempotency-Key": "mobile-sync-0001" }
      )
    );
    const idemp2 = await router(
      makeReq(
        "POST",
        "/appointments",
        "pat1-tok",
        {
          doctorId: doc1Id,
          date: "2026-12-12",
          startTime: "11:00",
          reason: "Offline queued booking",
        },
        {},
        { "Idempotency-Key": "mobile-sync-0001" }
      )
    );
    expect(idemp1.statusCode).toBe(201);
    expect(idemp2.statusCode).toBe(201);
    expect(JSON.parse(idemp2.body).replayed).toBe(true);
    expect(JSON.parse(idemp2.body).appointment.appointmentId).toBe(
      JSON.parse(idemp1.body).appointment.appointmentId
    );
    expect(winnerPatTok).toBeTruthy();

    // Daily creation counter == 2 (not 3!)
    const daily = await db.get<{ bookedCount: number }>({
      PK: "STATS#DAILY",
      SK: "DATE#2026-12-12",
    });
    expect(daily?.bookedCount).toBe(2);
  });

  it("enforces conditional status transitions, concurrent confirm-vs-cancel, safe slot release, and immutable daily counts", async () => {
    const booked = JSON.parse(
      (
        await router(
          makeReq("POST", "/appointments", "pat1-tok", {
            doctorId: doc1Id,
            date: "2026-12-12",
            startTime: "10:00",
            reason: "Follow-up consultation",
          })
        )
      ).body
    ).appointment;
    const apptId = booked.appointmentId as string;

    // Unassigned doctor cannot confirm/reject (403); patient cannot confirm (403)
    expect(
      (
        await router(
          makeReq("PATCH", `/appointments/${apptId}/status`, "doc2-tok", {
            status: "CONFIRMED",
          })
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await router(
          makeReq("PATCH", `/appointments/${apptId}/status`, "pat1-tok", {
            status: "CONFIRMED",
          })
        )
      ).statusCode
    ).toBe(403);

    // Concurrent confirm vs cancel -> strictly 1 wins (200), 1 gets 409
    const [c1, c2] = await Promise.all([
      router(
        makeReq("PATCH", `/appointments/${apptId}/status`, "doc1-tok", {
          status: "CONFIRMED",
        })
      ),
      router(
        makeReq("PATCH", `/appointments/${apptId}/status`, "pat1-tok", {
          status: "CANCELLED",
        })
      ),
    ]);
    expect([c1.statusCode, c2.statusCode].sort()).toEqual([200, 409]);

    // Check slot & daily counter integrity
    const daily = await db.get<{ bookedCount: number }>({
      PK: "STATS#DAILY",
      SK: "DATE#2026-12-12",
    });
    expect(daily?.bookedCount).toBe(1); // Daily creation count never changes on transition!

    if (c1.statusCode === 200) {
      // Doctor completes confirmed appointment; completed cannot be cancelled (409)
      const compRes = await router(
        makeReq("PATCH", `/appointments/${apptId}/status`, "doc1-tok", {
          status: "COMPLETED",
        })
      );
      expect(compRes.statusCode).toBe(200);
      const invalidCancel = await router(
        makeReq("PATCH", `/appointments/${apptId}/status`, "admin-tok", {
          status: "CANCELLED",
        })
      );
      expect(invalidCancel.statusCode).toBe(409);
    }

    // Book slot 11:00, reject it -> slot released -> new patient books 11:00 -> old appt cannot release new appt's slot
    const b1 = JSON.parse(
      (
        await router(
          makeReq("POST", "/appointments", "pat1-tok", {
            doctorId: doc1Id,
            date: "2026-12-12",
            startTime: "11:00",
            reason: "Slot release test",
          })
        )
      ).body
    ).appointment;

    const rej = await router(
      makeReq("PATCH", `/appointments/${b1.appointmentId}/status`, "doc1-tok", {
        status: "REJECTED",
        reason: "Emergency surgery",
      })
    );
    expect(rej.statusCode).toBe(200);
    expect((await doctors.getSlot(doc1Id, "2026-12-12", "11:00"))?.status).toBe("AVAILABLE");

    // Re-book 11:00 by pat2, then pat2 deletes PENDING via DELETE /appointments/:id
    const b2 = JSON.parse(
      (
        await router(
          makeReq("POST", "/appointments", "pat2-tok", {
            doctorId: doc1Id,
            date: "2026-12-12",
            startTime: "11:00",
            reason: "Rebooked slot",
          })
        )
      ).body
    ).appointment;
    expect(b2.status).toBe("PENDING");

    // Even if an attacker forces an old appointment status transition call, slot belongs to b2 so b2's slot remains BOOKED
    const badRetry = await router(
      makeReq("PATCH", `/appointments/${b1.appointmentId}/status`, "admin-tok", {
        status: "CANCELLED",
      })
    );
    expect(badRetry.statusCode).toBe(409);
    const slotNow = await doctors.getSlot(doc1Id, "2026-12-12", "11:00");
    expect(slotNow?.status).toBe("BOOKED");
    expect(slotNow?.appointmentId).toBe(b2.appointmentId);

    const delOk = await router(
      makeReq("DELETE", `/appointments/${b2.appointmentId}`, "pat2-tok")
    );
    expect(delOk.statusCode).toBe(200);
    expect((await doctors.getSlot(doc1Id, "2026-12-12", "11:00"))?.status).toBe("AVAILABLE");
  });

  it("seeds 1,050 deterministic records idempotently and supports cursor pagination, filtering, and search", async () => {
    const firstSeed = await seedAppointmentsDataset(db, appointments, { count: 1050 });
    expect(firstSeed.insertedCount).toBe(1050);
    expect(firstSeed.skippedDuplicateCount).toBe(0);

    const totalDailyBefore = Object.values(firstSeed.dailyCountsAdded).reduce(
      (a, b) => a + b,
      0
    );
    expect(totalDailyBefore).toBe(1050);

    // Rerunning seed leaves all counts unchanged (0 inserted, 1050 skipped)
    const secondSeed = await seedAppointmentsDataset(db, appointments, { count: 1050 });
    expect(secondSeed.insertedCount).toBe(0);
    expect(secondSeed.skippedDuplicateCount).toBe(1050);
    expect(secondSeed.dailyCountsAdded).toEqual({});
    expect(secondSeed.statusCountsAdded).toEqual({});

    const pendingStat = await db.get<{ count: number }>({
      PK: "STATS#STATUS",
      SK: "STATUS#PENDING",
    });
    expect(pendingStat?.count).toBe(210); // 1050 / 5 statuses = 210 each

    // Non-duplicate transaction failures fail loudly instead of being swallowed
    const failingDb = {
      ...db,
      put: db.put.bind(db),
      transactWrite: async () => {
        throw new AppError(500, "INTERNAL_ERROR", "ThrottlingException");
      },
    } as unknown as InMemoryDynamoDbAdapter;
    await expect(
      seedAppointmentsDataset(failingDb, appointments, { count: 1 })
    ).rejects.toThrow("ThrottlingException");

    // Admin global cursor pagination across pages without duplicates
    const seenIds = new Set<string>();
    let cursor: string | undefined;
    for (let p = 0; p < 5; p += 1) {
      const res = await router(
        makeReq("GET", "/appointments", "admin-tok", undefined, {
          limit: "50",
          ...(cursor ? { cursor } : {}),
        })
      );
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.items).toHaveLength(50);
      for (const item of body.items) {
        expect(seenIds.has(item.appointmentId)).toBe(false);
        seenIds.add(item.appointmentId);
      }
      cursor = body.nextCursor;
      expect(cursor).toBeDefined();
    }
    expect(seenIds.size).toBe(250);

    // Admin status-filtered query using dedicated APPT_STATUS#CONFIRMED index + date range
    const confirmedPage = await router(
      makeReq("GET", "/appointments", "admin-tok", undefined, {
        status: "CONFIRMED",
        from: "2026-12-10",
        to: "2026-12-15",
        limit: "30",
      })
    );
    expect(confirmedPage.statusCode).toBe(200);
    const confirmedBody = JSON.parse(confirmedPage.body);
    expect(confirmedBody.items).toHaveLength(30);
    expect(confirmedBody.items.every((i: { status: string }) => i.status === "CONFIRMED")).toBe(
      true
    );

    // Search + page-budget exhaustion test with maxPages=1
    const budgetTest = await appointmentService.listAppointments(
      { userId: "admin-1", email: "admin@example.com", role: "ADMIN", groups: ["ADMIN"] },
      { q: "appt-seed-0001", limit: "5" },
      { maxPages: 1 }
    );
    expect(budgetTest.pageBudgetExhausted).toBe(true);
    expect(budgetTest.hasMore).toBe(true);
    expect(budgetTest.nextCursor).toBeDefined();

    // Seeded Patient GSI2 and Doctor base-table scoped list pagination + date/status filter
    cognito.tokens.set("seed-pat1-tok", {
      sub: "pat-seed-01",
      email: "pat-seed-01@seed.example.com",
      groups: ["PATIENT"],
    });
    const patScoped = await router(
      makeReq("GET", "/appointments", "seed-pat1-tok", undefined, {
        limit: "10",
        from: "2026-12-10",
        to: "2026-12-23",
      })
    );
    expect(patScoped.statusCode).toBe(200);
    expect(JSON.parse(patScoped.body).items).toHaveLength(10);

    // Seeded Doctor base-table query (requires USER# & DOCTOR# APPROVED)
    await users.createUserProfile({
      userId: "user-doc-seed-01",
      name: "Dr. Seed Specialist 1",
      email: "doc-seed-01@seed.example.com",
      role: "DOCTOR",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "APPROVED",
      doctorId: "doc-seed-01",
    });
    cognito.tokens.set("seed-doc1-tok", {
      sub: "user-doc-seed-01",
      email: "doc-seed-01@seed.example.com",
      groups: ["DOCTOR"],
      doctorId: "doc-seed-01",
    });
    const docScoped = await router(
      makeReq("GET", "/appointments", "seed-doc1-tok", undefined, {
        status: "PENDING",
        from: "2026-12-10",
        to: "2026-12-20",
        limit: "15",
      })
    );
    expect(docScoped.statusCode).toBe(200);
    expect(JSON.parse(docScoped.body).items.length).toBeGreaterThanOrEqual(1);

    // SQLi / XSS rejected on search query
    expect(
      (
        await router(
          makeReq("GET", "/appointments", "admin-tok", undefined, {
            q: "<script>alert(1)</script>",
          })
        )
      ).statusCode
    ).toBe(400);
  }, 15_000);
});
