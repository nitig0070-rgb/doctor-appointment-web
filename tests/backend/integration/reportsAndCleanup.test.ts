import type { APIGatewayProxyEvent } from "aws-lambda";
import { beforeEach, describe, expect, it } from "vitest";
import { createReportCleanupHandler } from "../../../backend/src/handlers/reportCleanup.js";
import { createReportRoutes } from "../../../backend/src/handlers/reportRoutes.js";
import type { JwtVerifier } from "../../../backend/src/middleware/auth.js";
import { createApiRouter } from "../../../backend/src/middleware/http.js";
import { RateLimiter } from "../../../backend/src/middleware/rateLimit.js";
import type { CognitoAuthProvider } from "../../../backend/src/providers/cognitoAuthProvider.js";
import { AppointmentRepository } from "../../../backend/src/repositories/appointmentRepository.js";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import { IdempotencyService } from "../../../backend/src/repositories/idempotencyRepository.js";
import { ReportRepository } from "../../../backend/src/repositories/reportRepository.js";
import { UserRepository } from "../../../backend/src/repositories/userRepository.js";
import { MAX_REPORT_FILE_BYTES } from "../../../backend/src/security/sanitize.js";
import { AppointmentService } from "../../../backend/src/services/appointmentService.js";
import { DoctorService } from "../../../backend/src/services/doctorService.js";
import { ReportService } from "../../../backend/src/services/reportService.js";
import type { AuthenticatedUser } from "../../../backend/src/types/common.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";
import { MockS3StorageProvider } from "../helpers/mockS3Storage.js";

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const EXE_BYTES = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);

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

const TOKEN_TO_USER = new Map<string, AuthenticatedUser>([
  ["tok-patient-1", patientCaller],
  ["tok-patient-2", otherPatientCaller],
  ["tok-doc-1", doctorCaller],
  ["tok-doc-2", otherDoctorCaller],
  ["tok-admin-1", adminCaller],
]);

const testJwtVerifier: JwtVerifier = {
  async verify(token: string) {
    const caller = TOKEN_TO_USER.get(token);
    if (!caller) {
      throw new Error("Invalid test token");
    }
    return {
      sub: caller.userId,
      email: caller.email,
      "cognito:groups": caller.groups,
      ...(caller.doctorId ? { "custom:doctorId": caller.doctorId } : {}),
    };
  },
};

function makeHttpEvent(params: {
  method: string;
  path: string;
  caller: AuthenticatedUser;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
}): APIGatewayProxyEvent {
  const token =
    [...TOKEN_TO_USER.entries()].find(([, u]) => u.userId === params.caller.userId)?.[0] ??
    "invalid";

  return {
    httpMethod: params.method,
    path: params.path,
    resource: params.path,
    headers: {
      Origin: "http://localhost:3000",
      Authorization: `Bearer ${token}`,
      "X-Forwarded-For": "203.0.113.20",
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
      requestId: "req_test_1",
      requestTimeEpoch: Date.now(),
      resourceId: "res",
      resourcePath: params.path,
      identity: {
        sourceIp: "203.0.113.20",
      } as never,
      authorizer: null,
    },
  };
}

describe("Medical Reports Upload, Promotion, Security & Scheduled Cleanup", () => {
  let db: InMemoryDynamoDbAdapter;
  let storage: MockS3StorageProvider;
  let reportsRepo: ReportRepository;
  let auditsRepo: AuditRepository;
  let reportService: ReportService;
  let router: ReturnType<typeof createApiRouter>;
  let currentEpoch: number;
  let appointmentId: string;

  beforeEach(async () => {
    db = new InMemoryDynamoDbAdapter();
    storage = new MockS3StorageProvider();
    reportsRepo = new ReportRepository(db);
    auditsRepo = new AuditRepository(db);
    const doctorsRepo = new DoctorRepository(db);
    const usersRepo = new UserRepository(db);
    const appointmentsRepo = new AppointmentRepository(db, doctorsRepo);
    const idempotency = new IdempotencyService(db);
    const rateLimiter = new RateLimiter(db);

    currentEpoch = Math.floor(new Date("2026-12-10T09:00:00Z").getTime() / 1000);
    const nowClock = () => currentEpoch;
    const nowDate = new Date(currentEpoch * 1000);

    const stubCognito = {
      addUserToGroup: async () => undefined,
      removeUserFromGroup: async () => undefined,
    } as unknown as CognitoAuthProvider;

    const doctorService = new DoctorService({
      doctors: doctorsRepo,
      users: usersRepo,
      cognito: stubCognito,
      audit: auditsRepo,
      nowSeconds: nowClock,
    });

    const appointmentService = new AppointmentService({
      appointments: appointmentsRepo,
      doctors: doctorsRepo,
      doctorService,
      users: usersRepo,
      audit: auditsRepo,
      idempotency,
      nowSeconds: nowClock,
    });

    await usersRepo.createUserProfile({
      userId: "usr_patient_1",
      email: "patient1@example.com",
      name: "Patient One",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "APPROVED",
      now: nowDate,
    });
    await usersRepo.createUserProfile({
      userId: otherPatientCaller.userId,
      email: otherPatientCaller.email,
      name: "Patient Two",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "APPROVED",
      now: nowDate,
    });
    await usersRepo.createUserProfile({
      userId: adminCaller.userId,
      email: adminCaller.email,
      name: "Admin One",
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

    await doctorService.createDoctorSlot(
      doctorCaller,
      {
        date: "2026-12-12",
        startTime: "10:00",
        endTime: "10:30",
      },
      { ipAddress: "203.0.113.20", requestId: "req_slot_1" }
    );

    const booked = await appointmentService.bookAppointment(
      patientCaller,
      {
        doctorId: "doc_1",
        date: "2026-12-12",
        startTime: "10:00",
        reason: "Follow-up lab review",
      },
      { ipAddress: "203.0.113.20", requestId: "req_appt_1" }
    );
    appointmentId = booked.appointment.appointmentId;

    reportService = new ReportService({
      reports: reportsRepo,
      appointments: appointmentsRepo,
      doctorService,
      storage,
      audits: auditsRepo,
      rateLimiter,
      nowSeconds: () => currentEpoch,
    });

    router = createApiRouter({
      routes: createReportRoutes(reportService),
      jwtVerifier: testJwtVerifier,
      users: usersRepo,
      corsOrigin: "http://localhost:3000",
    });
  });

  it("completes full upload -> immutable promotion -> staging cleanup -> list -> download flow without leaking S3 internals", async () => {
    const presignRes = await router(
      makeHttpEvent({
        method: "POST",
        path: `/appointments/${appointmentId}/reports/upload-url`,
        caller: patientCaller,
        body: {
          fileName: "../../blood\\panel?.pdf",
          contentType: "application/pdf",
          sizeBytes: PDF_BYTES.byteLength,
        },
      })
    );
    expect(presignRes.statusCode).toBe(201);
    const presignBody = JSON.parse(presignRes.body) as {
      report: { reportId: string; status: string; fileName: string; stagingKey?: string };
      uploadUrl: string;
      requiredHeaders: Record<string, string>;
    };

    const reportId = presignBody.report.reportId;
    expect(presignBody.report.status).toBe("PENDING_UPLOAD");
    expect(presignBody.report.stagingKey).toBeUndefined();
    expect(presignBody.requiredHeaders["If-None-Match"]).toBe("*");

    const stagingKey = `staging/reports/${appointmentId}/${reportId}.pdf`;
    const validatedKey = `validated/reports/${appointmentId}/${reportId}.pdf`;

    storage.simulateClientPut({
      key: stagingKey,
      body: PDF_BYTES,
      headers: presignBody.requiredHeaders,
    });

    // Reusing the same pre-signed PUT URL must fail with 412 PreconditionFailed
    expect(() =>
      storage.simulateClientPut({
        key: stagingKey,
        body: EXE_BYTES,
        headers: presignBody.requiredHeaders,
      })
    ).toThrow(/412/);

    const confirmRes = await router(
      makeHttpEvent({
        method: "POST",
        path: `/appointments/${appointmentId}/reports/${reportId}/confirm`,
        caller: patientCaller,
      })
    );
    expect(confirmRes.statusCode).toBe(200);
    const confirmBody = JSON.parse(confirmRes.body) as {
      report: { status: string; actualSizeBytes: number; confirmedAt?: string };
      idempotent: boolean;
    };
    expect(confirmBody.idempotent).toBe(false);
    expect(confirmBody.report.status).toBe("CONFIRMED");
    expect(confirmBody.report.actualSizeBytes).toBe(PDF_BYTES.byteLength);
    expect(confirmBody.report.confirmedAt).toBeTruthy();

    // Immutable validated key exists, staging deleted
    expect(storage.objects.has(validatedKey)).toBe(true);
    expect(storage.objects.has(stagingKey)).toBe(false);

    // Repeated confirm is idempotent and performs no extra S3 checks or audit entries
    const headsBeforeRepeat = storage.headCallCount;
    const auditsBeforeRepeat = await auditsRepo.queryLogs({ entityId: reportId });
    const repeatConfirm = await router(
      makeHttpEvent({
        method: "POST",
        path: `/appointments/${appointmentId}/reports/${reportId}/confirm`,
        caller: patientCaller,
      })
    );
    expect(repeatConfirm.statusCode).toBe(200);
    expect(JSON.parse(repeatConfirm.body)).toMatchObject({ idempotent: true });
    expect(storage.headCallCount).toBe(headsBeforeRepeat);
    const auditsAfterRepeat = await auditsRepo.queryLogs({ entityId: reportId });
    expect(auditsAfterRepeat.items).toHaveLength(auditsBeforeRepeat.items.length);

    // Assigned doctor downloads validated object; audit omits downloadUrl & internal S3 keys
    const dlRes = await router(
      makeHttpEvent({
        method: "GET",
        path: `/appointments/${appointmentId}/reports/${reportId}/download-url`,
        caller: doctorCaller,
      })
    );
    expect(dlRes.statusCode).toBe(200);
    const dlBody = JSON.parse(dlRes.body) as { downloadUrl: string };
    expect(dlBody.downloadUrl).toContain(validatedKey);
    expect(dlBody.downloadUrl).toContain("attachment");

    const allAudits = await auditsRepo.queryLogs({ entityId: reportId });
    const serializedAudits = JSON.stringify(allAudits.items);
    expect(serializedAudits).not.toContain("uploadUrl");
    expect(serializedAudits).not.toContain("downloadUrl");
    expect(serializedAudits).not.toContain("stagingKey");
    expect(serializedAudits).not.toContain("validatedKey");
  });

  it("enforces strict RBAC including blocking ADMIN from download-url while permitting listReports", async () => {
    const presign = await reportService.requestUploadUrl(patientCaller, appointmentId, {
      fileName: "scan.jpg",
      contentType: "image/jpeg",
      sizeBytes: JPEG_BYTES.byteLength,
    });
    const reportId = presign.report.reportId;
    storage.simulateClientPut({
      key: `staging/reports/${appointmentId}/${reportId}.jpg`,
      body: JPEG_BYTES,
      headers: presign.requiredHeaders,
    });
    await reportService.confirmUpload(patientCaller, appointmentId, reportId);

    // Admin can list metadata (sanitized)
    const adminList = await router(
      makeHttpEvent({
        method: "GET",
        path: `/appointments/${appointmentId}/reports`,
        caller: adminCaller,
      })
    );
    expect(adminList.statusCode).toBe(200);
    expect(JSON.parse(adminList.body).items).toHaveLength(1);
    expect(adminList.body).not.toContain("validatedKey");
    expect(adminList.body).not.toContain("stagingKey");

    // Admin is STRICTLY blocked from download-url
    const adminDl = await router(
      makeHttpEvent({
        method: "GET",
        path: `/appointments/${appointmentId}/reports/${reportId}/download-url`,
        caller: adminCaller,
      })
    );
    expect(adminDl.statusCode).toBe(403);

    // Other patient & unassigned doctor blocked from list and download
    const otherPatientList = await router(
      makeHttpEvent({
        method: "GET",
        path: `/appointments/${appointmentId}/reports`,
        caller: otherPatientCaller,
      })
    );
    expect(otherPatientList.statusCode).toBe(403);

    const otherDoctorDl = await router(
      makeHttpEvent({
        method: "GET",
        path: `/appointments/${appointmentId}/reports/${reportId}/download-url`,
        caller: otherDoctorCaller,
      })
    );
    expect(otherDoctorDl.statusCode).toBe(403);
  });

  it("rejects magic-byte mismatch and oversized >5 MiB S3 uploads before promotion", async () => {
    const presign1 = await reportService.requestUploadUrl(patientCaller, appointmentId, {
      fileName: "report.pdf",
      contentType: "application/pdf",
      sizeBytes: 1024,
    });
    const rpt1 = presign1.report.reportId;
    const staging1 = `staging/reports/${appointmentId}/${rpt1}.pdf`;
    storage.simulateClientPut({
      key: staging1,
      body: EXE_BYTES,
      headers: presign1.requiredHeaders,
    });

    await expect(
      reportService.confirmUpload(patientCaller, appointmentId, rpt1)
    ).rejects.toMatchObject({ statusCode: 415, code: "UNSUPPORTED_MEDIA_TYPE" });

    expect(storage.objects.has(`validated/reports/${appointmentId}/${rpt1}.pdf`)).toBe(false);
    expect(storage.objects.has(staging1)).toBe(false);
    expect((await reportsRepo.getById(appointmentId, rpt1))?.status).toBe("REJECTED_CONTENT");

    // Oversized S3 object bypassing declared size
    const presign2 = await reportService.requestUploadUrl(patientCaller, appointmentId, {
      fileName: "big.pdf",
      contentType: "application/pdf",
      sizeBytes: 1024,
    });
    const rpt2 = presign2.report.reportId;
    const staging2 = `staging/reports/${appointmentId}/${rpt2}.pdf`;
    const oversized = new Uint8Array(MAX_REPORT_FILE_BYTES + 1);
    oversized.set(PDF_BYTES, 0);
    storage.simulateClientPut({
      key: staging2,
      body: oversized,
      headers: presign2.requiredHeaders,
    });

    await expect(
      reportService.confirmUpload(patientCaller, appointmentId, rpt2)
    ).rejects.toMatchObject({ statusCode: 413, code: "PAYLOAD_TOO_LARGE" });

    expect(storage.objects.has(`validated/reports/${appointmentId}/${rpt2}.pdf`)).toBe(false);
    expect(storage.objects.has(staging2)).toBe(false);
  });

  it("handles concurrent confirmations without duplicate audits, and recovers stale CONFIRMING leases without overwriting validated objects", async () => {
    const presign = await reportService.requestUploadUrl(patientCaller, appointmentId, {
      fileName: "concurrent.pdf",
      contentType: "application/pdf",
      sizeBytes: PDF_BYTES.byteLength,
    });
    const reportId = presign.report.reportId;
    const stagingKey = `staging/reports/${appointmentId}/${reportId}.pdf`;
    const validatedKey = `validated/reports/${appointmentId}/${reportId}.pdf`;

    storage.simulateClientPut({
      key: stagingKey,
      body: PDF_BYTES,
      headers: presign.requiredHeaders,
    });

    const [res1, res2] = await Promise.allSettled([
      reportService.confirmUpload(patientCaller, appointmentId, reportId),
      reportService.confirmUpload(patientCaller, appointmentId, reportId),
    ]);

    const fulfilled = [res1, res2].filter((r) => r.status === "fulfilled");
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    const audits = await auditsRepo.queryLogs({ entityId: reportId });
    const confirmAudits = audits.items.filter(
      (item) => item.action === "REPORT_UPLOADED"
    );
    expect(confirmAudits).toHaveLength(1);

    // Case B: stale CONFIRMING record where validatedKey already exists
    const presignStale = await reportService.requestUploadUrl(
      patientCaller,
      appointmentId,
      {
        fileName: "stale.pdf",
        contentType: "application/pdf",
        sizeBytes: PDF_BYTES.byteLength,
      }
    );
    const staleId = presignStale.report.reportId;
    const staleStaging = `staging/reports/${appointmentId}/${staleId}.pdf`;
    const staleValidated = `validated/reports/${appointmentId}/${staleId}.pdf`;

    // Simulate crashed confirm worker: acquired lease + copied to validatedKey, died before DB update
    await reportsRepo.acquireConfirmationLease({
      appointmentId,
      reportId: staleId,
      nowEpoch: currentEpoch,
      leaseSeconds: 30,
      nowIso: new Date(currentEpoch * 1000).toISOString(),
    });
    const originalValidated = storage.seedObject({
      key: staleValidated,
      body: PDF_BYTES,
      contentType: "application/pdf",
    });
    storage.seedObject({
      key: staleStaging,
      body: PDF_BYTES,
      contentType: "application/pdf",
    });

    // Advance clock past lease expiry (31s later)
    currentEpoch += 31;
    const copiesBeforeRecovery = storage.copyCallCount;
    const recovered = await reportService.confirmUpload(
      patientCaller,
      appointmentId,
      staleId
    );
    expect(recovered.report.status).toBe("CONFIRMED");
    // Must adopt existing validated object without overwriting via CopyObject
    expect(storage.copyCallCount).toBe(copiesBeforeRecovery);
    expect(
      (await reportsRepo.getById(appointmentId, staleId))?.validatedVersionId
    ).toBe(originalValidated.versionId);
    expect(storage.objects.has(staleStaging)).toBe(false);
  });

  it("releases lease to PENDING_UPLOAD on missing staging object ONLY if validated object does not exist", async () => {
    const presign = await reportService.requestUploadUrl(patientCaller, appointmentId, {
      fileName: "retry.pdf",
      contentType: "application/pdf",
      sizeBytes: PDF_BYTES.byteLength,
    });
    const reportId = presign.report.reportId;

    await expect(
      reportService.confirmUpload(patientCaller, appointmentId, reportId)
    ).rejects.toMatchObject({ statusCode: 400 });

    const recordAfterMiss = await reportsRepo.getById(appointmentId, reportId);
    expect(recordAfterMiss?.status).toBe("PENDING_UPLOAD");

    // Patient now uploads and confirms cleanly
    storage.simulateClientPut({
      key: `staging/reports/${appointmentId}/${reportId}.pdf`,
      body: PDF_BYTES,
      headers: presign.requiredHeaders,
    });
    const ok = await reportService.confirmUpload(patientCaller, appointmentId, reportId);
    expect(ok.report.status).toBe("CONFIRMED");
  });

  it("preserves CONFIRMED and enqueues only ORPHAN_STAGING_DELETE when staging delete fails, and supports paginated cleanup + retries + exhaustion", async () => {
    const presignConfirmed = await reportService.requestUploadUrl(
      patientCaller,
      appointmentId,
      {
        fileName: "orphan.pdf",
        contentType: "application/pdf",
        sizeBytes: PDF_BYTES.byteLength,
      }
    );
    const confirmedId = presignConfirmed.report.reportId;
    const orphanStagingKey = `staging/reports/${appointmentId}/${confirmedId}.pdf`;
    const orphanValidatedKey = `validated/reports/${appointmentId}/${confirmedId}.pdf`;
    storage.simulateClientPut({
      key: orphanStagingKey,
      body: PDF_BYTES,
      headers: presignConfirmed.requiredHeaders,
    });
    storage.failDeleteForKey(orphanStagingKey, 1);

    const confirmRes = await reportService.confirmUpload(
      patientCaller,
      appointmentId,
      confirmedId
    );
    expect(confirmRes.report.status).toBe("CONFIRMED");
    expect(storage.objects.has(orphanValidatedKey)).toBe(true);
    expect(storage.objects.has(orphanStagingKey)).toBe(true);

    const pendingTasks = await reportsRepo.listDuePendingCleanupTasks({
      nowEpoch: currentEpoch + 1000,
    });
    expect(pendingTasks.items).toHaveLength(1);
    expect(pendingTasks.items[0]?.taskType).toBe("ORPHAN_STAGING_DELETE");

    // Create 3 expired uploads, one of which fails persistently (maxAttempts = 5)
    const expiredIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const p = await reportService.requestUploadUrl(patientCaller, appointmentId, {
        fileName: `expired-${i}.pdf`,
        contentType: "application/pdf",
        sizeBytes: PDF_BYTES.byteLength,
      });
      expiredIds.push(p.report.reportId);
      storage.simulateClientPut({
        key: `staging/reports/${appointmentId}/${p.report.reportId}.pdf`,
        body: PDF_BYTES,
        headers: p.requiredHeaders,
      });
    }

    const persistentFailKey = `staging/reports/${appointmentId}/${expiredIds[0]!}.pdf`;
    storage.failDeleteForKey(persistentFailKey, 10);

    // Advance past 300s presign expiry
    currentEpoch += 400;

    // Page-limited sweep (pageSize=2, maxPages=1) leaves remaining items for next sweep
    const partialSweep = await reportService.runCleanupSweep({
      pageSize: 2,
      maxPages: 1,
    });
    expect(partialSweep.pagesScanned).toBe(1);
    expect(partialSweep.hasMore).toBe(true);

    // Subsequent sweeps drive retry backoff to exhaustion for persistentFailKey and complete others
    const cleanupLambda = createReportCleanupHandler(reportService);
    for (let step = 0; step < 6; step += 1) {
      currentEpoch += 1000;
      await cleanupLambda();
    }

    // Confirmed report & validated object remain completely intact; orphan staging deleted
    expect((await reportsRepo.getById(appointmentId, confirmedId))?.status).toBe(
      "CONFIRMED"
    );
    expect(storage.objects.has(orphanValidatedKey)).toBe(true);
    expect(storage.objects.has(orphanStagingKey)).toBe(false);

    // Create a fresh pending upload to verify exact expiresAt===nowEpoch boundary is not prematurely deleted
    const boundaryPresign = await reportService.requestUploadUrl(
      patientCaller,
      appointmentId,
      {
        fileName: "boundary.pdf",
        contentType: "application/pdf",
        sizeBytes: PDF_BYTES.byteLength,
      }
    );
    const boundaryId = boundaryPresign.report.reportId;
    const boundaryStagingKey = `staging/reports/${appointmentId}/${boundaryId}.pdf`;
    storage.simulateClientPut({
      key: boundaryStagingKey,
      body: PDF_BYTES,
      headers: boundaryPresign.requiredHeaders,
    });
    currentEpoch = boundaryPresign.report.expiresAt;
    const boundarySweep = await reportService.runCleanupSweep();
    expect(boundarySweep.skipped).toBe(1);
    expect(storage.objects.has(boundaryStagingKey)).toBe(true);
    const boundaryConfirm = await reportService.confirmUpload(
      patientCaller,
      appointmentId,
      boundaryId
    );
    expect(boundaryConfirm.report.status).toBe("CONFIRMED");

    // Exhausted task preserved in REPORT_CLEANUP#EXHAUSTED, pending queue empty
    const remainingPending = await reportsRepo.listDuePendingCleanupTasks({
      nowEpoch: currentEpoch + 10_000,
    });
    expect(remainingPending.items).toEqual([]);

    const exhausted = await reportsRepo.listExhaustedTasks();
    expect(exhausted.items).toHaveLength(1);
    expect(exhausted.items[0]?.reportId).toBe(expiredIds[0]);
    expect(exhausted.items[0]?.attemptCount).toBe(5);
  });

  it("automatically reconciles stale CONFIRMING reports via cleanup sweeper when CopyObject succeeded before Lambda crash without patient retry", async () => {
    const presign = await reportService.requestUploadUrl(patientCaller, appointmentId, {
      fileName: "crashed-after-copy.pdf",
      contentType: "application/pdf",
      sizeBytes: PDF_BYTES.byteLength,
    });
    const reportId = presign.report.reportId;
    const stagingKey = `staging/reports/${appointmentId}/${reportId}.pdf`;
    const validatedKey = `validated/reports/${appointmentId}/${reportId}.pdf`;

    storage.simulateClientPut({
      key: stagingKey,
      body: PDF_BYTES,
      headers: presign.requiredHeaders,
    });

    // Simulate Lambda acquiring confirmation lease + executing CopyObject, then crashing before DynamoDB finalize
    await reportsRepo.acquireConfirmationLease({
      appointmentId,
      reportId,
      nowEpoch: currentEpoch,
      leaseSeconds: 30,
      nowIso: new Date(currentEpoch * 1000).toISOString(),
    });
    const stagingHead = await storage.headObject(stagingKey);
    const promoted = await storage.promoteObjectAtomically({
      sourceKey: stagingKey,
      destinationKey: validatedKey,
      expectedSourceETag: stagingHead?.eTag,
      contentType: "application/pdf",
      metadata: { appointmentid: appointmentId, reportid: reportId },
    });

    // Advance past both 30s lease expiry and 300s task schedule (NO patient retry happens!)
    currentEpoch += 301;
    const copyCountBeforeSweep = storage.copyCallCount;
    const sweepResult = await createReportCleanupHandler(reportService)();
    expect(sweepResult.completed).toBe(1);
    expect(sweepResult.rescheduled).toBe(0);
    // Validated object is NOT overwritten or re-copied
    expect(storage.copyCallCount).toBe(copyCountBeforeSweep);
    expect(storage.objects.has(validatedKey)).toBe(true);
    expect(storage.objects.has(stagingKey)).toBe(false);

    const reconciled = await reportsRepo.getById(appointmentId, reportId);
    expect(reconciled?.status).toBe("CONFIRMED");
    expect(reconciled?.validatedETag).toBe(promoted.eTag);
    expect(reconciled?.validatedVersionId).toBe(promoted.versionId);
    expect(reconciled?.actualSizeBytes).toBe(PDF_BYTES.byteLength);

    // Pending cleanup queue is empty and REPORT_UPLOADED audit emitted exactly once
    const remainingTasks = await reportsRepo.listDuePendingCleanupTasks({
      nowEpoch: currentEpoch + 10_000,
    });
    expect(remainingTasks.items).toEqual([]);

    const auditsBeforeLateRetry = await auditsRepo.queryLogs({ entityId: reportId });
    expect(
      auditsBeforeLateRetry.items.filter((a) => a.action === "REPORT_UPLOADED")
    ).toHaveLength(1);

    // If patient later calls POST /confirm, it returns idempotent 200 without duplicating audit
    const lateRetry = await reportService.confirmUpload(
      patientCaller,
      appointmentId,
      reportId
    );
    expect(lateRetry.idempotent).toBe(true);
    expect(lateRetry.report.status).toBe("CONFIRMED");

    const auditsAfterLateRetry = await auditsRepo.queryLogs({ entityId: reportId });
    expect(
      auditsAfterLateRetry.items.filter((a) => a.action === "REPORT_UPLOADED")
    ).toHaveLength(1);

    // Also verify invalid/tampered validated object in stale CONFIRMING is rejected rather than confirmed
    const corruptPresign = await reportService.requestUploadUrl(
      patientCaller,
      appointmentId,
      {
        fileName: "tampered.pdf",
        contentType: "application/pdf",
        sizeBytes: EXE_BYTES.byteLength,
      }
    );
    const corruptId = corruptPresign.report.reportId;
    await reportsRepo.acquireConfirmationLease({
      appointmentId,
      reportId: corruptId,
      nowEpoch: currentEpoch,
      leaseSeconds: 30,
      nowIso: new Date(currentEpoch * 1000).toISOString(),
    });
    storage.seedObject({
      key: `staging/reports/${appointmentId}/${corruptId}.pdf`,
      body: EXE_BYTES,
      contentType: "application/pdf",
    });
    storage.seedObject({
      key: `validated/reports/${appointmentId}/${corruptId}.pdf`,
      body: EXE_BYTES,
      contentType: "application/pdf",
    });

    currentEpoch += 301;
    await createReportCleanupHandler(reportService)();
    expect((await reportsRepo.getById(appointmentId, corruptId))?.status).toBe(
      "REJECTED_CONTENT"
    );
  });
});
