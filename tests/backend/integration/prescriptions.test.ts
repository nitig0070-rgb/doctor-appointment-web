import type { APIGatewayProxyEvent } from "aws-lambda";
import { beforeEach, describe, expect, it } from "vitest";
import { createPrescriptionRoutes } from "../../../backend/src/handlers/prescriptionRoutes.js";
import type { JwtVerifier } from "../../../backend/src/middleware/auth.js";
import { createApiRouter } from "../../../backend/src/middleware/http.js";
import { RateLimiter } from "../../../backend/src/middleware/rateLimit.js";
import type { CognitoAuthProvider } from "../../../backend/src/providers/cognitoAuthProvider.js";
import { AppointmentRepository } from "../../../backend/src/repositories/appointmentRepository.js";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import { IdempotencyService } from "../../../backend/src/repositories/idempotencyRepository.js";
import { PrescriptionRepository } from "../../../backend/src/repositories/prescriptionRepository.js";
import { ReportRepository } from "../../../backend/src/repositories/reportRepository.js";
import { UserRepository } from "../../../backend/src/repositories/userRepository.js";
import { AppointmentService } from "../../../backend/src/services/appointmentService.js";
import { DoctorService } from "../../../backend/src/services/doctorService.js";
import { PrescriptionService } from "../../../backend/src/services/prescriptionService.js";
import type { AuthenticatedUser } from "../../../backend/src/types/common.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";

const patientCaller: AuthenticatedUser = {
  userId: "usr_patient_1",
  email: "patient1@example.com",
  role: "PATIENT",
  groups: ["PATIENT"],
};

const otherPatientCaller: AuthenticatedUser = {
  userId: "usr_patient_2",
  email: "patient2@example.com",
  role: "PATIENT",
  groups: ["PATIENT"],
};

const doctorCaller: AuthenticatedUser = {
  userId: "usr_doc_1",
  email: "doc1@example.com",
  role: "DOCTOR",
  groups: ["DOCTOR"],
  doctorId: "doc_1",
};

const otherDoctorCaller: AuthenticatedUser = {
  userId: "usr_doc_2",
  email: "doc2@example.com",
  role: "DOCTOR",
  groups: ["DOCTOR"],
  doctorId: "doc_2",
};

const adminCaller: AuthenticatedUser = {
  userId: "usr_admin_1",
  email: "admin@example.com",
  role: "ADMIN",
  groups: ["ADMIN"],
};

const TOKENS = new Map<string, AuthenticatedUser>([
  ["tok-pat-1", patientCaller],
  ["tok-pat-2", otherPatientCaller],
  ["tok-doc-1", doctorCaller],
  ["tok-doc-2", otherDoctorCaller],
  ["tok-adm-1", adminCaller],
]);

const jwtVerifier: JwtVerifier = {
  async verify(token: string) {
    const user = TOKENS.get(token);
    if (!user) throw new Error("Invalid test token");
    return {
      sub: user.userId,
      email: user.email,
      "cognito:groups": user.groups,
      ...(user.doctorId ? { "custom:doctorId": user.doctorId } : {}),
    };
  },
};

function makeEvent(params: {
  method: string;
  path: string;
  caller: AuthenticatedUser;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
  headers?: Record<string, string>;
}): APIGatewayProxyEvent {
  const token =
    [...TOKENS.entries()].find(([, u]) => u.userId === params.caller.userId)?.[0] ??
    "missing";
  return {
    httpMethod: params.method,
    path: params.path,
    resource: params.path,
    headers: {
      Origin: "http://localhost:3000",
      Authorization: `Bearer ${token}`,
      "X-Forwarded-For": "203.0.113.50",
      ...params.headers,
    },
    multiValueHeaders: {},
    queryStringParameters: params.query ?? null,
    multiValueQueryStringParameters: null,
    pathParameters: null,
    stageVariables: null,
    body: params.body ? JSON.stringify(params.body) : null,
    isBase64Encoded: false,
    requestContext: {
      accountId: "123456789012",
      apiId: "test",
      protocol: "HTTP/1.1",
      httpMethod: params.method,
      path: params.path,
      stage: "test",
      requestId: "req_rx_test",
      requestTimeEpoch: Date.now(),
      resourceId: "res",
      resourcePath: params.path,
      identity: { sourceIp: "203.0.113.50" } as never,
      authorizer: null,
    },
  };
}

describe("Prescriptions Lifecycle, Immutability, Concurrency, Cancellation & RBAC Integration", () => {
  let db: InMemoryDynamoDbAdapter;
  let usersRepo: UserRepository;
  let doctorsRepo: DoctorRepository;
  let appointmentsRepo: AppointmentRepository;
  let reportsRepo: ReportRepository;
  let auditsRepo: AuditRepository;
  let rxRepo: PrescriptionRepository;
  let doctorService: DoctorService;
  let appointmentService: AppointmentService;
  let rxService: PrescriptionService;
  let router: ReturnType<typeof createApiRouter>;
  let currentEpoch: number;
  let confirmedApptId: string;
  let pendingApptId: string;

  beforeEach(async () => {
    db = new InMemoryDynamoDbAdapter();
    usersRepo = new UserRepository(db);
    doctorsRepo = new DoctorRepository(db);
    appointmentsRepo = new AppointmentRepository(db, doctorsRepo);
    reportsRepo = new ReportRepository(db);
    auditsRepo = new AuditRepository(db);
    rxRepo = new PrescriptionRepository(db, auditsRepo);
    const idempotency = new IdempotencyService(db);
    const rateLimiter = new RateLimiter(db);

    // Clinic time: 2026-12-12 10:15 IST (04:45Z), confirmed slot at 10:00 IST on same day
    currentEpoch = Math.floor(new Date("2026-12-12T04:45:00Z").getTime() / 1000);
    const nowClock = () => currentEpoch;
    const nowDate = new Date(currentEpoch * 1000);

    const stubCognito = {
      addUserToGroup: async () => undefined,
      removeUserFromGroup: async () => undefined,
    } as unknown as CognitoAuthProvider;

    doctorService = new DoctorService({
      doctors: doctorsRepo,
      users: usersRepo,
      cognito: stubCognito,
      audit: auditsRepo,
      nowSeconds: nowClock,
    });

    appointmentService = new AppointmentService({
      appointments: appointmentsRepo,
      doctors: doctorsRepo,
      doctorService,
      users: usersRepo,
      audit: auditsRepo,
      idempotency,
      nowSeconds: nowClock,
    });

    rxService = new PrescriptionService({
      prescriptions: rxRepo,
      appointments: appointmentsRepo,
      doctors: doctorsRepo,
      doctorService,
      reports: reportsRepo,
      audits: auditsRepo,
      idempotency,
      rateLimiter,
      nowSeconds: nowClock,
    });

    await usersRepo.createUserProfile({
      userId: "usr_patient_1",
      name: "Patient One",
      email: "patient1@example.com",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "APPROVED",
      now: nowDate,
    });
    await usersRepo.createUserProfile({
      userId: otherPatientCaller.userId,
      name: "Patient Two",
      email: otherPatientCaller.email,
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "APPROVED",
      now: nowDate,
    });
    await usersRepo.createUserProfile({
      userId: adminCaller.userId,
      name: "Admin One",
      email: adminCaller.email,
      role: "ADMIN",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
      now: nowDate,
    });

    await doctorsRepo.onboardDoctorTransaction({
      doctorId: "doc_1",
      userId: "usr_doc_1",
      email: "doc1@example.com",
      name: "Dr. One",
      specialty: "Cardiology",
      qualifications: "MD",
      experienceYears: 10,
      consultationFeeInr: 700,
      nowIso: nowDate.toISOString(),
    });
    await doctorsRepo.updateApprovalTransaction({
      doctorId: "doc_1",
      userId: "usr_doc_1",
      approvalStatus: "APPROVED",
      expectedVersion: 1,
      nowIso: nowDate.toISOString(),
    });

    await doctorsRepo.onboardDoctorTransaction({
      doctorId: "doc_2",
      userId: "usr_doc_2",
      email: "doc2@example.com",
      name: "Dr. Two",
      specialty: "Dermatology",
      qualifications: "MD",
      experienceYears: 6,
      consultationFeeInr: 500,
      nowIso: nowDate.toISOString(),
    });
    await doctorsRepo.updateApprovalTransaction({
      doctorId: "doc_2",
      userId: "usr_doc_2",
      approvalStatus: "APPROVED",
      expectedVersion: 1,
      nowIso: nowDate.toISOString(),
    });

    // Create future slots (in IST 2026-12-12 11:00 and 12:00 IST)
    await doctorService.createDoctorSlot(
      doctorCaller,
      { date: "2026-12-12", startTime: "11:00", endTime: "11:30" },
      { ipAddress: "203.0.113.50", requestId: "req_slot_1" }
    );
    await doctorService.createDoctorSlot(
      doctorCaller,
      { date: "2026-12-12", startTime: "12:00", endTime: "12:30" },
      { ipAddress: "203.0.113.50", requestId: "req_slot_2" }
    );

    const b1 = await appointmentService.bookAppointment(
      patientCaller,
      {
        doctorId: "doc_1",
        date: "2026-12-12",
        startTime: "11:00",
        reason: "Chest discomfort evaluation",
      },
      { ipAddress: "203.0.113.50", requestId: "req_book_1" }
    );
    confirmedApptId = b1.appointment.appointmentId;
    await appointmentService.transitionStatus(
      doctorCaller,
      confirmedApptId,
      { status: "CONFIRMED" },
      { ipAddress: "203.0.113.50", requestId: "req_conf_1" }
    );

    const b2 = await appointmentService.bookAppointment(
      patientCaller,
      {
        doctorId: "doc_1",
        date: "2026-12-12",
        startTime: "12:00",
        reason: "Pending consultation",
      },
      { ipAddress: "203.0.113.50", requestId: "req_book_2" }
    );
    pendingApptId = b2.appointment.appointmentId;

    router = createApiRouter({
      routes: createPrescriptionRoutes(rxService),
      jwtVerifier,
      users: usersRepo,
      corsOrigin: "http://localhost:3000",
    });
  });

  it("creates canonical multi-medicine prescription, links confirmed reports, amends immutably (v1 -> v2), and redacts Admin & audit views", async () => {
    // Seed a CONFIRMED and a PENDING_UPLOAD report on confirmedApptId
    await reportsRepo.createPendingUploadWithCleanupTask({
      reportId: "rpt_conf_1",
      appointmentId: confirmedApptId,
      patientId: "usr_patient_1",
      doctorId: "doc_1",
      fileName: "ecg.pdf",
      contentType: "application/pdf",
      declaredSizeBytes: 128,
      stagingKey: `staging/reports/${confirmedApptId}/rpt_conf_1.pdf`,
      validatedKey: `validated/reports/${confirmedApptId}/rpt_conf_1.pdf`,
      expiresAt: currentEpoch + 300,
      maxCleanupAttempts: 5,
      nowIso: new Date(currentEpoch * 1000).toISOString(),
    });
    const rptLease = await reportsRepo.acquireConfirmationLease({
      appointmentId: confirmedApptId,
      reportId: "rpt_conf_1",
      nowEpoch: currentEpoch,
      leaseSeconds: 30,
      nowIso: new Date(currentEpoch * 1000).toISOString(),
    });
    await reportsRepo.finalizeConfirmedWithOrphanGuard({
      report: rptLease!.record,
      expectedAttemptCount: 1,
      validatedKey: `validated/reports/${confirmedApptId}/rpt_conf_1.pdf`,
      actualSizeBytes: 128,
      nowEpoch: currentEpoch,
      nowIso: new Date(currentEpoch * 1000).toISOString(),
    });

    await reportsRepo.createPendingUploadWithCleanupTask({
      reportId: "rpt_pend_1",
      appointmentId: confirmedApptId,
      patientId: "usr_patient_1",
      doctorId: "doc_1",
      fileName: "pending.pdf",
      contentType: "application/pdf",
      declaredSizeBytes: 128,
      stagingKey: `staging/reports/${confirmedApptId}/rpt_pend_1.pdf`,
      validatedKey: `validated/reports/${confirmedApptId}/rpt_pend_1.pdf`,
      expiresAt: currentEpoch + 300,
      maxCleanupAttempts: 5,
      nowIso: new Date(currentEpoch * 1000).toISOString(),
    });

    // Reject unconfirmed referenced report
    const badReportRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${confirmedApptId}/prescriptions`,
        caller: doctorCaller,
        body: {
          medicines: [
            { name: "Atorvastatin", dosage: "10 mg", frequency: "HS", duration: "30 days" },
          ],
          referencedReportIds: ["rpt_pend_1"],
        },
      })
    );
    expect(badReportRes.statusCode).toBe(409);

    // Create v1 via assigned approved doctor with Idempotency-Key
    const createRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${confirmedApptId}/prescriptions`,
        caller: doctorCaller,
        headers: { "Idempotency-Key": "idemp-create-rx-001" },
        body: {
          medicines: [
            {
              name: "Atorvastatin",
              dosage: "10 mg",
              frequency: "Once nightly",
              duration: "30 days",
              instructions: "Before sleep",
            },
            {
              name: "Aspirin",
              dosage: "75 mg",
              frequency: "Once daily",
              duration: "30 days",
            },
          ],
          prescribedDate: "2026-12-12",
          diagnosisSummary: "Hyperlipidemia",
          clinicalNotes: "Recheck lipid profile in 1 month.",
          followUpDate: "2026-12-28",
          referencedReportIds: ["rpt_conf_1"],
        },
      })
    );
    expect(createRes.statusCode).toBe(201);
    const createdBody = JSON.parse(createRes.body) as {
      prescription: { prescriptionId: string; currentVersion: number; medicines: unknown[] };
      replayed: boolean;
    };
    expect(createdBody.replayed).toBe(false);
    expect(createdBody.prescription.currentVersion).toBe(1);
    expect(createdBody.prescription.medicines).toHaveLength(2);
    const rxId = createdBody.prescription.prescriptionId;

    // Replay same Idempotency-Key -> no duplicate creation or duplicate audit
    const replayRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${confirmedApptId}/prescriptions`,
        caller: doctorCaller,
        headers: { "Idempotency-Key": "idemp-create-rx-001" },
        body: {
          medicines: [
            {
              name: "Atorvastatin",
              dosage: "10 mg",
              frequency: "Once nightly",
              duration: "30 days",
              instructions: "Before sleep",
            },
            {
              name: "Aspirin",
              dosage: "75 mg",
              frequency: "Once daily",
              duration: "30 days",
            },
          ],
          prescribedDate: "2026-12-12",
          diagnosisSummary: "Hyperlipidemia",
          clinicalNotes: "Recheck lipid profile in 1 month.",
          followUpDate: "2026-12-28",
          referencedReportIds: ["rpt_conf_1"],
        },
      })
    );
    expect(replayRes.statusCode).toBe(201);
    expect(JSON.parse(replayRes.body)).toMatchObject({ replayed: true });

    // Stale expectedVersion amendment rejected cleanly with 409
    const badAmendRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${confirmedApptId}/prescriptions/${rxId}/amend`,
        caller: doctorCaller,
        body: {
          expectedVersion: 99,
          amendmentReason: "Stale test",
          medicines: [
            { name: "Atorvastatin", dosage: "20 mg", frequency: "HS", duration: "30 days" },
          ],
        },
      })
    );
    expect(badAmendRes.statusCode).toBe(409);

    // Valid amendment v1 -> v2
    const amendRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${confirmedApptId}/prescriptions/${rxId}/amend`,
        caller: doctorCaller,
        body: {
          expectedVersion: 1,
          amendmentReason: "Increased statin dose after ECG review",
          medicines: [
            {
              name: "Atorvastatin",
              dosage: "20 mg",
              frequency: "Once nightly",
              duration: "30 days",
            },
          ],
          diagnosisSummary: "Hyperlipidemia (moderate risk)",
          clinicalNotes: "Repeat lipid panel after 4 weeks.",
        },
      })
    );
    expect(amendRes.statusCode).toBe(200);
    expect(JSON.parse(amendRes.body)).toMatchObject({
      prescription: { currentVersion: 2, status: "AMENDED" },
    });

    // Patient reads both versions; v1 snapshot remains intact & immutable
    const patVersionsRes = await router(
      makeEvent({
        method: "GET",
        path: `/appointments/${confirmedApptId}/prescriptions/${rxId}/versions`,
        caller: patientCaller,
      })
    );
    expect(patVersionsRes.statusCode).toBe(200);
    const patVersions = JSON.parse(patVersionsRes.body) as {
      items: Array<{ version: number; medicines: Array<{ dosage: string }> }>;
    };
    expect(patVersions.items).toHaveLength(2);
    expect(patVersions.items.find((v) => v.version === 1)?.medicines).toHaveLength(2);
    expect(patVersions.items.find((v) => v.version === 2)?.medicines[0]?.dosage).toBe(
      "20 mg"
    );

    // Admin receives sanitized metadata ONLY across single, list, and version history (zero clinical content)
    const adminListRes = await router(
      makeEvent({
        method: "GET",
        path: `/appointments/${confirmedApptId}/prescriptions`,
        caller: adminCaller,
      })
    );
    expect(adminListRes.statusCode).toBe(200);
    expect(adminListRes.body).not.toContain("Atorvastatin");
    expect(adminListRes.body).not.toContain("Hyperlipidemia");
    expect(adminListRes.body).not.toContain("clinicalNotes");

    const adminVersionsRes = await router(
      makeEvent({
        method: "GET",
        path: `/appointments/${confirmedApptId}/prescriptions/${rxId}/versions`,
        caller: adminCaller,
      })
    );
    expect(adminVersionsRes.statusCode).toBe(200);
    const adminVersions = JSON.parse(adminVersionsRes.body) as {
      items: Array<Record<string, unknown>>;
    };
    expect(adminVersions.items).toHaveLength(2);
    expect(adminVersions.items[0]).toHaveProperty("medicineCount");
    expect(adminVersions.items[0]).not.toHaveProperty("medicines");
    expect(adminVersionsRes.body).not.toContain("Atorvastatin");
    expect(adminVersionsRes.body).not.toContain("clinicalNotes");
    expect(adminVersionsRes.body).not.toContain("amendmentReason");

    // Admin cannot call /prescriptions role-scoped search
    const adminGlobalRes = await router(
      makeEvent({ method: "GET", path: "/prescriptions", caller: adminCaller })
    );
    expect(adminGlobalRes.statusCode).toBe(403);

    // Audit records exist for create + amend without exposing medicines/notes
    const rxAudits = await auditsRepo.queryLogs({ entityId: rxId });
    expect(rxAudits.items.map((a) => a.action).sort()).toEqual([
      "PRESCRIPTION_AMENDED",
      "PRESCRIPTION_CREATED",
    ]);
    const serializedAudits = JSON.stringify(rxAudits.items);
    expect(serializedAudits).not.toContain("Atorvastatin");
    expect(serializedAudits).not.toContain("Hyperlipidemia");
    expect(serializedAudits).not.toContain("clinicalNotes");
  });

  it("enforces CONFIRMED-only writes, preserves read access after cancellation, blocks new writes/amends after cancellation, and enforces RBAC", async () => {
    // Reject create on PENDING appointment
    const pendRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${pendingApptId}/prescriptions`,
        caller: doctorCaller,
        body: {
          medicines: [{ name: "Cetirizine", dosage: "10 mg", frequency: "OD", duration: "5 days" }],
        },
      })
    );
    expect(pendRes.statusCode).toBe(409);

    // Create while CONFIRMED
    const createRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${confirmedApptId}/prescriptions`,
        caller: doctorCaller,
        body: {
          medicines: [
            { name: "Metformin", dosage: "500 mg", frequency: "Twice daily", duration: "30 days" },
          ],
          clinicalNotes: "Monitor fasting glucose.",
        },
      })
    );
    expect(createRes.statusCode).toBe(201);
    const rxId = (
      JSON.parse(createRes.body) as { prescription: { prescriptionId: string } }
    ).prescription.prescriptionId;

    // Patient cancels CONFIRMED appointment before slot start
    await appointmentService.transitionStatus(
      patientCaller,
      confirmedApptId,
      { status: "CANCELLED", reason: "Schedule conflict" },
      { ipAddress: "203.0.113.50", requestId: "req_cancel_1" }
    );

    // Existing prescription remains readable by owning patient & assigned approved doctor
    const patReadAfterCancel = await router(
      makeEvent({
        method: "GET",
        path: `/appointments/${confirmedApptId}/prescriptions/${rxId}`,
        caller: patientCaller,
      })
    );
    expect(patReadAfterCancel.statusCode).toBe(200);
    expect(patReadAfterCancel.body).toContain("Metformin");

    const docReadAfterCancel = await router(
      makeEvent({
        method: "GET",
        path: `/appointments/${confirmedApptId}/prescriptions`,
        caller: doctorCaller,
      })
    );
    expect(docReadAfterCancel.statusCode).toBe(200);
    expect(docReadAfterCancel.body).toContain("Metformin");

    // New amendment or creation after cancellation is blocked (409)
    const amendAfterCancel = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${confirmedApptId}/prescriptions/${rxId}/amend`,
        caller: doctorCaller,
        body: {
          expectedVersion: 1,
          amendmentReason: "Post-cancel attempt",
          medicines: [{ name: "Metformin", dosage: "1000 mg", frequency: "OD", duration: "30 days" }],
        },
      })
    );
    expect(amendAfterCancel.statusCode).toBe(409);

    // Also test COMPLETED appointment blocks writes while preserving reads
    const slot3 = await doctorService.createDoctorSlot(
      doctorCaller,
      { date: "2026-12-12", startTime: "14:00", endTime: "14:30" },
      { ipAddress: "203.0.113.50", requestId: "req_slot_3" }
    );
    const b3 = await appointmentService.bookAppointment(
      patientCaller,
      { doctorId: "doc_1", date: slot3.date, startTime: slot3.startTime, reason: "Review" },
      { ipAddress: "203.0.113.50", requestId: "req_book_3" }
    );
    await appointmentService.transitionStatus(
      doctorCaller,
      b3.appointment.appointmentId,
      { status: "CONFIRMED" },
      { ipAddress: "203.0.113.50", requestId: "req_conf_3" }
    );
    await appointmentService.transitionStatus(
      doctorCaller,
      b3.appointment.appointmentId,
      { status: "COMPLETED" },
      { ipAddress: "203.0.113.50", requestId: "req_comp_3" }
    );
    const completedCreate = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${b3.appointment.appointmentId}/prescriptions`,
        caller: doctorCaller,
        body: {
          medicines: [{ name: "Vitamin D3", dosage: "60000 IU", frequency: "Weekly", duration: "8 weeks" }],
        },
      })
    );
    expect(completedCreate.statusCode).toBe(409);

    // Unrelated patient & unassigned doctor forbidden before/after cancellation
    expect(
      (
        await router(
          makeEvent({
            method: "GET",
            path: `/appointments/${confirmedApptId}/prescriptions/${rxId}`,
            caller: otherPatientCaller,
          })
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await router(
          makeEvent({
            method: "GET",
            path: `/appointments/${confirmedApptId}/prescriptions`,
            caller: otherDoctorCaller,
          })
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: `/appointments/${confirmedApptId}/prescriptions`,
            caller: patientCaller,
            body: {
              medicines: [{ name: "Aspirin", dosage: "75 mg", frequency: "OD", duration: "7 days" }],
            },
          })
        )
      ).statusCode
    ).toBe(403);
  });

  it("handles concurrent creation race, create/amend vs appointment cancellation, and create/amend vs doctor suspension via ConditionChecks", async () => {
    // 1. Two concurrent POST creations on same CONFIRMED appointment -> 1 success, 1 409 CONFLICT, 1 audit
    const [r1, r2] = await Promise.all([
      rxService.createPrescription(
        doctorCaller,
        confirmedApptId,
        {
          medicines: [{ name: "Losartan", dosage: "50 mg", frequency: "OD", duration: "30 days" }],
        },
        { ipAddress: "203.0.113.50", requestId: "race_1" }
      ).catch((e) => e),
      rxService.createPrescription(
        doctorCaller,
        confirmedApptId,
        {
          medicines: [{ name: "Losartan", dosage: "25 mg", frequency: "OD", duration: "30 days" }],
        },
        { ipAddress: "203.0.113.50", requestId: "race_2" }
      ).catch((e) => e),
    ]);
    const outcomes = [r1, r2];
    const successes = outcomes.filter((o) => o && "prescription" in o);
    const conflicts = outcomes.filter((o) => o instanceof Error && "statusCode" in o && o.statusCode === 409);
    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(1);

    const winnerRxId = (successes[0] as { prescription: { prescriptionId: string } }).prescription
      .prescriptionId;
    const createAudits = (await auditsRepo.queryLogs({ entityId: winnerRxId })).items.filter(
      (a) => a.action === "PRESCRIPTION_CREATED"
    );
    expect(createAudits).toHaveLength(1);

    // 2. Concurrent amendment vs appointment cancellation (serialized on APPT#META)
    const [amendResult, cancelResult] = await Promise.all([
      rxService.amendPrescription(
        doctorCaller,
        confirmedApptId,
        winnerRxId,
        {
          expectedVersion: 1,
          amendmentReason: "Concurrent dose change",
          medicines: [{ name: "Losartan", dosage: "100 mg", frequency: "OD", duration: "30 days" }],
        },
        { ipAddress: "203.0.113.50", requestId: "race_amend" }
      ).catch((e) => e),
      appointmentService.transitionStatus(
        patientCaller,
        confirmedApptId,
        { status: "CANCELLED", reason: "Cancel race" },
        { ipAddress: "203.0.113.50", requestId: "race_cancel" }
      ),
    ]);
    expect(cancelResult.status).toBe("CANCELLED");
    // Cancellation succeeded before amend's ConditionCheck ran or vice versa:
    // verify post-cancel amend is blocked cleanly with 409
    await expect(
      rxService.amendPrescription(
        doctorCaller,
        confirmedApptId,
        winnerRxId,
        {
          expectedVersion: amendResult && "prescription" in amendResult ? 2 : 1,
          amendmentReason: "After cancel",
          medicines: [{ name: "Losartan", dosage: "100 mg", frequency: "OD", duration: "30 days" }],
        },
        { ipAddress: "203.0.113.50", requestId: "after_cancel_amend" }
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    // 3. Direct ConditionCheck failure: appointment CANCELLED before transaction commits
    const slot4 = await doctorService.createDoctorSlot(
      doctorCaller,
      { date: "2026-12-12", startTime: "15:00", endTime: "15:30" },
      { ipAddress: "203.0.113.50", requestId: "req_slot_4" }
    );
    const b4 = await appointmentService.bookAppointment(
      patientCaller,
      { doctorId: "doc_1", date: slot4.date, startTime: slot4.startTime, reason: "Check race" },
      { ipAddress: "203.0.113.50", requestId: "req_book_4" }
    );
    await appointmentService.transitionStatus(
      doctorCaller,
      b4.appointment.appointmentId,
      { status: "CONFIRMED" },
      { ipAddress: "203.0.113.50", requestId: "req_conf_4" }
    );
    const cancelDuringCreate = rxService.createPrescription(
      doctorCaller,
      b4.appointment.appointmentId,
      {
        medicines: [{ name: "Amlodipine", dosage: "5 mg", frequency: "OD", duration: "30 days" }],
      },
      { ipAddress: "203.0.113.50", requestId: "race_c1" }
    );
    // Because in-memory awaits sequentially per microtask, run parallel suspension / cancellation test too
    const [rCreate, rCancel] = await Promise.allSettled([
      cancelDuringCreate,
      appointmentService.transitionStatus(
        patientCaller,
        b4.appointment.appointmentId,
        { status: "CANCELLED", reason: "Race cancel" },
        { ipAddress: "203.0.113.50", requestId: "race_c2" }
      ),
    ]);
    expect(rCancel.status).toBe("fulfilled");
    // Verify repository ConditionCheck rejects when APPT#META is CANCELLED (non-CONFIRMED)
    await expect(
      rxRepo.createWithTransaction({
        appointmentId: b4.appointment.appointmentId,
        patientId: "usr_patient_1",
        doctorId: "doc_1",
        userId: "usr_doc_1",
        prescriptionId: "rx_direct_cancelled_test",
        prescribedDate: "2026-12-12",
        medicines: [{ name: "Amlodipine", dosage: "5 mg", frequency: "OD", duration: "30 days" }],
        nowIso: new Date(currentEpoch * 1000).toISOString(),
        auditContext: { ipAddress: "203.0.113.50", requestId: "direct_cond" },
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      details: { cancellationReasons: ["ConditionalCheckFailed", "None", "None", "None", "None", "None"] },
    });

    // Verify doctor suspension fails ConditionCheck on DOCTOR#doc_1/PROFILE and maps to 403
    const slot5 = await doctorService.createDoctorSlot(
      doctorCaller,
      { date: "2026-12-12", startTime: "16:00", endTime: "16:30" },
      { ipAddress: "203.0.113.50", requestId: "req_slot_5" }
    );
    const b5 = await appointmentService.bookAppointment(
      patientCaller,
      { doctorId: "doc_1", date: slot5.date, startTime: slot5.startTime, reason: "Suspend test" },
      { ipAddress: "203.0.113.50", requestId: "req_book_5" }
    );
    await appointmentService.transitionStatus(
      doctorCaller,
      b5.appointment.appointmentId,
      { status: "CONFIRMED" },
      { ipAddress: "203.0.113.50", requestId: "req_conf_5" }
    );

    // Concurrent suspension vs createPrescription
    const [raceSusRx, raceSusAdmin] = await Promise.allSettled([
      rxService.createPrescription(
        doctorCaller,
        b5.appointment.appointmentId,
        {
          medicines: [{ name: "Omeprazole", dosage: "20 mg", frequency: "OD", duration: "14 days" }],
        },
        { ipAddress: "203.0.113.50", requestId: "race_sus_rx" }
      ),
      doctorService.updateDoctorApproval(
        adminCaller,
        "doc_1",
        { approvalStatus: "SUSPENDED", reason: "Compliance hold" },
        { ipAddress: "203.0.113.50", requestId: "race_sus_admin" }
      ),
    ]);
    expect(raceSusAdmin.status).toBe("fulfilled");
    if (raceSusRx.status === "fulfilled") {
      // Subsequent amend by suspended doctor MUST be rejected 403
      await expect(
        rxService.amendPrescription(
          doctorCaller,
          b5.appointment.appointmentId,
          raceSusRx.value.prescription.prescriptionId,
          {
            expectedVersion: 1,
            amendmentReason: "Post-suspend attempt",
            medicines: [{ name: "Omeprazole", dosage: "40 mg", frequency: "OD", duration: "14 days" }],
          },
          { ipAddress: "203.0.113.50", requestId: "post_suspend_amend" }
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    // Direct ConditionCheck test against suspended doctor profile fails index 1
    await expect(
      rxRepo.createWithTransaction({
        appointmentId: b5.appointment.appointmentId,
        patientId: "usr_patient_1",
        doctorId: "doc_1",
        userId: "usr_doc_1",
        prescriptionId: "rx_direct_suspended_test",
        prescribedDate: "2026-12-12",
        medicines: [{ name: "Omeprazole", dosage: "20 mg", frequency: "OD", duration: "14 days" }],
        nowIso: new Date(currentEpoch * 1000).toISOString(),
        auditContext: { ipAddress: "203.0.113.50", requestId: "direct_suspend_cond" },
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      details: { cancellationReasons: ["None", "ConditionalCheckFailed", "None", "None", "None", "None"] },
    });
  });

  it("supports paginated GSI listings with date/search filters and prevents GSI bypass of base-table ownership/assignment checks", async () => {
    const created = await rxService.createPrescription(
      doctorCaller,
      confirmedApptId,
      {
        medicines: [{ name: "Rosuvastatin", dosage: "10 mg", frequency: "HS", duration: "30 days" }],
        prescribedDate: "2026-12-12",
        diagnosisSummary: "Dyslipidemia",
      },
      { ipAddress: "203.0.113.50", requestId: "gsi_rx_1" }
    );

    // Seed a tampered/stale GSI1 projection pointing a foreign appointment's prescription under patientCaller's GSI1PK
    await db.put({
      item: {
        PK: "APPT#appt_foreign_999",
        SK: "META",
        entityKind: "APPOINTMENT",
        appointmentId: "appt_foreign_999",
        patientId: "usr_patient_2",
        doctorId: "doc_2",
        status: "CONFIRMED",
      },
    });
    await db.put({
      item: {
        PK: "APPT#appt_foreign_999",
        SK: "PRESCRIPTION#rx_foreign_999",
        GSI1PK: "PATIENT_RX#usr_patient_1", // Tampered/stale GSI projection
        GSI1SK: "DATE#2026-12-12#rx_foreign_999",
        GSI2PK: "DOCTOR_RX#doc_1", // Tampered/stale GSI2 projection
        GSI2SK: "DATE#2026-12-12#rx_foreign_999",
        entityKind: "PRESCRIPTION",
        prescriptionId: "rx_foreign_999",
        appointmentId: "appt_foreign_999",
        patientId: "usr_patient_2",
        doctorId: "doc_2",
        currentVersion: 1,
        status: "ACTIVE",
        prescribedDate: "2026-12-12",
        medicines: [{ name: "SecretDrug", dosage: "1 mg", frequency: "OD", duration: "1 day" }],
        searchText: "secretdrug",
        createdByDoctorId: "doc_2",
        createdByUserId: "usr_doc_2",
        createdAt: "2026-12-12T05:00:00.000Z",
        updatedAt: "2026-12-12T05:00:00.000Z",
      },
    });

    // GET /prescriptions for patientCaller MUST drop rx_foreign_999 via authoritative base-table verification
    const patGsiRes = await router(
      makeEvent({
        method: "GET",
        path: "/prescriptions",
        caller: patientCaller,
        query: { from: "2026-12-01", to: "2026-12-31", q: "rosuvastatin", limit: "10" },
      })
    );
    expect(patGsiRes.statusCode).toBe(200);
    const patBody = JSON.parse(patGsiRes.body) as {
      items: Array<{ prescriptionId: string }>;
    };
    expect(patBody.items.map((i) => i.prescriptionId)).toEqual([
      created.prescription.prescriptionId,
    ]);
    expect(patGsiRes.body).not.toContain("rx_foreign_999");
    expect(patGsiRes.body).not.toContain("SecretDrug");

    // GET /prescriptions for doctorCaller MUST drop rx_foreign_999 via authoritative base-table verification
    const docGsiRes = await router(
      makeEvent({
        method: "GET",
        path: "/prescriptions",
        caller: doctorCaller,
        query: { limit: "10" },
      })
    );
    expect(docGsiRes.statusCode).toBe(200);
    const docBody = JSON.parse(docGsiRes.body) as {
      items: Array<{ prescriptionId: string }>;
    };
    expect(docBody.items.map((i) => i.prescriptionId)).toEqual([
      created.prescription.prescriptionId,
    ]);
    expect(docGsiRes.body).not.toContain("SecretDrug");
  });

  it("enforces prescribed-date & follow-up bounds, 404/400/403 missing entities, rate limiting (429), notification hooks, and TransactionCanceledException mappings", async () => {
    const emittedEvents: Array<{ action: string; version: number }> = [];
    const idempotency = new IdempotencyService(db);
    const rateLimiter = new RateLimiter(db);

    const hookedRxService = new PrescriptionService({
      prescriptions: rxRepo,
      appointments: appointmentsRepo,
      doctors: doctorsRepo,
      doctorService,
      reports: reportsRepo,
      audits: auditsRepo,
      idempotency,
      rateLimiter,
      nowSeconds: () => currentEpoch,
      onPrescriptionChanged: async (evt) => {
        emittedEvents.push({ action: evt.action, version: evt.version });
      },
    });
    const hookedRouter = createApiRouter({
      routes: createPrescriptionRoutes(hookedRxService),
      jwtVerifier,
      users: usersRepo,
      corsOrigin: "http://localhost:3000",
    });

    // 1. Missing appointment / prescription / doctor / referenced-report cases
    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "POST",
            path: "/appointments/appt_nonexistent/prescriptions",
            caller: doctorCaller,
            body: {
              medicines: [{ name: "Cetirizine", dosage: "10 mg", frequency: "OD", duration: "5 days" }],
            },
          })
        )
      ).statusCode
    ).toBe(404);

    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "POST",
            path: `/appointments/${confirmedApptId}/prescriptions`,
            caller: otherDoctorCaller,
            body: {
              medicines: [{ name: "Cetirizine", dosage: "10 mg", frequency: "OD", duration: "5 days" }],
            },
          })
        )
      ).statusCode
    ).toBe(403);

    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "GET",
            path: "/appointments/appt_nonexistent/prescriptions",
            caller: adminCaller,
          })
        )
      ).statusCode
    ).toBe(404);

    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "GET",
            path: `/appointments/${confirmedApptId}/prescriptions/rx_missing`,
            caller: patientCaller,
          })
        )
      ).statusCode
    ).toBe(404);

    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "GET",
            path: `/appointments/${confirmedApptId}/prescriptions/rx_missing/versions`,
            caller: patientCaller,
          })
        )
      ).statusCode
    ).toBe(404);

    // 2. Date boundary failures (lower bound < appointment.date, upper bound > currentIstDate, followUpDate < prescribedDate, from > to)
    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "POST",
            path: `/appointments/${confirmedApptId}/prescriptions`,
            caller: doctorCaller,
            body: {
              medicines: [{ name: "Cetirizine", dosage: "10 mg", frequency: "OD", duration: "5 days" }],
              prescribedDate: "2026-12-11",
            },
          })
        )
      ).statusCode
    ).toBe(400);

    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "POST",
            path: `/appointments/${confirmedApptId}/prescriptions`,
            caller: doctorCaller,
            body: {
              medicines: [{ name: "Cetirizine", dosage: "10 mg", frequency: "OD", duration: "5 days" }],
              prescribedDate: "2026-12-13",
            },
          })
        )
      ).statusCode
    ).toBe(400);

    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "POST",
            path: `/appointments/${confirmedApptId}/prescriptions`,
            caller: doctorCaller,
            body: {
              medicines: [{ name: "Cetirizine", dosage: "10 mg", frequency: "OD", duration: "5 days" }],
              prescribedDate: "2026-12-12",
              followUpDate: "2026-12-11",
            },
          })
        )
      ).statusCode
    ).toBe(400);

    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "POST",
            path: `/appointments/${confirmedApptId}/prescriptions`,
            caller: doctorCaller,
            body: {
              medicines: [{ name: "Cetirizine", dosage: "10 mg", frequency: "OD", duration: "5 days" }],
              referencedReportIds: ["rpt_does_not_exist"],
            },
          })
        )
      ).statusCode
    ).toBe(400);

    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "GET",
            path: "/prescriptions",
            caller: patientCaller,
            query: { from: "2026-12-20", to: "2026-12-10" },
          })
        )
      ).statusCode
    ).toBe(400);

    // Unknown role rejected on read and /prescriptions
    await expect(
      hookedRxService.listAppointmentPrescriptions(
        { userId: "u_bad", email: "b@example.com", role: "GUEST" as never, groups: [] },
        confirmedApptId,
        {}
      )
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      hookedRxService.listCallerPrescriptions(
        { userId: "u_bad", email: "b@example.com", role: "GUEST" as never, groups: [] },
        {}
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // 3. Create + Amend happy path verifies onPrescriptionChanged hooks & amend error paths
    const createdRes = await hookedRouter(
      makeEvent({
        method: "POST",
        path: `/appointments/${confirmedApptId}/prescriptions`,
        caller: doctorCaller,
        body: {
          medicines: [{ name: "Cetirizine", dosage: "10 mg", frequency: "OD", duration: "5 days" }],
          prescribedDate: "2026-12-12",
          followUpDate: "2026-12-16",
        },
      })
    );
    expect(createdRes.statusCode).toBe(201);
    const rxId = (
      JSON.parse(createdRes.body) as { prescription: { prescriptionId: string } }
    ).prescription.prescriptionId;

    // Amend error paths: missing appointment 404, unassigned doctor 403, missing rx 404
    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "POST",
            path: `/appointments/appt_missing/prescriptions/${rxId}/amend`,
            caller: doctorCaller,
            body: {
              expectedVersion: 1,
              amendmentReason: "Missing appt",
              medicines: [{ name: "Cetirizine", dosage: "5 mg", frequency: "OD", duration: "5 days" }],
            },
          })
        )
      ).statusCode
    ).toBe(404);
    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "POST",
            path: `/appointments/${confirmedApptId}/prescriptions/${rxId}/amend`,
            caller: otherDoctorCaller,
            body: {
              expectedVersion: 1,
              amendmentReason: "Other doc",
              medicines: [{ name: "Cetirizine", dosage: "5 mg", frequency: "OD", duration: "5 days" }],
            },
          })
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "POST",
            path: `/appointments/${confirmedApptId}/prescriptions/rx_wrong/amend`,
            caller: doctorCaller,
            body: {
              expectedVersion: 1,
              amendmentReason: "Wrong rx",
              medicines: [{ name: "Cetirizine", dosage: "5 mg", frequency: "OD", duration: "5 days" }],
            },
          })
        )
      ).statusCode
    ).toBe(404);

    // Valid amend with all optional fields clears & re-emits hook
    const amendOk = await hookedRouter(
      makeEvent({
        method: "POST",
        path: `/appointments/${confirmedApptId}/prescriptions/${rxId}/amend`,
        caller: doctorCaller,
        body: {
          expectedVersion: 1,
          amendmentReason: "Dose adjustment",
          medicines: [{ name: "Cetirizine", dosage: "5 mg", frequency: "OD", duration: "7 days" }],
          diagnosisSummary: "Allergic rhinitis",
          clinicalNotes: "Avoid allergens",
          followUpDate: "2026-12-20",
        },
      })
    );
    expect(amendOk.statusCode).toBe(200);
    expect(emittedEvents).toEqual([
      { action: "PRESCRIPTION_CREATED", version: 1 },
      { action: "PRESCRIPTION_AMENDED", version: 2 },
    ]);

    const adminDetailRes = await hookedRouter(
      makeEvent({
        method: "GET",
        path: `/appointments/${confirmedApptId}/prescriptions/${rxId}`,
        caller: adminCaller,
      })
    );
    expect(adminDetailRes.statusCode).toBe(200);
    expect(adminDetailRes.body).not.toContain("Cetirizine");
    expect(adminDetailRes.body).toContain("lastAmendedByDoctorId");

    // Pagination on appointment-scoped list & versions
    const listApptPage = await hookedRouter(
      makeEvent({
        method: "GET",
        path: `/appointments/${confirmedApptId}/prescriptions`,
        caller: patientCaller,
        query: { limit: "1" },
      })
    );
    expect(listApptPage.statusCode).toBe(200);

    const verPage1 = await hookedRouter(
      makeEvent({
        method: "GET",
        path: `/appointments/${confirmedApptId}/prescriptions/${rxId}/versions`,
        caller: patientCaller,
        query: { limit: "1" },
      })
    );
    const verBody1 = JSON.parse(verPage1.body) as { nextCursor?: string };
    expect(verBody1.nextCursor).toBeDefined();

    // 4. Rate limit enforcement (30 req/60s): advance to a fresh 60s window, drive counter to 30, and verify 429 on create & amend
    currentEpoch += 61;
    for (let i = 0; i < 30; i += 1) {
      await rateLimiter.enforce({
        policy: { scope: "prescription_write", maxRequests: 30, windowSeconds: 60 },
        identifier: "doc_1",
        nowSeconds: currentEpoch,
      });
    }
    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "POST",
            path: `/appointments/${confirmedApptId}/prescriptions`,
            caller: doctorCaller,
            body: {
              medicines: [{ name: "Cetirizine", dosage: "10 mg", frequency: "OD", duration: "5 days" }],
            },
          })
        )
      ).statusCode
    ).toBe(429);
    expect(
      (
        await hookedRouter(
          makeEvent({
            method: "POST",
            path: `/appointments/${confirmedApptId}/prescriptions/${rxId}/amend`,
            caller: doctorCaller,
            body: {
              expectedVersion: 2,
              amendmentReason: "Rate limited amend",
              medicines: [{ name: "Cetirizine", dosage: "5 mg", frequency: "OD", duration: "5 days" }],
            },
          })
        )
      ).statusCode
    ).toBe(429);

    // 5. Exercise mapTransactionFailure branches directly for index 0 (403 reassigned vs 409 state), index 1 (403), index 2 (409 amend), and non-conditional error
    const txRaceTests = [
      {
        name: "create index 1 suspended -> 403",
        fn: async () => {
          const fakeRepo = {
            createWithTransaction: async () => {
              const { AppError } = await import("../../../backend/src/types/common.js");
              throw new AppError(409, "CONFLICT", "TransactionCanceledException", {
                cancellationReasons: ["None", "ConditionalCheckFailed", "None"],
              });
            },
          } as unknown as PrescriptionRepository;
          const svc = new PrescriptionService({
            prescriptions: fakeRepo,
            appointments: appointmentsRepo,
            doctors: doctorsRepo,
            doctorService,
            reports: reportsRepo,
            audits: auditsRepo,
            idempotency,
            nowSeconds: () => currentEpoch,
          });
          await expect(
            svc.createPrescription(
              doctorCaller,
              confirmedApptId,
              { medicines: [{ name: "DrugA", dosage: "1 mg", frequency: "OD", duration: "3 days" }] },
              { ipAddress: "127.0.0.1", requestId: "t1" }
            )
          ).rejects.toMatchObject({ statusCode: 403 });
        },
      },
      {
        name: "create index 0 state -> 409 & doctor mismatch -> 403",
        fn: async () => {
          const apptsStub = {
            getById: async () => ({
              appointmentId: confirmedApptId,
              patientId: "usr_patient_1",
              doctorId: "doc_1",
              date: "2026-12-12",
              status: "CONFIRMED",
            }),
          } as unknown as AppointmentRepository;
          const fakeRepo = {
            createWithTransaction: async () => {
              const { AppError } = await import("../../../backend/src/types/common.js");
              throw new AppError(409, "CONFLICT", "TransactionCanceledException", {
                cancellationReasons: ["ConditionalCheckFailed", "None"],
              });
            },
          } as unknown as PrescriptionRepository;
          const svcState = new PrescriptionService({
            prescriptions: fakeRepo,
            appointments: apptsStub,
            doctors: doctorsRepo,
            doctorService,
            reports: reportsRepo,
            audits: auditsRepo,
            idempotency,
            nowSeconds: () => currentEpoch,
          });
          await expect(
            svcState.createPrescription(
              doctorCaller,
              confirmedApptId,
              { medicines: [{ name: "DrugA", dosage: "1 mg", frequency: "OD", duration: "3 days" }] },
              { ipAddress: "127.0.0.1", requestId: "t2" }
            )
          ).rejects.toMatchObject({ statusCode: 409 });

          let callCount = 0;
          const reassignedStub = {
            getById: async () => {
              callCount += 1;
              return {
                appointmentId: confirmedApptId,
                patientId: "usr_patient_1",
                doctorId: callCount === 1 ? "doc_1" : "doc_2",
                date: "2026-12-12",
                status: "CONFIRMED",
              };
            },
          } as unknown as AppointmentRepository;
          const svcReassigned = new PrescriptionService({
            prescriptions: fakeRepo,
            appointments: reassignedStub,
            doctors: doctorsRepo,
            doctorService,
            reports: reportsRepo,
            audits: auditsRepo,
            idempotency,
            nowSeconds: () => currentEpoch,
          });
          await expect(
            svcReassigned.createPrescription(
              doctorCaller,
              confirmedApptId,
              { medicines: [{ name: "DrugA", dosage: "1 mg", frequency: "OD", duration: "3 days" }] },
              { ipAddress: "127.0.0.1", requestId: "t3" }
            )
          ).rejects.toMatchObject({ statusCode: 403 });
        },
      },
      {
        name: "amend index 2 CAS -> 409 and unknown error rethrows",
        fn: async () => {
          const fakeRepo = {
            getById: async () => ({
              prescriptionId: rxId,
              appointmentId: confirmedApptId,
              patientId: "usr_patient_1",
              doctorId: "doc_1",
              currentVersion: 2,
              prescribedDate: "2026-12-12",
              medicines: [],
            }),
            amendWithTransaction: async () => {
              const { AppError } = await import("../../../backend/src/types/common.js");
              throw new AppError(409, "CONFLICT", "TransactionCanceledException", {
                cancellationReasons: ["None", "None", "ConditionalCheckFailed"],
              });
            },
          } as unknown as PrescriptionRepository;
          const svc = new PrescriptionService({
            prescriptions: fakeRepo,
            appointments: appointmentsRepo,
            doctors: doctorsRepo,
            doctorService,
            reports: reportsRepo,
            audits: auditsRepo,
            idempotency,
            nowSeconds: () => currentEpoch,
          });
          await expect(
            svc.amendPrescription(
              doctorCaller,
              confirmedApptId,
              rxId,
              {
                expectedVersion: 2,
                amendmentReason: "Concurrent CAS",
                medicines: [{ name: "DrugB", dosage: "1 mg", frequency: "OD", duration: "3 days" }],
              },
              { ipAddress: "127.0.0.1", requestId: "t4" }
            )
          ).rejects.toMatchObject({ statusCode: 409 });

          const errRepo = {
            ...fakeRepo,
            amendWithTransaction: async () => {
              throw new Error("Simulated transient network error");
            },
          } as unknown as PrescriptionRepository;
          const svcErr = new PrescriptionService({
            prescriptions: errRepo,
            appointments: appointmentsRepo,
            doctors: doctorsRepo,
            doctorService,
            reports: reportsRepo,
            audits: auditsRepo,
            idempotency,
            nowSeconds: () => currentEpoch,
          });
          await expect(
            svcErr.amendPrescription(
              doctorCaller,
              confirmedApptId,
              rxId,
              {
                expectedVersion: 2,
                amendmentReason: "Unknown error",
                medicines: [{ name: "DrugB", dosage: "1 mg", frequency: "OD", duration: "3 days" }],
              },
              { ipAddress: "127.0.0.1", requestId: "t5" }
            )
          ).rejects.toThrow("Simulated transient network error");
        },
      },
    ];

    for (const tc of txRaceTests) {
      await tc.fn();
    }
  });
});
