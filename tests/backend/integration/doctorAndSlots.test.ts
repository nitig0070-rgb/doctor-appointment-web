import type { APIGatewayProxyEvent } from "aws-lambda";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDoctorRoutes } from "../../../backend/src/handlers/doctorRoutes.js";
import { createApiRouter } from "../../../backend/src/middleware/http.js";
import { AppointmentRepository } from "../../../backend/src/repositories/appointmentRepository.js";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import { UserRepository } from "../../../backend/src/repositories/userRepository.js";
import { DoctorService } from "../../../backend/src/services/doctorService.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";
import { LocalCognitoTestHarness } from "../helpers/mockCognitoAndEmail.js";

const TEST_HMAC_SECRET = "local-test-only-hmac-secret-at-least-32-bytes";

function makeReq(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  token: string,
  body?: unknown,
  query: Record<string, string> = {}
): APIGatewayProxyEvent {
  return {
    body: body === undefined ? null : JSON.stringify(body),
    headers: token ? { Authorization: `Bearer ${token}` } : {},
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
      identity: { sourceIp: "198.51.100.22" } as APIGatewayProxyEvent["requestContext"]["identity"],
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

/**
 * Wraps InMemoryDynamoDbAdapter with an optional microtask yield before transactWrite
 * so Promise.all calls truly interleave their read-before-write windows.
 */
class InterleavingDynamoAdapter extends InMemoryDynamoDbAdapter {
  public failNextTransact = false;

  override async transactWrite(
    operations: Parameters<InMemoryDynamoDbAdapter["transactWrite"]>[0]
  ): Promise<void> {
    await new Promise((r) => setTimeout(r, 5));
    if (this.failNextTransact) {
      this.failNextTransact = false;
      throw new Error("Simulated DynamoDB Transaction failure");
    }
    return super.transactWrite(operations);
  }
}

describe("Doctors, Admin Approval & Availability Slots Integration", () => {
  let db: InterleavingDynamoAdapter;
  let cognito: LocalCognitoTestHarness;
  let users: UserRepository;
  let doctors: DoctorRepository;
  let appointments: AppointmentRepository;
  let audit: AuditRepository;
  let doctorService: DoctorService;
  let router: ReturnType<typeof createApiRouter>;
  // Fixed IST clock: 2026-12-10 09:00 IST
  let clockEpoch: number;

  beforeEach(async () => {
    db = new InterleavingDynamoAdapter();
    cognito = new LocalCognitoTestHarness(TEST_HMAC_SECRET);
    users = new UserRepository(db);
    doctors = new DoctorRepository(db);
    appointments = new AppointmentRepository(db, doctors);
    audit = new AuditRepository(db);
    clockEpoch = Math.floor(Date.UTC(2026, 11, 10, 3, 30, 0) / 1000);

    doctorService = new DoctorService({
      doctors,
      users,
      cognito,
      audit,
      appointments,
      nowSeconds: () => clockEpoch,
    });

    router = createApiRouter({
      routes: createDoctorRoutes(doctorService),
      jwtVerifier: cognito,
      users,
      corsOrigin: "http://localhost:3000",
    });

    // Seed Admin + Patient tokens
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
    await users.createUserProfile({
      userId: "patient-1",
      name: "Pat One",
      email: "pat1@example.com",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    cognito.tokens.set("patient-tok", {
      sub: "patient-1",
      email: "pat1@example.com",
      groups: ["PATIENT"],
    });
  });

  it("enforces Admin-only doctor onboarding (default PENDING_APPROVAL), idempotency, and RBAC", async () => {
    const payload = {
      name: "Dr. Kavita Rao",
      email: "kavita@clinic.example.com",
      specialty: "Cardiology",
      qualifications: "MD, DM Cardiology",
      experienceYears: 11,
      consultationFeeInr: 800,
    };

    // Patient blocked from Admin endpoint
    const patAttempt = await router(
      makeReq("POST", "/admin/doctors", "patient-tok", payload)
    );
    expect(patAttempt.statusCode).toBe(403);

    // Admin creates doctor -> defaults to PENDING_APPROVAL
    const createRes = await router(
      makeReq("POST", "/admin/doctors", "admin-tok", payload)
    );
    expect(createRes.statusCode).toBe(201);
    const created = JSON.parse(createRes.body);
    expect(created.created).toBe(true);
    expect(created.doctor.approvalStatus).toBe("PENDING_APPROVAL");
    const docId = created.doctor.doctorId as string;
    const docUserId = created.doctor.userId as string;

    // Idempotent retry returns existing profile with 200 and created: false
    const retryRes = await router(
      makeReq("POST", "/admin/doctors", "admin-tok", payload)
    );
    expect(retryRes.statusCode).toBe(200);
    expect(JSON.parse(retryRes.body).created).toBe(false);
    expect(JSON.parse(retryRes.body).doctor.doctorId).toBe(docId);

    // Email belonging to PATIENT cannot be reused for doctor onboarding
    const conflictRes = await router(
      makeReq("POST", "/admin/doctors", "admin-tok", {
        ...payload,
        email: "pat1@example.com",
      })
    );
    expect(conflictRes.statusCode).toBe(409);

    // Unapproved doctor is hidden from patient GET /doctors and blocked from /doctor/slots
    const publicListBefore = await router(makeReq("GET", "/doctors", "patient-tok"));
    expect(JSON.parse(publicListBefore.body).items).toHaveLength(0);

    cognito.tokens.set("doc-tok", {
      sub: docUserId,
      email: "kavita@clinic.example.com",
      groups: ["DOCTOR"],
      doctorId: docId,
    });
    const unapprovedSlot = await router(
      makeReq("POST", "/doctor/slots", "doc-tok", {
        date: "2026-12-11",
        startTime: "10:00",
        endTime: "10:30",
      })
    );
    expect(unapprovedSlot.statusCode).toBe(403);

    // Doctor blocked from Admin approval endpoint
    const docApproveAttempt = await router(
      makeReq("PATCH", `/admin/doctors/${docId}/approval`, "doc-tok", {
        approvalStatus: "APPROVED",
      })
    );
    expect(docApproveAttempt.statusCode).toBe(403);

    // Admin approves doctor -> visible in GET /doctors & can manage own slots
    const approveRes = await router(
      makeReq("PATCH", `/admin/doctors/${docId}/approval`, "admin-tok", {
        approvalStatus: "APPROVED",
        reason: "Verified medical license",
      })
    );
    expect(approveRes.statusCode).toBe(200);
    expect(JSON.parse(approveRes.body).approvalStatus).toBe("APPROVED");

    const publicListAfter = await router(makeReq("GET", "/doctors", "patient-tok"));
    expect(JSON.parse(publicListAfter.body).items).toHaveLength(1);

    // Admin list shows doctors across statuses; patient blocked (403)
    const adminListPat = await router(makeReq("GET", "/admin/doctors", "patient-tok"));
    expect(adminListPat.statusCode).toBe(403);
    const adminListOk = await router(
      makeReq("GET", "/admin/doctors", "admin-tok", undefined, { status: "APPROVED" })
    );
    expect(adminListOk.statusCode).toBe(200);
    expect(JSON.parse(adminListOk.body).items).toHaveLength(1);

    // Doctor creates slot and patient fetches GET /doctors/:doctorId/slots?date=
    const slotCreated = await router(
      makeReq("POST", "/doctor/slots", "doc-tok", {
        date: "2026-12-11",
        startTime: "10:00",
        endTime: "10:30",
      })
    );
    expect(slotCreated.statusCode).toBe(201);

    const missingDate = await router(
      makeReq("GET", `/doctors/${docId}/slots`, "patient-tok")
    );
    expect(missingDate.statusCode).toBe(400);

    const slotsRes = await router(
      makeReq("GET", `/doctors/${docId}/slots`, "patient-tok", undefined, {
        date: "2026-12-11",
      })
    );
    expect(slotsRes.statusCode).toBe(200);
    expect(JSON.parse(slotsRes.body).slots).toHaveLength(1);
    expect(JSON.parse(slotsRes.body).timezone).toBe("Asia/Kolkata");
  });

  it("blocks cross-doctor slot management and prevents concurrent overlapping/duplicate slots via SCHEDULE_LOCK", async () => {
    // Create & approve two doctors
    const d1 = JSON.parse(
      (
        await router(
          makeReq("POST", "/admin/doctors", "admin-tok", {
            name: "Dr. One",
            email: "d1@clinic.example.com",
            specialty: "Dermatology",
            qualifications: "MBBS, MD",
            experienceYears: 5,
            consultationFeeInr: 500,
          })
        )
      ).body
    ).doctor;
    const d2 = JSON.parse(
      (
        await router(
          makeReq("POST", "/admin/doctors", "admin-tok", {
            name: "Dr. Two",
            email: "d2@clinic.example.com",
            specialty: "Neurology",
            qualifications: "DM",
            experienceYears: 9,
            consultationFeeInr: 1200,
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

    cognito.tokens.set("d1-tok", {
      sub: d1.userId,
      email: d1.email,
      groups: ["DOCTOR"],
      doctorId: d1.doctorId,
    });
    cognito.tokens.set("d2-tok", {
      sub: d2.userId,
      email: d2.email,
      groups: ["DOCTOR"],
      doctorId: d2.doctorId,
    });

    // Doctor 1 cannot create a slot specifying Doctor 2's doctorId
    const crossDoc = await router(
      makeReq("POST", "/doctor/slots", "d1-tok", {
        doctorId: d2.doctorId,
        date: "2026-12-11",
        startTime: "10:00",
        endTime: "10:30",
      })
    );
    expect(crossDoc.statusCode).toBe(403);

    // Concurrent overlapping slots (10:00-10:30 vs 10:15-10:45) -> strictly 1 succeeds, 1 fails 409
    const [ov1, ov2] = await Promise.all([
      router(
        makeReq("POST", "/doctor/slots", "d1-tok", {
          date: "2026-12-11",
          startTime: "10:00",
          endTime: "10:30",
        })
      ),
      router(
        makeReq("POST", "/doctor/slots", "d1-tok", {
          date: "2026-12-11",
          startTime: "10:15",
          endTime: "10:45",
        })
      ),
    ]);
    expect([ov1.statusCode, ov2.statusCode].sort()).toEqual([201, 409]);

    // Concurrent duplicate slots (11:00-11:30 twice) -> strictly 1 succeeds, 1 fails 409
    const [dup1, dup2] = await Promise.all([
      router(
        makeReq("POST", "/doctor/slots", "d1-tok", {
          date: "2026-12-11",
          startTime: "11:00",
          endTime: "11:30",
        })
      ),
      router(
        makeReq("POST", "/doctor/slots", "d1-tok", {
          date: "2026-12-11",
          startTime: "11:00",
          endTime: "11:30",
        })
      ),
    ]);
    expect([dup1.statusCode, dup2.statusCode].sort()).toEqual([201, 409]);

    // Concurrent non-overlapping slots (09:00-09:30 and 15:00-15:30) -> BOTH succeed via CAS retry
    const [nonOv1, nonOv2] = await Promise.all([
      router(
        makeReq("POST", "/doctor/slots", "d1-tok", {
          date: "2026-12-12",
          startTime: "09:00",
          endTime: "09:30",
        })
      ),
      router(
        makeReq("POST", "/doctor/slots", "d1-tok", {
          date: "2026-12-12",
          startTime: "15:00",
          endTime: "15:30",
        })
      ),
    ]);
    expect([nonOv1.statusCode, nonOv2.statusCode]).toEqual([201, 201]);

    // Concurrent booking race via reserveSlotAtomically -> strictly 1 wins, 1 gets 409
    const lockBeforeReserve = await doctors.getScheduleLock(d1.doctorId, "2026-12-12");
    const [r1, r2] = await Promise.allSettled([
      doctors.reserveSlotAtomically({
        doctorId: d1.doctorId,
        date: "2026-12-12",
        startTime: "09:00",
        appointmentId: "appt-race-1",
        expectedVersion: 1,
        nowIso: new Date(clockEpoch * 1000).toISOString(),
      }),
      doctors.reserveSlotAtomically({
        doctorId: d1.doctorId,
        date: "2026-12-12",
        startTime: "09:00",
        appointmentId: "appt-race-2",
        expectedVersion: 1,
        nowIso: new Date(clockEpoch * 1000).toISOString(),
      }),
    ]);
    const fulfilledCount = [r1, r2].filter((r) => r.status === "fulfilled").length;
    const rejectedCount = [r1, r2].filter((r) => r.status === "rejected").length;
    expect(fulfilledCount).toBe(1);
    expect(rejectedCount).toBe(1);
    const lockAfterReserve = await doctors.getScheduleLock(d1.doctorId, "2026-12-12");
    expect(lockAfterReserve!.scheduleVersion).toBe(lockBeforeReserve!.scheduleVersion + 1);

    // Deleting a BOOKED slot is rejected with 409
    const deleteBooked = await router(
      makeReq("DELETE", "/doctor/slots/2026-12-12/09:00", "d1-tok")
    );
    expect(deleteBooked.statusCode).toBe(409);

    // Releasing the slot restores AVAILABLE and allows deletion (advancing SCHEDULE_LOCK)
    const bookedSlot = await doctors.getSlot(d1.doctorId, "2026-12-12", "09:00");
    await doctors.releaseSlotAtomically({
      doctorId: d1.doctorId,
      date: "2026-12-12",
      startTime: "09:00",
      appointmentId: bookedSlot!.appointmentId!,
      expectedVersion: bookedSlot!.version,
      nowIso: new Date(clockEpoch * 1000).toISOString(),
    });
    const lockAfterRelease = await doctors.getScheduleLock(d1.doctorId, "2026-12-12");
    expect(lockAfterRelease!.scheduleVersion).toBe(lockAfterReserve!.scheduleVersion + 1);

    const deleteAvail = await router(
      makeReq("DELETE", "/doctor/slots/2026-12-12/09:00", "d1-tok")
    );
    expect(deleteAvail.statusCode).toBe(200);
    const lockAfterDelete = await doctors.getScheduleLock(d1.doctorId, "2026-12-12");
    expect(lockAfterDelete!.scheduleVersion).toBe(lockAfterRelease!.scheduleVersion + 1);
  });

  it("handles Cognito & DynamoDB partial failures safely with compensation and durable reconciliation", async () => {
    const doc = JSON.parse(
      (
        await router(
          makeReq("POST", "/admin/doctors", "admin-tok", {
            name: "Dr. FailSafe",
            email: "failsafe@clinic.example.com",
            specialty: "Orthopedics",
            qualifications: "MS Ortho",
            experienceYears: 7,
            consultationFeeInr: 700,
          })
        )
      ).body
    ).doctor;

    // Case 1: Cognito addUserToGroup fails -> DynamoDB remains PENDING_APPROVAL
    const addSpy = vi
      .spyOn(cognito, "addUserToGroup")
      .mockRejectedValue(new Error("Cognito transient outage"));
    const failApprove = await router(
      makeReq("PATCH", `/admin/doctors/${doc.doctorId}/approval`, "admin-tok", {
        approvalStatus: "APPROVED",
      })
    );
    expect(failApprove.statusCode).toBe(500);
    expect((await doctors.getDoctorById(doc.doctorId))?.approvalStatus).toBe(
      "PENDING_APPROVAL"
    );
    addSpy.mockRestore();

    // Case 2: Cognito succeeds, DynamoDB TransactWrite fails, AND Cognito compensation fails -> durable pending sync saved
    db.failNextTransact = true;
    const removeSpy = vi
      .spyOn(cognito, "removeUserFromGroup")
      .mockRejectedValue(new Error("Cognito remove timeout"));
    const compFail = await router(
      makeReq("PATCH", `/admin/doctors/${doc.doctorId}/approval`, "admin-tok", {
        approvalStatus: "APPROVED",
      })
    );
    expect(compFail.statusCode).toBe(500);
    // DynamoDB stays PENDING_APPROVAL (still blocks doctor access!)
    expect((await doctors.getDoctorById(doc.doctorId))?.approvalStatus).toBe(
      "PENDING_APPROVAL"
    );
    const pendingBefore = await doctors.listPendingCognitoSyncs();
    expect(pendingBefore).toHaveLength(1);
    expect(pendingBefore[0]?.desiredAction).toBe("REMOVE_DOCTOR_GROUP");

    // Non-admin blocked from reconcile-sync (403); Admin reconcile resolves & is idempotent
    const patRec = await router(
      makeReq("POST", "/admin/doctors/reconcile-sync", "patient-tok")
    );
    expect(patRec.statusCode).toBe(403);

    removeSpy.mockRestore();
    const recRes = await router(
      makeReq("POST", "/admin/doctors/reconcile-sync", "admin-tok")
    );
    expect(recRes.statusCode).toBe(200);
    expect(JSON.parse(recRes.body)).toEqual({ resolved: 1, failed: 0, remaining: 0 });

    const recIdempotent = await router(
      makeReq("POST", "/admin/doctors/reconcile-sync", "admin-tok")
    );
    expect(recIdempotent.statusCode).toBe(200);
    expect(JSON.parse(recIdempotent.body)).toEqual({ resolved: 0, failed: 0, remaining: 0 });
    expect(await doctors.listPendingCognitoSyncs()).toHaveLength(0);

    // Approve cleanly, then Suspend while Cognito removal fails -> DynamoDB SUSPENDED blocks access immediately!
    await router(
      makeReq("PATCH", `/admin/doctors/${doc.doctorId}/approval`, "admin-tok", {
        approvalStatus: "APPROVED",
      })
    );
    cognito.tokens.set("fs-tok", {
      sub: doc.userId,
      email: doc.email,
      groups: ["DOCTOR"],
      doctorId: doc.doctorId,
    });

    const removeFail2 = vi
      .spyOn(cognito, "removeUserFromGroup")
      .mockRejectedValue(new Error("Cognito still down"));
    const suspRes = await router(
      makeReq("PATCH", `/admin/doctors/${doc.doctorId}/approval`, "admin-tok", {
        approvalStatus: "SUSPENDED",
        reason: "Audit check",
      })
    );
    expect(suspRes.statusCode).toBe(200);
    expect(JSON.parse(suspRes.body).approvalStatus).toBe("SUSPENDED");
    removeFail2.mockRestore();

    // Even with stale DOCTOR JWT token, suspended doctor is blocked immediately (403)
    const blockedSlot = await router(
      makeReq("POST", "/doctor/slots", "fs-tok", {
        date: "2026-12-11",
        startTime: "10:00",
        endTime: "10:30",
      })
    );
    expect(blockedSlot.statusCode).toBe(403);
  });

  it("supports paginated doctor search/filtering and rejects SQLi/XSS query strings", async () => {
    for (let i = 1; i <= 15; i += 1) {
      const res = await router(
        makeReq("POST", "/admin/doctors", "admin-tok", {
          name: `Dr. Search ${i}`,
          email: `search${i}@clinic.example.com`,
          specialty: i % 2 === 0 ? "Cardiology" : "Pediatrics",
          qualifications: "MD",
          experienceYears: 5 + i,
          consultationFeeInr: 600,
        })
      );
      const doc = JSON.parse(res.body).doctor;
      await router(
        makeReq("PATCH", `/admin/doctors/${doc.doctorId}/approval`, "admin-tok", {
          approvalStatus: "APPROVED",
        })
      );
    }

    const page1 = await router(
      makeReq("GET", "/doctors", "patient-tok", undefined, {
        specialty: "Cardiology",
        limit: "4",
      })
    );
    expect(page1.statusCode).toBe(200);
    const p1Body = JSON.parse(page1.body);
    expect(p1Body.items).toHaveLength(4);
    expect(p1Body.nextCursor).toBeDefined();

    const page2 = await router(
      makeReq("GET", "/doctors", "patient-tok", undefined, {
        specialty: "Cardiology",
        limit: "4",
        cursor: p1Body.nextCursor,
      })
    );
    expect(JSON.parse(page2.body).items).toHaveLength(3);

    const sqliRes = await router(
      makeReq("GET", "/doctors", "patient-tok", undefined, {
        q: "' OR 1=1 --",
      })
    );
    expect(sqliRes.statusCode).toBe(400);

    const xssRes = await router(
      makeReq("GET", "/doctors", "patient-tok", undefined, {
        specialty: "<script>alert(1)</script>",
      })
    );
    expect(xssRes.statusCode).toBe(400);
  });

  it("supports approved doctor profile GET/PATCH, authorized patients cross-doctor isolation, REJECTED doctors, and maxSlotDurationMinutes config", async () => {
    // Onboard & approve 2 doctors + 1 pending doctor to reject
    const d1 = JSON.parse(
      (
        await router(
          makeReq("POST", "/admin/doctors", "admin-tok", {
            name: "Dr. Meera Iyer",
            email: "meera@clinic.example.com",
            specialty: "Cardiology",
            qualifications: "MBBS, DM",
            experienceYears: 10,
            consultationFeeInr: 900,
          })
        )
      ).body
    ).doctor;
    const d2 = JSON.parse(
      (
        await router(
          makeReq("POST", "/admin/doctors", "admin-tok", {
            name: "Dr. Vikram Joshi",
            email: "vikram@clinic.example.com",
            specialty: "Orthopedics",
            qualifications: "MS Ortho",
            experienceYears: 8,
            consultationFeeInr: 700,
          })
        )
      ).body
    ).doctor;
    const dPendingReject = JSON.parse(
      (
        await router(
          makeReq("POST", "/admin/doctors", "admin-tok", {
            name: "Dr. Pending Reject",
            email: "rejectme@clinic.example.com",
            specialty: "General Medicine",
            qualifications: "MBBS",
            experienceYears: 2,
            consultationFeeInr: 300,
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
    const rejRes = await router(
      makeReq("PATCH", `/admin/doctors/${dPendingReject.doctorId}/approval`, "admin-tok", {
        approvalStatus: "REJECTED",
        reason: "Incomplete registration certificate",
      })
    );
    expect(rejRes.statusCode).toBe(200);
    expect(JSON.parse(rejRes.body).approvalStatus).toBe("REJECTED");

    cognito.tokens.set("d1-tok", {
      sub: d1.userId,
      email: d1.email,
      groups: ["DOCTOR"],
      doctorId: d1.doctorId,
    });
    cognito.tokens.set("rej-tok", {
      sub: dPendingReject.userId,
      email: dPendingReject.email,
      groups: ["DOCTOR"],
      doctorId: dPendingReject.doctorId,
    });

    // Rejected doctor and Patient/Admin cannot access doctor profile or patients endpoints
    expect((await router(makeReq("GET", "/doctor/profile", "rej-tok"))).statusCode).toBe(403);
    expect((await router(makeReq("GET", "/doctor/profile", "patient-tok"))).statusCode).toBe(403);
    expect((await router(makeReq("GET", "/doctor/patients", "patient-tok"))).statusCode).toBe(403);
    expect((await router(makeReq("GET", "/doctor/patients", "admin-tok"))).statusCode).toBe(403);

    // Approved doctor gets and updates own profile atomically
    const getProf = await router(makeReq("GET", "/doctor/profile", "d1-tok"));
    expect(getProf.statusCode).toBe(200);
    expect(JSON.parse(getProf.body).doctor.specialty).toBe("Cardiology");

    const patchProf = await router(
      makeReq("PATCH", "/doctor/profile", "d1-tok", {
        name: "Dr. Meera S. Iyer",
        specialty: "Interventional Cardiology",
        qualifications: "MBBS, MD, DM",
        experienceYears: 12,
        consultationFeeInr: 1100,
      })
    );
    expect(patchProf.statusCode).toBe(200);
    const updatedDoc = JSON.parse(patchProf.body).doctor;
    expect(updatedDoc.name).toBe("Dr. Meera S. Iyer");
    expect(updatedDoc.consultationFeeInr).toBe(1100);
    const updatedUser = await users.getByUserId(d1.userId);
    expect(updatedUser?.name).toBe("Dr. Meera S. Iyer");

    // Seed appointments across d1 (2 patients) and d2 (1 distinct patient)
    await db.put({
      item: {
        PK: `DOCTOR#${d1.doctorId}`,
        SK: "APPT#2026-12-12#10:00#appt-d1-p1",
        appointmentId: "appt-d1-p1",
        patientId: "patient-1",
        patientName: "Asha Verma",
        doctorId: d1.doctorId,
        doctorName: updatedDoc.name,
        specialty: updatedDoc.specialty,
        date: "2026-12-12",
        startTime: "10:00",
        endTime: "10:30",
        status: "CONFIRMED",
        paymentStatus: "PAID",
        searchText: "asha verma",
        version: 1,
        createdAt: "2026-12-10T04:00:00Z",
        updatedAt: "2026-12-10T04:00:00Z",
      },
    });
    await db.put({
      item: {
        PK: `DOCTOR#${d1.doctorId}`,
        SK: "APPT#2026-12-13#11:00#appt-d1-p2",
        appointmentId: "appt-d1-p2",
        patientId: "patient-2",
        patientName: "Rohan Sharma",
        doctorId: d1.doctorId,
        doctorName: updatedDoc.name,
        specialty: updatedDoc.specialty,
        date: "2026-12-13",
        startTime: "11:00",
        endTime: "11:30",
        status: "PENDING",
        paymentStatus: "UNPAID",
        searchText: "rohan sharma",
        version: 1,
        createdAt: "2026-12-10T04:00:00Z",
        updatedAt: "2026-12-10T04:00:00Z",
      },
    });
    await db.put({
      item: {
        PK: `DOCTOR#${d2.doctorId}`,
        SK: "APPT#2026-12-13#12:00#appt-d2-p3",
        appointmentId: "appt-d2-p3",
        patientId: "patient-3",
        patientName: "Secret Ortho Patient",
        doctorId: d2.doctorId,
        doctorName: d2.name,
        specialty: d2.specialty,
        date: "2026-12-13",
        startTime: "12:00",
        endTime: "12:30",
        status: "CONFIRMED",
        paymentStatus: "PAID",
        searchText: "secret ortho patient",
        version: 1,
        createdAt: "2026-12-10T04:00:00Z",
        updatedAt: "2026-12-10T04:00:00Z",
      },
    });

    // Doctor 1 sees ONLY patient-1 & patient-2, never patient-3 from Doctor 2
    const patRes = await router(makeReq("GET", "/doctor/patients", "d1-tok"));
    expect(patRes.statusCode).toBe(200);
    const patBody = JSON.parse(patRes.body);
    expect(patBody.items).toHaveLength(2);
    expect(patBody.items.map((p: { patientId: string }) => p.patientId)).toEqual([
      "patient-2",
      "patient-1",
    ]);

    const filteredRes = await router(
      makeReq("GET", "/doctor/patients", "d1-tok", undefined, { q: "Asha" })
    );
    expect(JSON.parse(filteredRes.body).items).toHaveLength(1);
    expect(JSON.parse(filteredRes.body).items[0].patientId).toBe("patient-1");

    // Enforces configured maxSlotDurationMinutes from SystemConfig
    await users.upsertSystemConfig({
      clinicName: "CarePortal Clinic",
      patientSelfRegistrationEnabled: true,
      doctorSelfRegistrationEnabled: true,
      defaultConsultationFeeInr: 500,
      maxSlotDurationMinutes: 30,
      maintenanceBanner: "",
      updatedByUserId: "admin-1",
      nowIso: "2026-12-10T03:30:00Z",
    });
    const overLimitSlot = await router(
      makeReq("POST", "/doctor/slots", "d1-tok", {
        date: "2026-12-12",
        startTime: "14:00",
        endTime: "15:00",
      })
    );
    expect(overLimitSlot.statusCode).toBe(400);
  });
});
