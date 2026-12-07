import type { APIGatewayProxyEvent } from "aws-lambda";
import { beforeEach, describe, expect, it } from "vitest";
import { createRestRouterHandler } from "../../../backend/src/handlers/restRouter.js";
import { loadBackendConfig } from "../../../backend/src/config/env.js";
import { createSecretsLoader } from "../../../backend/src/config/secrets.js";
import type { JwtVerifier } from "../../../backend/src/middleware/auth.js";
import { RateLimiter } from "../../../backend/src/middleware/rateLimit.js";
import { computeCheckoutSignature } from "../../../backend/src/providers/razorpayProvider.js";
import { NoopWebSocketPublisher } from "../../../backend/src/providers/websocketProvider.js";
import { AppointmentRepository } from "../../../backend/src/repositories/appointmentRepository.js";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import { IdempotencyService } from "../../../backend/src/repositories/idempotencyRepository.js";
import { NotificationRepository } from "../../../backend/src/repositories/notificationRepository.js";
import { PaymentRepository } from "../../../backend/src/repositories/paymentRepository.js";
import { PrescriptionRepository } from "../../../backend/src/repositories/prescriptionRepository.js";
import { ReportRepository } from "../../../backend/src/repositories/reportRepository.js";
import { UserRepository } from "../../../backend/src/repositories/userRepository.js";
import { AppointmentService } from "../../../backend/src/services/appointmentService.js";
import { AdminService } from "../../../backend/src/services/adminService.js";
import { AuthService } from "../../../backend/src/services/authService.js";
import { DoctorService } from "../../../backend/src/services/doctorService.js";
import { NotificationService } from "../../../backend/src/services/notificationService.js";
import { PaymentService } from "../../../backend/src/services/paymentService.js";
import { PrescriptionService } from "../../../backend/src/services/prescriptionService.js";
import { ReportService } from "../../../backend/src/services/reportService.js";
import type { AuthenticatedUser } from "../../../backend/src/types/common.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";
import {
  InMemoryEmailProvider,
  LocalCognitoTestHarness,
} from "../helpers/mockCognitoAndEmail.js";
import { InMemoryRazorpayTestHarness } from "../helpers/mockRazorpay.js";
import { MockS3StorageProvider } from "../helpers/mockS3Storage.js";

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
const SESSION_KEY = "test-session-encryption-key-must-be-at-least-32-chars";

const patientCaller: AuthenticatedUser = {
  userId: "usr_patient_1",
  email: "patient1@example.com",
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

const adminCaller: AuthenticatedUser = {
  userId: "usr_admin_1",
  email: "admin@example.com",
  role: "ADMIN",
  groups: ["ADMIN"],
};

const TOKEN_MAP = new Map<string, AuthenticatedUser>([
  ["tok-patient-1", patientCaller],
  ["tok-doc-1", doctorCaller],
  ["tok-admin-1", adminCaller],
]);

const testJwtVerifier: JwtVerifier = {
  async verify(token: string) {
    const user = TOKEN_MAP.get(token);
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
  caller?: AuthenticatedUser;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
}): APIGatewayProxyEvent {
  const token = params.caller
    ? [...TOKEN_MAP.entries()].find(([, u]) => u.userId === params.caller!.userId)?.[0]
    : undefined;

  return {
    httpMethod: params.method,
    path: params.path,
    resource: params.path,
    headers: {
      Origin: "http://localhost:3000",
      "X-Forwarded-For": "203.0.113.42",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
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
      requestId: "req_unified_1",
      requestTimeEpoch: Date.now(),
      resourceId: "res",
      resourcePath: params.path,
      identity: { sourceIp: "203.0.113.42" } as never,
      authorizer: null,
    },
  };
}

describe("Unified REST Router Entrypoint Integration", () => {
  let storage: MockS3StorageProvider;
  let razorpayHarness: InMemoryRazorpayTestHarness;
  let unifiedHandler: ReturnType<typeof createRestRouterHandler>;
  let appointmentId: string;
  let epoch: number;
  const rzpKeySecret = "rzp_test_key_secret_unified_0123456789";

  beforeEach(async () => {
    const db = new InMemoryDynamoDbAdapter();
    storage = new MockS3StorageProvider();
    razorpayHarness = new InMemoryRazorpayTestHarness();
    const emailProvider = new InMemoryEmailProvider();
    const cognito = new LocalCognitoTestHarness({
      emailProvider,
      hmacSecret: "hmac-secret-test-value-at-least-32-chars-long",
    });

    const users = new UserRepository(db);
    const doctors = new DoctorRepository(db);
    const appointments = new AppointmentRepository(db, doctors);
    const reports = new ReportRepository(db);
    const audit = new AuditRepository(db);
    const prescriptions = new PrescriptionRepository(db, audit);
    const payments = new PaymentRepository(db, audit);
    const notifications = new NotificationRepository(db);
    const idempotency = new IdempotencyService(db);
    const rateLimiter = new RateLimiter(db);

    const secretsLoader = createSecretsLoader({
      config: loadBackendConfig({
        NODE_ENV: "test",
        RAZORPAY_KEY_ID: razorpayHarness.keyId,
        RAZORPAY_KEY_SECRET: rzpKeySecret,
        RAZORPAY_WEBHOOK_SECRET: "whsec_unified_router_0123456789",
      }),
    });

    epoch = Math.floor(new Date("2026-12-10T09:00:00Z").getTime() / 1000);
    const nowDate = new Date(epoch * 1000);
    const nowSeconds = () => epoch;

    let notificationService!: NotificationService;
    const emitOutbox = async (outboxId: string) => {
      await notificationService.processOutboxEvent(outboxId);
    };

    const authService = new AuthService({
      users,
      cognito,
      audit,
      rateLimiter,
      sessionEncryptionKey: SESSION_KEY,
      nowSeconds,
    });
    const doctorService = new DoctorService({
      doctors,
      users,
      cognito,
      audit,
      nowSeconds,
      onNotificationOutboxCreated: emitOutbox,
    });
    notificationService = new NotificationService({
      notifications,
      users,
      doctors,
      doctorService,
      audits: audit,
      wsPublisher: new NoopWebSocketPublisher(),
      idempotency,
      rateLimiter,
      enableNotificationEmails: false,
      wsEndpoint: "wss://ws.example.com/prod",
      nowSeconds,
    });
    const appointmentService = new AppointmentService({
      appointments,
      doctors,
      doctorService,
      users,
      audit,
      idempotency,
      nowSeconds,
      onNotificationOutboxCreated: emitOutbox,
    });
    const reportService = new ReportService({
      reports,
      appointments,
      doctorService,
      storage,
      audits: audit,
      rateLimiter,
      nowSeconds,
      onNotificationOutboxCreated: emitOutbox,
    });
    const prescriptionService = new PrescriptionService({
      prescriptions,
      appointments,
      doctors,
      doctorService,
      reports,
      audits: audit,
      idempotency,
      rateLimiter,
      nowSeconds,
      onNotificationOutboxCreated: emitOutbox,
    });
    const paymentService = new PaymentService({
      payments,
      appointments,
      doctorService,
      audits: audit,
      idempotency,
      razorpay: razorpayHarness,
      secretsLoader,
      rateLimiter,
      nowSeconds,
      onNotificationOutboxCreated: emitOutbox,
    });
    const adminService = new AdminService({
      appointments,
      audit,
      nowSeconds,
    });

    await users.createUserProfile({
      userId: patientCaller.userId,
      name: "Patient One",
      email: patientCaller.email,
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "APPROVED",
      now: nowDate,
    });
    await users.createUserProfile({
      userId: adminCaller.userId,
      name: "Admin One",
      email: adminCaller.email,
      role: "ADMIN",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
      now: nowDate,
    });

    await doctors.onboardDoctorTransaction({
      doctorId: "doc_1",
      userId: doctorCaller.userId,
      email: doctorCaller.email,
      name: "Dr. One",
      specialty: "Cardiology",
      qualifications: "MD",
      experienceYears: 10,
      consultationFeeInr: 700,
      nowIso: nowDate.toISOString(),
    });
    await doctors.updateApprovalTransaction({
      doctorId: "doc_1",
      userId: doctorCaller.userId,
      approvalStatus: "APPROVED",
      expectedVersion: 1,
      nowIso: nowDate.toISOString(),
    });

    unifiedHandler = createRestRouterHandler({
      authService,
      doctorService,
      appointmentService,
      reportService,
      prescriptionService,
      paymentService,
      notificationService,
      adminService,
      jwtVerifier: testJwtVerifier,
      users,
      corsOrigin: "http://localhost:3000",
    });

    const slotRes = await unifiedHandler(
      makeEvent({
        method: "POST",
        path: "/doctor/slots",
        caller: doctorCaller,
        body: { date: "2026-12-12", startTime: "10:00", endTime: "10:30" },
      })
    );
    expect(slotRes.statusCode).toBe(201);

    const apptRes = await unifiedHandler(
      makeEvent({
        method: "POST",
        path: "/appointments",
        caller: patientCaller,
        body: {
          doctorId: "doc_1",
          date: "2026-12-12",
          startTime: "10:00",
          reason: "Router report verification",
        },
      })
    );
    expect(apptRes.statusCode).toBe(201);
    appointmentId = (JSON.parse(apptRes.body) as { appointment: { appointmentId: string } })
      .appointment.appointmentId;
  });

  it("dispatches all four report endpoints with auth/RBAC enforcement alongside doctor and appointment routes", async () => {
    // 1. Unauthenticated request blocked cleanly by unified middleware
    const unauthRes = await unifiedHandler(
      makeEvent({
        method: "POST",
        path: `/appointments/${appointmentId}/reports/upload-url`,
        body: {
          fileName: "lab.pdf",
          contentType: "application/pdf",
          sizeBytes: PDF_BYTES.byteLength,
        },
      })
    );
    expect(unauthRes.statusCode).toBe(401);

    // 2. Doctor cannot create patient upload URLs (403)
    const docUploadRes = await unifiedHandler(
      makeEvent({
        method: "POST",
        path: `/appointments/${appointmentId}/reports/upload-url`,
        caller: doctorCaller,
        body: {
          fileName: "lab.pdf",
          contentType: "application/pdf",
          sizeBytes: PDF_BYTES.byteLength,
        },
      })
    );
    expect(docUploadRes.statusCode).toBe(403);

    // 3. Patient presigns via unified handler
    const presignRes = await unifiedHandler(
      makeEvent({
        method: "POST",
        path: `/appointments/${appointmentId}/reports/upload-url`,
        caller: patientCaller,
        body: {
          fileName: "lab.pdf",
          contentType: "application/pdf",
          sizeBytes: PDF_BYTES.byteLength,
        },
      })
    );
    expect(presignRes.statusCode).toBe(201);
    const presigned = JSON.parse(presignRes.body) as {
      report: { reportId: string; status: string };
      requiredHeaders: Record<string, string>;
    };
    const reportId = presigned.report.reportId;

    storage.simulateClientPut({
      key: `staging/reports/${appointmentId}/${reportId}.pdf`,
      body: PDF_BYTES,
      headers: presigned.requiredHeaders,
    });

    // 4. Patient confirms via unified handler
    const confirmRes = await unifiedHandler(
      makeEvent({
        method: "POST",
        path: `/appointments/${appointmentId}/reports/${reportId}/confirm`,
        caller: patientCaller,
      })
    );
    expect(confirmRes.statusCode).toBe(200);
    expect(JSON.parse(confirmRes.body)).toMatchObject({
      report: { reportId, status: "CONFIRMED" },
    });

    // 5. Admin lists metadata (200) but is blocked from download-url (403)
    const adminListRes = await unifiedHandler(
      makeEvent({
        method: "GET",
        path: `/appointments/${appointmentId}/reports`,
        caller: adminCaller,
      })
    );
    expect(adminListRes.statusCode).toBe(200);
    expect(JSON.parse(adminListRes.body).items).toHaveLength(1);

    const adminDlRes = await unifiedHandler(
      makeEvent({
        method: "GET",
        path: `/appointments/${appointmentId}/reports/${reportId}/download-url`,
        caller: adminCaller,
      })
    );
    expect(adminDlRes.statusCode).toBe(403);

    // 6. Approved assigned doctor gets download URL (200)
    const docDlRes = await unifiedHandler(
      makeEvent({
        method: "GET",
        path: `/appointments/${appointmentId}/reports/${reportId}/download-url`,
        caller: doctorCaller,
      })
    );
    expect(docDlRes.statusCode).toBe(200);
    expect(JSON.parse(docDlRes.body).downloadUrl).toContain(
      `validated/reports/${appointmentId}/${reportId}.pdf`
    );

    // 7. Advance clock to appointment day (2026-12-12 IST), confirm appointment, and exercise all prescription endpoints
    epoch = Math.floor(new Date("2026-12-12T05:45:00Z").getTime() / 1000);
    const confirmApptRes = await unifiedHandler(
      makeEvent({
        method: "PATCH",
        path: `/appointments/${appointmentId}/status`,
        caller: doctorCaller,
        body: { status: "CONFIRMED" },
      })
    );
    expect(confirmApptRes.statusCode).toBe(200);

    const createRxRes = await unifiedHandler(
      makeEvent({
        method: "POST",
        path: `/appointments/${appointmentId}/prescriptions`,
        caller: doctorCaller,
        body: {
          medicines: [{ name: "Atorvastatin", dosage: "10 mg", frequency: "HS", duration: "30 days" }],
          prescribedDate: "2026-12-12",
          referencedReportIds: [reportId],
        },
      })
    );
    expect(createRxRes.statusCode).toBe(201);
    const rxId = (JSON.parse(createRxRes.body) as { prescription: { prescriptionId: string } })
      .prescription.prescriptionId;

    const amendRxRes = await unifiedHandler(
      makeEvent({
        method: "POST",
        path: `/appointments/${appointmentId}/prescriptions/${rxId}/amend`,
        caller: doctorCaller,
        body: {
          expectedVersion: 1,
          amendmentReason: "Adjust after lab review",
          medicines: [{ name: "Atorvastatin", dosage: "20 mg", frequency: "HS", duration: "30 days" }],
          prescribedDate: "2026-12-12",
        },
      })
    );
    expect(amendRxRes.statusCode).toBe(200);

    expect(
      (
        await unifiedHandler(
          makeEvent({
            method: "GET",
            path: `/appointments/${appointmentId}/prescriptions/${rxId}`,
            caller: patientCaller,
          })
        )
      ).statusCode
    ).toBe(200);

    const adminRxVersions = await unifiedHandler(
      makeEvent({
        method: "GET",
        path: `/appointments/${appointmentId}/prescriptions/${rxId}/versions`,
        caller: adminCaller,
      })
    );
    expect(adminRxVersions.statusCode).toBe(200);
    expect(adminRxVersions.body).not.toContain("Atorvastatin");

    expect(
      (
        await unifiedHandler(
          makeEvent({
            method: "GET",
            path: "/prescriptions",
            caller: patientCaller,
          })
        )
      ).statusCode
    ).toBe(200);

    // Mounted Increment 8 payment routes
    const orderRes = await unifiedHandler(
      makeEvent({
        method: "POST",
        path: `/appointments/${appointmentId}/payments/order`,
        caller: patientCaller,
      })
    );
    expect(orderRes.statusCode).toBe(201);
    const { checkout } = JSON.parse(orderRes.body) as {
      checkout: { orderId: string; amountPaise: number };
    };
    razorpayHarness.seedPayment({
      id: "pay_Unified001",
      entity: "payment",
      amount: checkout.amountPaise,
      currency: "INR",
      status: "captured",
      order_id: checkout.orderId,
    });

    const verifyRes = await unifiedHandler(
      makeEvent({
        method: "POST",
        path: `/appointments/${appointmentId}/payments/verify`,
        caller: patientCaller,
        body: {
          razorpay_order_id: checkout.orderId,
          razorpay_payment_id: "pay_Unified001",
          razorpay_signature: computeCheckoutSignature({
            orderId: checkout.orderId,
            paymentId: "pay_Unified001",
            keySecret: rzpKeySecret,
          }),
        },
      })
    );
    expect(verifyRes.statusCode).toBe(200);

    expect(
      (
        await unifiedHandler(
          makeEvent({
            method: "GET",
            path: `/appointments/${appointmentId}/payments`,
            caller: patientCaller,
          })
        )
      ).statusCode
    ).toBe(200);

    expect(
      (
        await unifiedHandler(
          makeEvent({
            method: "GET",
            path: "/admin/payments",
            caller: adminCaller,
          })
        )
      ).statusCode
    ).toBe(200);

    const refundRes = await unifiedHandler(
      makeEvent({
        method: "POST",
        path: `/appointments/${appointmentId}/payments/refund`,
        caller: adminCaller,
        body: { reason: "Unified router test full refund" },
      })
    );
    expect(refundRes.statusCode).toBe(200);

    // Mounted Increment 9A notification & ticket routes
    const ticketRes = await unifiedHandler(
      makeEvent({
        method: "POST",
        path: "/realtime/ws-ticket",
        caller: patientCaller,
      })
    );
    expect(ticketRes.statusCode).toBe(200);
    expect((JSON.parse(ticketRes.body) as { expiresInSeconds: number }).expiresInSeconds).toBe(
      30
    );

    const notifListRes = await unifiedHandler(
      makeEvent({
        method: "GET",
        path: "/notifications",
        caller: patientCaller,
      })
    );
    expect(notifListRes.statusCode).toBe(200);
    const notifListBody = JSON.parse(notifListRes.body) as {
      items: Array<{ notificationId: string }>;
      unreadCount: number;
    };
    expect(notifListBody.items.length).toBeGreaterThanOrEqual(4);
    expect(notifListBody.unreadCount).toBe(notifListBody.items.length);

    expect(
      (
        await unifiedHandler(
          makeEvent({
            method: "GET",
            path: "/notifications/unread-count",
            caller: patientCaller,
          })
        )
      ).statusCode
    ).toBe(200);

    const markReadRes = await unifiedHandler(
      makeEvent({
        method: "PATCH",
        path: `/notifications/${notifListBody.items[0]!.notificationId}/read`,
        caller: patientCaller,
      })
    );
    expect(markReadRes.statusCode).toBe(200);
    expect((JSON.parse(markReadRes.body) as { unreadCount: number }).unreadCount).toBe(
      notifListBody.unreadCount - 1
    );

    // Mounted Stage W0 Admin charts & audit-logs routes
    expect(
      (
        await unifiedHandler(
          makeEvent({
            method: "GET",
            path: "/admin/dashboard/charts",
            caller: patientCaller,
          })
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await unifiedHandler(
          makeEvent({
            method: "GET",
            path: "/admin/audit-logs",
            caller: doctorCaller,
          })
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await unifiedHandler(
          makeEvent({
            method: "GET",
            path: "/admin/dashboard/charts",
          })
        )
      ).statusCode
    ).toBe(401);

    const chartsRes = await unifiedHandler(
      makeEvent({
        method: "GET",
        path: "/admin/dashboard/charts",
        caller: adminCaller,
        query: { days: "7" },
      })
    );
    expect(chartsRes.statusCode).toBe(200);
    const chartsBody = JSON.parse(chartsRes.body) as {
      timezone: string;
      statusCounts: Record<string, number>;
      totalBookedInRange: number;
      dailyCounts: Array<{ date: string; bookedCount: number }>;
    };
    expect(chartsBody.timezone).toBe("Asia/Kolkata");
    expect(chartsBody.totalBookedInRange).toBe(1);
    expect(chartsBody.dailyCounts.find((d) => d.date === "2026-12-12")?.bookedCount).toBe(1);
    expect(chartsBody.statusCounts.CONFIRMED).toBe(1);

    const auditsRes = await unifiedHandler(
      makeEvent({
        method: "GET",
        path: "/admin/audit-logs",
        caller: adminCaller,
        query: { entityId: appointmentId, limit: "5" },
      })
    );
    expect(auditsRes.statusCode).toBe(200);
    const auditsBody = JSON.parse(auditsRes.body) as {
      items: Array<{ entityId: string; action: string }>;
    };
    expect(auditsBody.items.length).toBeGreaterThanOrEqual(2);
    expect(auditsBody.items.every((item) => item.entityId === appointmentId)).toBe(true);
  });
});
