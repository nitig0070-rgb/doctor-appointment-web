import { describe, expect, it } from "vitest";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { createNotificationRecoveryHandler } from "../../../backend/src/handlers/notificationRecovery.js";
import { createNotificationRoutes } from "../../../backend/src/handlers/notificationRoutes.js";
import { createRestRouter } from "../../../backend/src/handlers/restRouter.js";
import { createWebSocketHandler } from "../../../backend/src/handlers/websocket.js";
import { loadBackendConfig } from "../../../backend/src/config/env.js";
import { createSecretsLoader } from "../../../backend/src/config/secrets.js";
import type { JwtVerifier } from "../../../backend/src/middleware/auth.js";
import { RateLimiter } from "../../../backend/src/middleware/rateLimit.js";
import { computeCheckoutSignature } from "../../../backend/src/providers/razorpayProvider.js";
import type { WebSocketPublisher } from "../../../backend/src/providers/websocketProvider.js";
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
const SESSION_KEY = "notif-int-session-key-must-be-at-least-32-bytes";
const RZP_KEY_SECRET = "rzp_test_notif_int_key_secret_0123456789";

class LiveRecorderWsPublisher implements WebSocketPublisher {
  public delivered: Array<{ connectionId: string; payload: Record<string, unknown> }> = [];
  public closed: string[] = [];
  public goneIds = new Set<string>();

  async sendToConnection(connectionId: string, payload: unknown) {
    if (this.goneIds.has(connectionId)) return "GONE" as const;
    this.delivered.push({
      connectionId,
      payload: payload as Record<string, unknown>,
    });
    return "SENT" as const;
  }

  async closeConnection(connectionId: string) {
    this.closed.push(connectionId);
  }
}

describe("Increment 9A Notifications Outbox, WebSocket Delivery, RBAC & Recovery Integration", () => {
  async function setupStack(options?: {
    enableNotificationEmails?: boolean;
    customEmailProvider?: {
      sendEmail: (input: { to: string; subject: string; htmlBody: string; textBody: string }) => Promise<void>;
    };
  }) {
    const db = new InMemoryDynamoDbAdapter();
    const storage = new MockS3StorageProvider();
    const razorpayHarness = new InMemoryRazorpayTestHarness();
    const emailProvider = new InMemoryEmailProvider();
    const wsPublisher = new LiveRecorderWsPublisher();
    const cognito = new LocalCognitoTestHarness({
      emailProvider,
      hmacSecret: "notif-int-hmac-secret-at-least-32-chars",
    });

    let epoch = Math.floor(new Date("2026-12-10T09:00:00Z").getTime() / 1000);
    const nowSeconds = () => epoch;
    const advance = (secs: number) => {
      epoch += secs;
    };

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
        RAZORPAY_KEY_SECRET: RZP_KEY_SECRET,
        RAZORPAY_WEBHOOK_SECRET: "whsec_notif_int_secret_0123456789",
      }),
    });

    const pat1: AuthenticatedUser = {
      userId: "usr_pat_notif_1",
      email: "pat1@example.com",
      role: "PATIENT",
      groups: ["PATIENT"],
    };
    const pat2: AuthenticatedUser = {
      userId: "usr_pat_notif_2",
      email: "pat2@example.com",
      role: "PATIENT",
      groups: ["PATIENT"],
    };
    const doc1: AuthenticatedUser = {
      userId: "usr_doc_notif_1",
      email: "doc1@example.com",
      role: "DOCTOR",
      groups: ["DOCTOR"],
      doctorId: "doc_notif_1",
    };
    const admin1: AuthenticatedUser = {
      userId: "usr_admin_notif_1",
      email: "admin1@example.com",
      role: "ADMIN",
      groups: ["ADMIN"],
    };

    const tokens = new Map<string, AuthenticatedUser>([
      ["tok-p1", pat1],
      ["tok-p2", pat2],
      ["tok-d1", doc1],
      ["tok-a1", admin1],
    ]);

    const jwtVerifier: JwtVerifier = {
      async verify(token: string) {
        const u = tokens.get(token);
        if (!u) throw new Error("Invalid token");
        return {
          sub: u.userId,
          email: u.email,
          "cognito:groups": u.groups,
          ...(u.doctorId ? { "custom:doctorId": u.doctorId } : {}),
        };
      },
    };

    let autoDispatchEnabled = true;
    let notificationService!: NotificationService;
    const emitOutbox = async (outboxId: string) => {
      if (!autoDispatchEnabled) return;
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
      wsPublisher,
      idempotency,
      rateLimiter,
      emailProvider: options?.customEmailProvider ?? emailProvider,
      enableNotificationEmails: options?.enableNotificationEmails ?? false,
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

    const router = createRestRouter({
      authService,
      doctorService,
      appointmentService,
      reportService,
      prescriptionService,
      paymentService,
      notificationService,
      jwtVerifier,
      users,
      corsOrigin: "http://localhost:3000",
    });
    const wsHandler = createWebSocketHandler(notificationService);
    const recoveryHandler = createNotificationRecoveryHandler(notificationService);

    const req = async (params: {
      method: string;
      path: string;
      token?: string;
      body?: Record<string, unknown>;
      query?: Record<string, string>;
      idempotencyKey?: string;
    }) => {
      const event: APIGatewayProxyEvent = {
        httpMethod: params.method,
        path: params.path,
        resource: params.path,
        headers: {
          Origin: "http://localhost:3000",
          "X-Forwarded-For": "198.51.100.12",
          ...(params.token ? { Authorization: `Bearer ${params.token}` } : {}),
          ...(params.idempotencyKey ? { "Idempotency-Key": params.idempotencyKey } : {}),
        },
        multiValueHeaders: {},
        queryStringParameters: params.query ?? null,
        multiValueQueryStringParameters: null,
        pathParameters: null,
        stageVariables: null,
        body: params.body ? JSON.stringify(params.body) : null,
        isBase64Encoded: false,
        requestContext: {
          requestId: `req_${params.method}_${params.path}`,
          identity: { sourceIp: "198.51.100.12" } as never,
        } as never,
      };
      return router(event);
    };

    // Seed patient & admin users + doctor profile (onboardDoctorTransaction creates doctor's USER# record)
    for (const u of [
      { id: pat1.userId, name: "Pat One", email: pat1.email, role: "PATIENT" as const, app: "ACTIVE" as const },
      { id: pat2.userId, name: "Pat Two", email: pat2.email, role: "PATIENT" as const, app: "ACTIVE" as const },
      { id: admin1.userId, name: "Admin One", email: admin1.email, role: "ADMIN" as const, app: "ACTIVE" as const },
    ]) {
      await users.createUserProfile({
        userId: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        status: "CONFIRMED",
        emailVerified: true,
        approvalStatus: u.app,
      });
    }

    await doctors.onboardDoctorTransaction({
      userId: doc1.userId,
      doctorId: "doc_notif_1",
      name: "Dr One",
      email: doc1.email,
      specialty: "Neurology",
      qualifications: "MD",
      experienceYears: 10,
      consultationFeeInr: 900,
      nowIso: new Date(epoch * 1000).toISOString(),
    });
    const dRec = (await doctors.getDoctorById("doc_notif_1"))!;
    await doctors.updateApprovalTransaction({
      doctorId: dRec.doctorId,
      userId: dRec.userId,
      approvalStatus: "APPROVED",
      expectedVersion: dRec.version,
      nowIso: new Date(epoch * 1000).toISOString(),
    });
    await doctorService.createDoctorSlot(
      doc1,
      { date: "2026-12-15", startTime: "10:00", endTime: "10:30" },
      { ipAddress: "127.0.0.1", requestId: "seed-slot" }
    );

    return {
      db,
      req,
      wsHandler,
      recoveryHandler,
      storage,
      razorpayHarness,
      wsPublisher,
      emailProvider,
      notifications,
      setAutoDispatch: (v: boolean) => {
        autoDispatchEnabled = v;
      },
      advance,
    };
  }

  it("delivers end-to-end transactional notifications across appointment, report, prescription, and payment lifecycles with RBAC privacy", async () => {
    const { req, wsHandler, storage, razorpayHarness, wsPublisher, emailProvider, advance } =
      await setupStack();

    // Connect Patient 1 and Doctor 1 via POST /realtime/ws-ticket -> $connect
    const patTicketRes = await req({
      method: "POST",
      path: "/realtime/ws-ticket",
      token: "tok-p1",
    });
    expect(patTicketRes.statusCode).toBe(200);
    const patTicket = (JSON.parse(patTicketRes.body) as { ticket: string }).ticket;

    const docTicketRes = await req({
      method: "POST",
      path: "/realtime/ws-ticket",
      token: "tok-d1",
    });
    expect(docTicketRes.statusCode).toBe(200);
    const docTicket = (JSON.parse(docTicketRes.body) as { ticket: string }).ticket;

    expect(
      (
        (await wsHandler({
          requestContext: { routeKey: "$connect", connectionId: "ws_p1", requestId: "c1" } as never,
          queryStringParameters: { ticket: patTicket },
        } as never)) as { statusCode: number }
      ).statusCode
    ).toBe(200);
    expect(
      (
        (await wsHandler({
          requestContext: { routeKey: "$connect", connectionId: "ws_d1", requestId: "c2" } as never,
          queryStringParameters: { ticket: docTicket },
        } as never)) as { statusCode: number }
      ).statusCode
    ).toBe(200);

    // 1. Book appointment
    const bookRes = await req({
      method: "POST",
      path: "/appointments",
      token: "tok-p1",
      idempotencyKey: "idem-book-notif-1",
      body: {
        doctorId: "doc_notif_1",
        date: "2026-12-15",
        startTime: "10:00",
        reason: "Migraine consult",
      },
    });
    expect(bookRes.statusCode).toBe(201);
    const apptId = (JSON.parse(bookRes.body) as { appointment: { appointmentId: string } })
      .appointment.appointmentId;

    // 2. Confirm appointment
    const confRes = await req({
      method: "PATCH",
      path: `/appointments/${apptId}/status`,
      token: "tok-d1",
      body: { status: "CONFIRMED" },
    });
    expect(confRes.statusCode).toBe(200);

    // 3. Report upload + confirm
    const presignRes = await req({
      method: "POST",
      path: `/appointments/${apptId}/reports/upload-url`,
      token: "tok-p1",
      body: {
        fileName: "mri-scan.pdf",
        contentType: "application/pdf",
        sizeBytes: PDF_BYTES.byteLength,
      },
    });
    expect(presignRes.statusCode).toBe(201);
    const { report, requiredHeaders } = JSON.parse(presignRes.body) as {
      report: { reportId: string };
      requiredHeaders: Record<string, string>;
    };
    storage.simulateClientPut({
      key: `staging/reports/${apptId}/${report.reportId}.pdf`,
      body: PDF_BYTES,
      headers: requiredHeaders,
    });
    expect(
      (
        await req({
          method: "POST",
          path: `/appointments/${apptId}/reports/${report.reportId}/confirm`,
          token: "tok-p1",
        })
      ).statusCode
    ).toBe(200);

    // Advance to consultation date so prescription prescribedDate matches appointmentDate <= currentIstDate
    advance(5 * 24 * 3600);

    // 4. Prescription create + amend (contains sensitive drug name "Sumatriptan")
    const rxRes = await req({
      method: "POST",
      path: `/appointments/${apptId}/prescriptions`,
      token: "tok-d1",
      body: {
        prescribedDate: "2026-12-15",
        diagnosisSummary: "Classic migraine",
        medicines: [{ name: "Sumatriptan", dosage: "50 mg", frequency: "PRN", duration: "10 days" }],
      },
    });
    expect(rxRes.statusCode).toBe(201);
    const rxId = (JSON.parse(rxRes.body) as { prescription: { prescriptionId: string } })
      .prescription.prescriptionId;

    const amendRes = await req({
      method: "POST",
      path: `/appointments/${apptId}/prescriptions/${rxId}/amend`,
      token: "tok-d1",
      body: {
        expectedVersion: 1,
        amendmentReason: "Adjust frequency",
        prescribedDate: "2026-12-15",
        medicines: [{ name: "Sumatriptan", dosage: "25 mg", frequency: "PRN", duration: "10 days" }],
      },
    });
    expect(amendRes.statusCode).toBe(200);

    // 5. Payment order -> verify -> partial refund
    const ordRes = await req({
      method: "POST",
      path: `/appointments/${apptId}/payments/order`,
      token: "tok-p1",
    });
    expect(ordRes.statusCode).toBe(201);
    const { checkout } = JSON.parse(ordRes.body) as {
      checkout: { orderId: string; amountPaise: number };
    };
    razorpayHarness.seedPayment({
      id: "pay_NotifInt001",
      entity: "payment",
      amount: checkout.amountPaise,
      currency: "INR",
      status: "captured",
      order_id: checkout.orderId,
    });
    expect(
      (
        await req({
          method: "POST",
          path: `/appointments/${apptId}/payments/verify`,
          token: "tok-p1",
          body: {
            razorpay_order_id: checkout.orderId,
            razorpay_payment_id: "pay_NotifInt001",
            razorpay_signature: computeCheckoutSignature({
              orderId: checkout.orderId,
              paymentId: "pay_NotifInt001",
              keySecret: RZP_KEY_SECRET,
            }),
          },
        })
      ).statusCode
    ).toBe(200);

    expect(
      (
        await req({
          method: "POST",
          path: `/appointments/${apptId}/payments/refund`,
          token: "tok-a1",
          body: { amountPaise: 30000, reason: "Partial fee adjustment" },
        })
      ).statusCode
    ).toBe(200);

    // Patient 1 list & unread count check
    const patListRes = await req({ method: "GET", path: "/notifications", token: "tok-p1" });
    expect(patListRes.statusCode).toBe(200);
    const patBody = JSON.parse(patListRes.body) as {
      items: Array<{ notificationId: string; eventType: string; title: string; message: string }>;
      unreadCount: number;
    };
    // BOOKED, CONFIRMED, REPORT_CONFIRMED, PRESCRIPTION_CREATED, PRESCRIPTION_AMENDED, PAYMENT_CAPTURED, PAYMENT_REFUND_INITIATED, PAYMENT_REFUND_COMPLETED = 8
    // (PAYMENT_ORDER_CREATED is WS live-sync only!)
    expect(patBody.items).toHaveLength(8);
    expect(patBody.unreadCount).toBe(8);

    // Privacy invariant: NEVER leak medicine names, diagnosis, or S3 paths in notifications or WS payloads!
    const serializedPayloads = JSON.stringify(patBody) + JSON.stringify(wsPublisher.delivered);
    expect(serializedPayloads).not.toContain("Sumatriptan");
    expect(serializedPayloads).not.toContain("Classic migraine");
    expect(serializedPayloads).not.toContain("validated/reports");
    expect(serializedPayloads).not.toContain("staging/reports");

    // Patient 2 sees zero notifications of Patient 1 and gets 404 marking Patient 1's notification
    const pat2List = JSON.parse(
      (await req({ method: "GET", path: "/notifications", token: "tok-p2" })).body
    ) as { items: unknown[]; unreadCount: number };
    expect(pat2List.items).toHaveLength(0);
    expect(
      (
        await req({
          method: "PATCH",
          path: `/notifications/${patBody.items[0]!.notificationId}/read`,
          token: "tok-p2",
        })
      ).statusCode
    ).toBe(404);

    // Admin received refund notifications, NOT patient report/prescription events
    const adminBody = JSON.parse(
      (await req({ method: "GET", path: "/notifications", token: "tok-a1" })).body
    ) as { items: Array<{ eventType: string }> };
    expect(adminBody.items.map((i) => i.eventType).sort()).toEqual([
      "PAYMENT_REFUND_COMPLETED",
      "PAYMENT_REFUND_INITIATED",
    ]);

    // Mark-all-read clears Patient 1 unreadCount atomically
    const readAllRes = await req({
      method: "POST",
      path: "/notifications/read-all",
      token: "tok-p1",
    });
    expect(readAllRes.statusCode).toBe(200);
    expect(JSON.parse(readAllRes.body)).toMatchObject({ updatedCount: 8, unreadCount: 0 });

    // Verify SES email dispatch remained disabled in Increment 9A
    expect(emailProvider.sent).toHaveLength(0);
  });

  it("recovers crashed fast-path outbox events via NotificationRecoveryFunction, prunes 410 stale sockets, and rejects XSS/bad cursors", async () => {
    const {
      req,
      wsHandler,
      recoveryHandler,
      wsPublisher,
      notifications,
      setAutoDispatch,
      advance,
    } = await setupStack();

    const patTicket = (
      JSON.parse(
        (await req({ method: "POST", path: "/realtime/ws-ticket", token: "tok-p1" })).body
      ) as { ticket: string }
    ).ticket;
    await wsHandler({
      requestContext: { routeKey: "$connect", connectionId: "ws_stale_gone", requestId: "cs1" } as never,
      queryStringParameters: { ticket: patTicket },
    } as never);
    wsPublisher.goneIds.add("ws_stale_gone");

    // Simulate Lambda crash right after domain TransactWriteItems (fast-path skipped)
    setAutoDispatch(false);
    const bookRes = await req({
      method: "POST",
      path: "/appointments",
      token: "tok-p1",
      body: {
        doctorId: "doc_notif_1",
        date: "2026-12-15",
        startTime: "10:00",
        reason: "Crash recovery test",
      },
    });
    expect(bookRes.statusCode).toBe(201);

    // No inbox notification visible before recovery sweep
    expect(
      (
        JSON.parse(
          (await req({ method: "GET", path: "/notifications/unread-count", token: "tok-p1" }))
            .body
        ) as { unreadCount: number }
      ).unreadCount
    ).toBe(0);

    // Scheduled NotificationRecoveryFunction sweep delivers outbox and prunes 410 Gone connection
    advance(5);
    const sweep = await recoveryHandler();
    expect(sweep.dispatched).toBe(1);
    expect(sweep.staleConnectionsRemoved).toBeGreaterThanOrEqual(1);
    expect(await notifications.getConnection("ws_stale_gone")).toBeNull();

    const afterSweep = JSON.parse(
      (await req({ method: "GET", path: "/notifications", token: "tok-p1" })).body
    ) as { unreadCount: number; items: Array<{ eventType: string }> };
    expect(afterSweep.unreadCount).toBe(1);
    expect(afterSweep.items[0]!.eventType).toBe("APPOINTMENT_BOOKED");

    // Invalid since/category/notifId validation & ticket rate limit
    expect(
      (
        await req({
          method: "GET",
          path: "/notifications",
          token: "tok-p1",
          query: { since: "not-a-date" },
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await req({
          method: "PATCH",
          path: "/notifications/<script>/read",
          token: "tok-p1",
        })
      ).statusCode
    ).toBe(400);

    // Notification read/unread with Idempotency-Key + invalid body + unread count + rate limit 429 + defensive unauthenticated handler check
    const firstNotifId = (
      JSON.parse(
        (await req({ method: "GET", path: "/notifications", token: "tok-p1" })).body
      ) as { items: Array<{ notificationId: string }> }
    ).items[0]!.notificationId;

    const readIdem1 = await req({
      method: "PATCH",
      path: `/notifications/${firstNotifId}/read`,
      token: "tok-p1",
      idempotencyKey: "idem-notif-read-1",
      body: {},
    });
    expect(readIdem1.statusCode).toBe(200);
    const readIdem2 = await req({
      method: "PATCH",
      path: `/notifications/${firstNotifId}/read`,
      token: "tok-p1",
      idempotencyKey: "idem-notif-read-1",
      body: {},
    });
    expect(readIdem2.statusCode).toBe(200);
    expect((JSON.parse(readIdem2.body) as { replayed: boolean }).replayed).toBe(true);

    const unreadIdem1 = await req({
      method: "PATCH",
      path: `/notifications/${firstNotifId}/unread`,
      token: "tok-p1",
      idempotencyKey: "idem-notif-unread-1",
      body: {},
    });
    expect(unreadIdem1.statusCode).toBe(200);
    expect((JSON.parse(unreadIdem1.body) as { unreadCount: number }).unreadCount).toBe(1);

    // Strict schema rejects unknown body keys (XSS injection attempt)
    expect(
      (
        await req({
          method: "PATCH",
          path: `/notifications/${firstNotifId}/read`,
          token: "tok-p1",
          body: { injected: "<script>alert(1)</script>" },
        })
      ).statusCode
    ).toBe(400);

    // Rate limit 429 on WS ticket flooding (>30/min)
    for (let i = 0; i < 30; i += 1) {
      await req({ method: "POST", path: "/realtime/ws-ticket", token: "tok-p2" });
    }
    const throttledTicket = await req({
      method: "POST",
      path: "/realtime/ws-ticket",
      token: "tok-p2",
    });
    expect(throttledTicket.statusCode).toBe(429);

    // Unauthenticated call returns 401 cleanly
    expect((await req({ method: "GET", path: "/notifications" })).statusCode).toBe(401);

    // Direct defensive check on route handlers when invoked without authenticated ctx.user
    const routes = createNotificationRoutes({} as never);
    for (const r of routes) {
      await expect(
        r.handler({
          event: { headers: {} } as never,
          requestId: "r_unauth",
          params: { notifId: "ntf_1234" },
          query: {},
        })
      ).rejects.toMatchObject({ statusCode: 401 });
    }
  });

  it("dispatches clinical notification emails for appointments, reports, and prescriptions when enabled without breaking on email errors", async () => {
    const deliveredEmails: Array<{ to: string; subject: string; textBody: string }> = [];
    let failNextEmail = false;
    const { req, storage, razorpayHarness, advance } = await setupStack({
      enableNotificationEmails: true,
      customEmailProvider: {
        async sendEmail(input) {
          if (failNextEmail) {
            failNextEmail = false;
            throw new Error("Transient Brevo 502");
          }
          deliveredEmails.push({
            to: input.to,
            subject: input.subject,
            textBody: input.textBody,
          });
        },
      },
    });

    const bookRes = await req({
      method: "POST",
      path: "/appointments",
      token: "tok-p1",
      idempotencyKey: "idem-email-book",
      body: {
        doctorId: "doc_notif_1",
        date: "2026-12-15",
        startTime: "10:00",
        reason: "Email delivery verification",
      },
    });
    expect(bookRes.statusCode).toBe(201);
    const appointmentId = (JSON.parse(bookRes.body) as { appointment: { appointmentId: string } })
      .appointment.appointmentId;
    expect(deliveredEmails.map((m) => m.to).sort()).toEqual([
      "doc1@example.com",
      "pat1@example.com",
    ]);

    const uploadRes = await req({
      method: "POST",
      path: `/appointments/${appointmentId}/reports/upload-url`,
      token: "tok-p1",
      body: {
        fileName: "labs.pdf",
        contentType: "application/pdf",
        sizeBytes: PDF_BYTES.byteLength,
      },
    });
    expect(uploadRes.statusCode).toBe(201);
    const { report, requiredHeaders } = JSON.parse(uploadRes.body) as {
      report: { reportId: string };
      requiredHeaders: Record<string, string>;
    };
    storage.simulateClientPut({
      key: `staging/reports/${appointmentId}/${report.reportId}.pdf`,
      body: PDF_BYTES,
      headers: requiredHeaders,
    });

    const confirmRptRes = await req({
      method: "POST",
      path: `/appointments/${appointmentId}/reports/${report.reportId}/confirm`,
      token: "tok-p1",
    });
    expect(confirmRptRes.statusCode).toBe(200);
    expect(deliveredEmails.some((m) => m.subject.includes("Medical Report Ready"))).toBe(true);

    // Confirm appointment and complete payment (payment notifications stay in-app/WS only)
    const confirmApptRes = await req({
      method: "PATCH",
      path: `/appointments/${appointmentId}/status`,
      token: "tok-d1",
      body: { status: "CONFIRMED" },
    });
    expect(confirmApptRes.statusCode).toBe(200);

    const beforePayCount = deliveredEmails.length;
    const ordRes = await req({
      method: "POST",
      path: `/appointments/${appointmentId}/payments/order`,
      token: "tok-p1",
    });
    expect(ordRes.statusCode).toBe(201);
    const { checkout } = JSON.parse(ordRes.body) as {
      checkout: { orderId: string; amountPaise: number };
    };
    razorpayHarness.seedPayment({
      id: "pay_NotifEmail001",
      entity: "payment",
      amount: checkout.amountPaise,
      currency: "INR",
      status: "captured",
      order_id: checkout.orderId,
    });
    const verifyRes = await req({
      method: "POST",
      path: `/appointments/${appointmentId}/payments/verify`,
      token: "tok-p1",
      body: {
        razorpay_order_id: checkout.orderId,
        razorpay_payment_id: "pay_NotifEmail001",
        razorpay_signature: computeCheckoutSignature({
          orderId: checkout.orderId,
          paymentId: "pay_NotifEmail001",
          keySecret: RZP_KEY_SECRET,
        }),
      },
    });
    expect(verifyRes.statusCode).toBe(200);
    expect(deliveredEmails.length).toBe(beforePayCount);

    // Advance to consultation date so prescription prescribedDate <= currentIstDate
    advance(5 * 24 * 3600);
    failNextEmail = true;
    const rxRes = await req({
      method: "POST",
      path: `/appointments/${appointmentId}/prescriptions`,
      token: "tok-d1",
      body: {
        prescribedDate: "2026-12-15",
        diagnosisSummary: "Classic migraine",
        medicines: [
          { name: "Sumatriptan", dosage: "50 mg", frequency: "PRN", duration: "10 days" },
        ],
      },
    });
    expect(rxRes.statusCode).toBe(201);
    const rxEmails = deliveredEmails.filter((m) => m.subject.includes("Prescription Issued"));
    expect(rxEmails).toHaveLength(1);
    expect(rxEmails[0]!.textBody).not.toContain("Sumatriptan");
  });
});
