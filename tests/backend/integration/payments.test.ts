import type { APIGatewayProxyEvent } from "aws-lambda";
import { beforeEach, describe, expect, it } from "vitest";
import { loadBackendConfig } from "../../../backend/src/config/env.js";
import { createSecretsLoader, type SecretsLoader } from "../../../backend/src/config/secrets.js";
import { createPaymentRecoveryHandler } from "../../../backend/src/handlers/paymentRecovery.js";
import { createPaymentRoutes } from "../../../backend/src/handlers/paymentRoutes.js";
import type { JwtVerifier } from "../../../backend/src/middleware/auth.js";
import { createApiRouter } from "../../../backend/src/middleware/http.js";
import { RateLimiter } from "../../../backend/src/middleware/rateLimit.js";
import {
  computeCheckoutSignature,
  computeWebhookSignature,
} from "../../../backend/src/providers/razorpayProvider.js";
import { AppointmentRepository } from "../../../backend/src/repositories/appointmentRepository.js";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import { IdempotencyService } from "../../../backend/src/repositories/idempotencyRepository.js";
import { PaymentRepository } from "../../../backend/src/repositories/paymentRepository.js";
import { UserRepository } from "../../../backend/src/repositories/userRepository.js";
import { AppointmentService } from "../../../backend/src/services/appointmentService.js";
import { DoctorService } from "../../../backend/src/services/doctorService.js";
import {
  PaymentService,
  type PaymentChangedEvent,
} from "../../../backend/src/services/paymentService.js";
import type { AuthenticatedUser } from "../../../backend/src/types/common.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";
import {
  InMemoryEmailProvider,
  LocalCognitoTestHarness,
} from "../helpers/mockCognitoAndEmail.js";
import { InMemoryRazorpayTestHarness } from "../helpers/mockRazorpay.js";

const KEY_SECRET = "rzp_test_key_secret_integration_012345";
const WH_SECRET_CURRENT = "whsec_current_secret_integration_012345";
const WH_SECRET_PREVIOUS = "whsec_previous_secret_integration_012345";

const patient1: AuthenticatedUser = {
  userId: "u_pat_1",
  email: "pat1@example.com",
  role: "PATIENT",
  groups: ["PATIENT"],
};
const patient2: AuthenticatedUser = {
  userId: "u_pat_2",
  email: "pat2@example.com",
  role: "PATIENT",
  groups: ["PATIENT"],
};
const doctor1: AuthenticatedUser = {
  userId: "u_doc_1",
  email: "doc1@example.com",
  role: "DOCTOR",
  groups: ["DOCTOR"],
  doctorId: "doc_1",
};
const doctor2: AuthenticatedUser = {
  userId: "u_doc_2",
  email: "doc2@example.com",
  role: "DOCTOR",
  groups: ["DOCTOR"],
  doctorId: "doc_2",
};
const adminUser: AuthenticatedUser = {
  userId: "u_admin_1",
  email: "admin@example.com",
  role: "ADMIN",
  groups: ["ADMIN"],
};

const TOKENS = new Map<string, AuthenticatedUser>([
  ["tok-pat-1", patient1],
  ["tok-pat-2", patient2],
  ["tok-doc-1", doctor1],
  ["tok-doc-2", doctor2],
  ["tok-admin", adminUser],
]);

const jwtVerifier: JwtVerifier = {
  async verify(token: string) {
    const user = TOKENS.get(token);
    if (!user) throw new Error("Unauthorized test token");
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
  body?: unknown;
  rawBody?: string;
  isBase64Encoded?: boolean;
  headers?: Record<string, string>;
  query?: Record<string, string>;
}): APIGatewayProxyEvent {
  const token = params.caller
    ? [...TOKENS.entries()].find(([, u]) => u.userId === params.caller!.userId)?.[0]
    : undefined;

  return {
    httpMethod: params.method,
    path: params.path,
    resource: params.path,
    headers: {
      Origin: "http://localhost:3000",
      "X-Forwarded-For": "198.51.100.77",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(params.headers ?? {}),
    },
    multiValueHeaders: {},
    queryStringParameters: params.query ?? null,
    multiValueQueryStringParameters: null,
    pathParameters: null,
    stageVariables: null,
    body:
      params.rawBody !== undefined
        ? params.rawBody
        : params.body !== undefined
        ? JSON.stringify(params.body)
        : null,
    isBase64Encoded: params.isBase64Encoded ?? false,
    requestContext: {
      accountId: "123456789012",
      apiId: "test",
      protocol: "HTTP/1.1",
      httpMethod: params.method,
      path: params.path,
      stage: "test",
      requestId: `req_${Math.random().toString(36).slice(2, 10)}`,
      requestTimeEpoch: Date.now(),
      resourceId: "res",
      resourcePath: params.path,
      identity: { sourceIp: "198.51.100.77" } as never,
      authorizer: null,
    },
  };
}

describe("Increment 8 Payments, Webhooks, Refunds, Recovery & Secrets Integration", () => {
  let db: InMemoryDynamoDbAdapter;
  let razorpay: InMemoryRazorpayTestHarness;
  let apptsRepo: AppointmentRepository;
  let doctorsRepo: DoctorRepository;
  let auditsRepo: AuditRepository;
  let paymentsRepo: PaymentRepository;
  let apptService: AppointmentService;
  let paymentService: PaymentService;
  let router: ReturnType<typeof createApiRouter>;
  let recoveryLogs: string[];
  let recoveryHandler: ReturnType<typeof createPaymentRecoveryHandler>;
  let changedEvents: PaymentChangedEvent[];
  let epoch: number;
  let previousExpiresAtIso: string;
  let secretsLoader: SecretsLoader;

  async function bookAppt(date: string, time: string): Promise<string> {
    await db.put({
      item: {
        PK: "DOCTOR#doc_1",
        SK: `SLOT#${date}#${time}`,
        GSI1PK: `SLOTS#${date}`,
        GSI1SK: `DOCTOR#doc_1#${time}`,
        entityKind: "DOCTOR_SLOT",
        slotId: `slot_${date}_${time}`,
        doctorId: "doc_1",
        date,
        startTime: time,
        endTime: `${time.slice(0, 2)}:30`,
        startMinutes: 600,
        endMinutes: 630,
        durationMinutes: 30,
        timezone: "Asia/Kolkata",
        status: "AVAILABLE",
        version: 1,
        createdAt: new Date(epoch * 1000).toISOString(),
        updatedAt: new Date(epoch * 1000).toISOString(),
      },
    });
    const res = await apptService.bookAppointment(
      patient1,
      {
        doctorId: "doc_1",
        date,
        startTime: time,
        reason: "Cardiology checkup",
      },
      { ipAddress: "198.51.100.77", requestId: `book_${time}` }
    );
    return res.appointment.appointmentId;
  }

  beforeEach(async () => {
    db = new InMemoryDynamoDbAdapter();
    razorpay = new InMemoryRazorpayTestHarness();
    epoch = Math.floor(new Date("2026-12-10T10:00:00Z").getTime() / 1000);
    const nowSeconds = () => epoch;
    const nowDate = new Date(epoch * 1000);
    previousExpiresAtIso = new Date((epoch + 48 * 3600) * 1000).toISOString();

    secretsLoader = createSecretsLoader({
      config: loadBackendConfig({
        NODE_ENV: "production",
        APP_SECRETS_ARN: "arn:aws:secretsmanager:ap-south-1:123:secret:app",
        RAZORPAY_KEY_ID: razorpay.keyId,
      }),
      client: {
        send: async () => ({
          SecretString: JSON.stringify({
            razorpayKeySecret: KEY_SECRET,
            razorpayWebhookSecret: WH_SECRET_CURRENT,
            razorpayWebhookSecretPrevious: WH_SECRET_PREVIOUS,
            razorpayWebhookSecretPreviousExpiresAt: previousExpiresAtIso,
          }),
        }),
      } as never,
      nowSeconds,
    });

    const emailProvider = new InMemoryEmailProvider();
    const cognito = new LocalCognitoTestHarness({
      emailProvider,
      hmacSecret: "hmac-secret-test-value-at-least-32-chars",
    });

    const usersRepo = new UserRepository(db);
    doctorsRepo = new DoctorRepository(db);
    apptsRepo = new AppointmentRepository(db, doctorsRepo);
    auditsRepo = new AuditRepository(db);
    paymentsRepo = new PaymentRepository(db, auditsRepo);
    const idempotency = new IdempotencyService(db);
    const rateLimiter = new RateLimiter(db);

    const doctorService = new DoctorService({
      doctors: doctorsRepo,
      users: usersRepo,
      cognito,
      audit: auditsRepo,
      nowSeconds,
    });

    apptService = new AppointmentService({
      appointments: apptsRepo,
      doctors: doctorsRepo,
      doctorService,
      users: usersRepo,
      audit: auditsRepo,
      idempotency,
      nowSeconds,
    });

    changedEvents = [];
    paymentService = new PaymentService({
      payments: paymentsRepo,
      appointments: apptsRepo,
      doctorService,
      audits: auditsRepo,
      idempotency,
      razorpay,
      secretsLoader,
      rateLimiter,
      nowSeconds,
      onPaymentChanged: async (evt) => {
        changedEvents.push(evt);
      },
    });

    router = createApiRouter({
      routes: createPaymentRoutes(paymentService),
      jwtVerifier,
      users: usersRepo,
      corsOrigin: "http://localhost:3000",
    });

    recoveryLogs = [];
    recoveryHandler = createPaymentRecoveryHandler(paymentService, {
      logger: (line) => recoveryLogs.push(line),
    });

    await usersRepo.createUserProfile({
      userId: patient1.userId,
      name: "Patient One",
      email: patient1.email,
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "APPROVED",
      now: nowDate,
    });
    await usersRepo.createUserProfile({
      userId: patient2.userId,
      name: "Patient Two",
      email: patient2.email,
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "APPROVED",
      now: nowDate,
    });
    await usersRepo.createUserProfile({
      userId: adminUser.userId,
      name: "Admin User",
      email: adminUser.email,
      role: "ADMIN",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
      now: nowDate,
    });

    for (const doc of [
      { id: "doc_1", uid: doctor1.userId, email: doctor1.email, fee: 700 },
      { id: "doc_2", uid: doctor2.userId, email: doctor2.email, fee: 900 },
    ]) {
      await doctorsRepo.onboardDoctorTransaction({
        doctorId: doc.id,
        userId: doc.uid,
        name: `Dr ${doc.id}`,
        email: doc.email,
        specialty: "Cardiology",
        qualifications: "MD",
        experienceYears: 8,
        consultationFeeInr: doc.fee,
        nowIso: nowDate.toISOString(),
      });
      await doctorsRepo.updateApprovalTransaction({
        doctorId: doc.id,
        userId: doc.uid,
        approvalStatus: "APPROVED",
        expectedVersion: 1,
        nowIso: nowDate.toISOString(),
      });
    }
  });

  it("uses immutable booked fee snapshot, rejects tampered amounts, handles failures/retries, and completes full payment verify flow", async () => {
    const apptId = await bookAppt("2026-12-12", "10:00");

    // Mutate doctor's current fee AFTER booking -> must still charge booked 70000 paise
    await db.update({
      key: { PK: "DOCTOR#doc_1", SK: "PROFILE" },
      updateExpression: "SET #fee = :newFee",
      expressionAttributeNames: { "#fee": "consultationFeeInr" },
      expressionAttributeValues: { ":newFee": 1500 },
    });

    // Reject client-supplied amount / currency
    const badClientAmount = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/order`,
        caller: patient1,
        body: { amount: 100 },
      })
    );
    expect(badClientAmount.statusCode).toBe(400);

    // Create canonical order (70000 paise)
    const createRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/order`,
        caller: patient1,
        headers: { "Idempotency-Key": "idem-order-key-001" },
      })
    );
    expect(createRes.statusCode).toBe(201);
    const createdBody = JSON.parse(createRes.body) as {
      checkout: { orderId: string; amountPaise: number; currency: string; keyId: string; receipt: string };
      reusedOrder: boolean;
      replayed: boolean;
    };
    expect(createdBody.checkout.amountPaise).toBe(70000);
    expect(createdBody.checkout.currency).toBe("INR");
    expect(createdBody.checkout.keyId).toBe(razorpay.keyId);
    expect(createdBody.checkout.receipt.length).toBeLessThanOrEqual(40);
    expect(createRes.body).not.toContain(KEY_SECRET);

    // Failed client attempt keeps canonical order reusable & does not lock checkout
    const failRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/fail`,
        caller: patient1,
        body: {
          razorpay_order_id: createdBody.checkout.orderId,
          errorCode: "BAD_REQUEST_ERROR",
          errorDescription: "Card declined",
        },
      })
    );
    expect(failRes.statusCode).toBe(200);
    expect(
      (JSON.parse(failRes.body) as { appointmentPaymentStatus: string }).appointmentPaymentStatus
    ).toBe("FAILED");

    // Retrying POST /order reuses canonical order (0 new external calls!)
    const retryRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/order`,
        caller: patient1,
      })
    );
    expect(retryRes.statusCode).toBe(200);
    expect((JSON.parse(retryRes.body) as { reusedOrder: boolean }).reusedOrder).toBe(true);
    expect(razorpay.createOrderCallCount).toBe(1);

    // Invalid checkout signature rejected & redacted in audit
    const badSigRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/verify`,
        caller: patient1,
        body: {
          razorpay_order_id: createdBody.checkout.orderId,
          razorpay_payment_id: "pay_Ok01",
          razorpay_signature: "0".repeat(64),
        },
      })
    );
    expect(badSigRes.statusCode).toBe(400);
    const sigAudit = await auditsRepo.queryLogs({ entityId: apptId });
    const badSigEntry = sigAudit.items.find((a) => a.action === "PAYMENT_SIGNATURE_INVALID");
    expect(badSigEntry).toBeDefined();
    expect(badSigEntry?.after?.razorpay_signature).toBe("[REDACTED]");

    // Authorized-only payment stays AUTHORIZED (not PAID) until captured
    razorpay.seedPayment({
      id: "pay_Auth01",
      entity: "payment",
      amount: 70000,
      currency: "INR",
      status: "authorized",
      order_id: createdBody.checkout.orderId,
    });
    razorpay.captureShouldLeaveAuthorized = true;
    const authOnlyVerify = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/verify`,
        caller: patient1,
        body: {
          razorpay_order_id: createdBody.checkout.orderId,
          razorpay_payment_id: "pay_Auth01",
          razorpay_signature: computeCheckoutSignature({
            orderId: createdBody.checkout.orderId,
            paymentId: "pay_Auth01",
            keySecret: KEY_SECRET,
          }),
        },
      })
    );
    expect(authOnlyVerify.statusCode).toBe(409);
    expect((await apptsRepo.getById(apptId))?.paymentStatus).toBe("AUTHORIZED");

    // Client /fail cannot overwrite verified AUTHORIZED state
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: `/appointments/${apptId}/payments/fail`,
            caller: patient1,
            body: { razorpay_order_id: createdBody.checkout.orderId },
          })
        )
      ).statusCode
    ).toBe(409);

    // Now capture completes cleanly -> PAID across appointment + doctor + status index items
    razorpay.captureShouldLeaveAuthorized = false;
    const capturedVerify = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/verify`,
        caller: patient1,
        body: {
          razorpay_order_id: createdBody.checkout.orderId,
          razorpay_payment_id: "pay_Auth01",
          razorpay_signature: computeCheckoutSignature({
            orderId: createdBody.checkout.orderId,
            paymentId: "pay_Auth01",
            keySecret: KEY_SECRET,
          }),
        },
      })
    );
    expect(capturedVerify.statusCode).toBe(200);
    expect((await apptsRepo.getById(apptId))?.paymentStatus).toBe("PAID");

    // Doctor index & Status index synced
    const docList = await apptsRepo.listAppointments({
      scope: { kind: "DOCTOR", doctorId: "doc_1" },
    });
    expect(docList.items[0]?.paymentStatus).toBe("PAID");

    // Idempotent repeat /verify returns alreadyPaid: true
    const repeatVerify = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/verify`,
        caller: patient1,
        body: {
          razorpay_order_id: createdBody.checkout.orderId,
          razorpay_payment_id: "pay_Auth01",
          razorpay_signature: computeCheckoutSignature({
            orderId: createdBody.checkout.orderId,
            paymentId: "pay_Auth01",
            keySecret: KEY_SECRET,
          }),
        },
      })
    );
    expect(repeatVerify.statusCode).toBe(200);
    expect((JSON.parse(repeatVerify.body) as { alreadyPaid: boolean }).alreadyPaid).toBe(true);

    // Cross-appointment replay of pay_Auth01 blocked cleanly (409)
    const apptId2 = await bookAppt("2026-12-12", "11:00");
    const ord2Res = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId2}/payments/order`,
        caller: patient1,
      })
    );
    const ord2Id = (JSON.parse(ord2Res.body) as { checkout: { orderId: string } }).checkout
      .orderId;
    const replayVerify = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId2}/payments/verify`,
        caller: patient1,
        body: {
          razorpay_order_id: ord2Id,
          razorpay_payment_id: "pay_Auth01",
          razorpay_signature: computeCheckoutSignature({
            orderId: ord2Id,
            paymentId: "pay_Auth01",
            keySecret: KEY_SECRET,
          }),
        },
      })
    );
    expect(replayVerify.statusCode).toBe(409);

    // Missing fee snapshot on legacy appointment fails closed
    await db.update({
      key: { PK: `APPT#${apptId2}`, SK: "META" },
      updateExpression: "SET #fee = :bad",
      expressionAttributeNames: { "#fee": "consultationFeeInr" },
      expressionAttributeValues: { ":bad": 0 },
    });
    const apptId3 = await bookAppt("2026-12-12", "12:00");
    await db.update({
      key: { PK: `APPT#${apptId3}`, SK: "META" },
      updateExpression: "SET #fee = :bad",
      expressionAttributeNames: { "#fee": "consultationFeeInr" },
      expressionAttributeValues: { ":bad": 0 },
    });
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: `/appointments/${apptId3}/payments/order`,
            caller: patient1,
          })
        )
      ).statusCode
    ).toBe(409);
  });

  it("recovers timed-out order creation via GET /orders?receipt= without duplicate orders and rotates after expiry", async () => {
    const apptId = await bookAppt("2026-12-13", "10:00");

    // Simulate timeout AFTER Razorpay created order remotely, before DynamoDB saved orderId
    razorpay.nextCreateOrderFault = "TIMEOUT_AFTER_CREATE";
    const timedOut = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/order`,
        caller: patient1,
      })
    );
    expect(timedOut.statusCode).toBe(502);
    expect(razorpay.createOrderCallCount).toBe(1);

    // Immediate retry while 30s lease active returns 409 CONFLICT
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: `/appointments/${apptId}/payments/order`,
            caller: patient1,
          })
        )
      ).statusCode
    ).toBe(409);

    // After 30s lease expiry: retry finds remote order by deterministic receipt without calling createOrder again!
    epoch += 31;
    const recovered = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/order`,
        caller: patient1,
      })
    );
    expect(recovered.statusCode).toBe(200);
    const recBody = JSON.parse(recovered.body) as {
      reusedOrder: boolean;
      paymentOrder: { orderGeneration: number; razorpayOrderId: string };
    };
    expect(recBody.reusedOrder).toBe(true);
    expect(recBody.paymentOrder.orderGeneration).toBe(0);
    expect(razorpay.createOrderCallCount).toBe(1);
    expect(razorpay.receiptLookupCount).toBeGreaterThanOrEqual(1);

    // Expire canonical order -> new generation g1 permitted cleanly
    epoch += 2000;
    const rotated = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/order`,
        caller: patient1,
      })
    );
    expect(rotated.statusCode).toBe(201);
    expect(
      (JSON.parse(rotated.body) as { paymentOrder: { orderGeneration: number } }).paymentOrder
        .orderGeneration
    ).toBe(1);

    // Concurrent order creation race: only 1 succeeds with external createOrder
    const apptConcurrent = await bookAppt("2026-12-13", "11:00");
    const callsBefore = razorpay.createOrderCallCount;
    const [c1, c2] = await Promise.all([
      router(
        makeEvent({
          method: "POST",
          path: `/appointments/${apptConcurrent}/payments/order`,
          caller: patient1,
        })
      ),
      router(
        makeEvent({
          method: "POST",
          path: `/appointments/${apptConcurrent}/payments/order`,
          caller: patient1,
        })
      ),
    ]);
    const codes = [c1.statusCode, c2.statusCode].sort();
    expect(codes).toEqual([201, 409]);
    expect(razorpay.createOrderCallCount - callsBefore).toBe(1);

    // Recovery exhaustion after MAX_ORDER_RECOVERY_ATTEMPTS = 5
    const apptExh = await bookAppt("2026-12-13", "12:00");
    razorpay.nextCreateOrderFault = "TIMEOUT_BEFORE_CREATE";
    await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptExh}/payments/order`,
        caller: patient1,
      })
    );
    for (let i = 0; i < 5; i += 1) {
      epoch += 35;
      razorpay.nextCreateOrderFault = "TIMEOUT_BEFORE_CREATE";
      await recoveryHandler();
    }
    epoch += 35;
    const sweepRes = await recoveryHandler();
    expect(sweepRes.ordersExhausted).toBeGreaterThanOrEqual(1);
    expect((await paymentsRepo.getPaymentOrder(apptExh))?.orderStatus).toBe(
      "RECOVERY_EXHAUSTED"
    );
  });

  it("handles raw/Base64 webhooks, secret rotation, races, out-of-order recovery worker, dead-lettering, and late captures on REJECTED/CANCELLED appointments", async () => {
    const apptRejected = await bookAppt("2026-12-14", "10:00");
    const orderRejectedRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptRejected}/payments/order`,
        caller: patient1,
      })
    );
    const orderRejectedId = (
      JSON.parse(orderRejectedRes.body) as { checkout: { orderId: string } }
    ).checkout.orderId;

    // Doctor rejects appointment before late capture webhook arrives
    await apptService.transitionStatus(
      doctor1,
      apptRejected,
      { status: "REJECTED", reason: "Clinic unavailable" },
      { ipAddress: "198.51.100.1", requestId: "rej_1" }
    );

    // Out-of-order refund.processed webhook arrives before capture -> durably saved as PENDING_RETRY before 200
    const ooRefundPayload =
      '  {"event": "refund.processed", "payload": {"refund": {"entity": {"id": "rfnd_oo_1", "payment_id": "pay_LateRej01", "amount": 70000, "currency": "INR", "status": "processed"}}}}  ';
    const ooRes = await router(
      makeEvent({
        method: "POST",
        path: "/payments/webhook",
        rawBody: Buffer.from(ooRefundPayload, "utf8").toString("base64"),
        isBase64Encoded: true,
        headers: {
          "X-Razorpay-Signature": computeWebhookSignature(
            ooRefundPayload,
            WH_SECRET_PREVIOUS
          ),
          "x-razorpay-event-id": "evt_oo_refund_1",
        },
      })
    );
    expect(ooRes.statusCode).toBe(200);
    expect((JSON.parse(ooRes.body) as { status: string; signatureSlot: string })).toEqual({
      received: true,
      eventId: "evt_oo_refund_1",
      status: "PENDING_RETRY",
      signatureSlot: "previous",
    });

    // Duplicate delivery of same x-razorpay-event-id returns idempotent status
    const dupOoRes = await router(
      makeEvent({
        method: "POST",
        path: "/payments/webhook",
        rawBody: ooRefundPayload,
        headers: {
          "X-Razorpay-Signature": computeWebhookSignature(ooRefundPayload, WH_SECRET_CURRENT),
          "x-razorpay-event-id": "evt_oo_refund_1",
        },
      })
    );
    expect(dupOoRes.statusCode).toBe(200);

    // Late payment.captured webhook on REJECTED appointment preserves REJECTED, marks PAID + refundRecommended: true
    const lateCapPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_LateRej01",
            order_id: orderRejectedId,
            amount: 70000,
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    const lateRes = await router(
      makeEvent({
        method: "POST",
        path: "/payments/webhook",
        rawBody: lateCapPayload,
        headers: {
          "X-Razorpay-Signature": computeWebhookSignature(lateCapPayload, WH_SECRET_CURRENT),
          "x-razorpay-event-id": "evt_late_rej_1",
        },
      })
    );
    expect(lateRes.statusCode).toBe(200);

    const apptAfterLate = (await apptsRepo.getById(apptRejected))!;
    expect(apptAfterLate.status).toBe("REJECTED");
    expect(apptAfterLate.paymentStatus).toBe("PAID");
    const ordAfterLate = (await paymentsRepo.getPaymentOrder(apptRejected))!;
    expect(ordAfterLate.refundRecommended).toBe(true);
    expect(
      changedEvents.some(
        (e) =>
          e.action === "PAYMENT_CAPTURED_ON_INACTIVE_APPOINTMENT" &&
          e.appointmentId === apptRejected &&
          e.refundRecommended === true
      )
    ).toBe(true);

    // Exhaust out-of-order inbox item (8 retries) -> DEAD_LETTER + CloudWatch alarm log line
    for (let i = 0; i < 8; i += 1) {
      epoch += 2000;
      await recoveryHandler();
    }
    const deadInbox = await paymentsRepo.getWebhookInbox("evt_oo_refund_1");
    expect(deadInbox?.inboxStatus).toBe("DEAD_LETTER");
    expect(
      recoveryLogs.some((l) => l.includes("PAYMENT_RECOVERY_EXHAUSTED_OR_DEAD_LETTER"))
    ).toBe(true);

    // Expired previous webhook secret rejected with 401
    epoch = Math.floor(Date.parse(previousExpiresAtIso) / 1000) + 10;
    const expiredSigRes = await router(
      makeEvent({
        method: "POST",
        path: "/payments/webhook",
        rawBody: lateCapPayload,
        headers: {
          "X-Razorpay-Signature": computeWebhookSignature(
            lateCapPayload,
            WH_SECRET_PREVIOUS
          ),
          "x-razorpay-event-id": "evt_expired_prev_sig",
        },
      })
    );
    expect(expiredSigRes.statusCode).toBe(401);

    // Concurrent /verify + webhook payment.captured -> single capture + monotonic PAID
    epoch = Math.floor(new Date("2026-12-10T12:00:00Z").getTime() / 1000);
    const apptRace = await bookAppt("2026-12-14", "11:00");
    await apptService.transitionStatus(
      doctor1,
      apptRace,
      { status: "CONFIRMED" },
      { ipAddress: "198.51.100.1", requestId: "conf_race" }
    );
    const raceOrdRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptRace}/payments/order`,
        caller: patient1,
      })
    );
    const raceOrderId = (JSON.parse(raceOrdRes.body) as { checkout: { orderId: string } })
      .checkout.orderId;
    razorpay.seedPayment({
      id: "pay_Race01",
      entity: "payment",
      amount: 70000,
      currency: "INR",
      status: "captured",
      order_id: raceOrderId,
    });
    const raceWhBody = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_Race01",
            order_id: raceOrderId,
            amount: 70000,
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    const [rVerify, rWh] = await Promise.all([
      router(
        makeEvent({
          method: "POST",
          path: `/appointments/${apptRace}/payments/verify`,
          caller: patient1,
          body: {
            razorpay_order_id: raceOrderId,
            razorpay_payment_id: "pay_Race01",
            razorpay_signature: computeCheckoutSignature({
              orderId: raceOrderId,
              paymentId: "pay_Race01",
              keySecret: KEY_SECRET,
            }),
          },
        })
      ),
      router(
        makeEvent({
          method: "POST",
          path: "/payments/webhook",
          rawBody: raceWhBody,
          headers: {
            "X-Razorpay-Signature": computeWebhookSignature(raceWhBody, WH_SECRET_CURRENT),
            "x-razorpay-event-id": "evt_race_cap_1",
          },
        })
      ),
    ]);
    expect(rVerify.statusCode).toBe(200);
    expect(rWh.statusCode).toBe(200);
    const raceAudits = await auditsRepo.queryLogs({ entityId: apptRace });
    expect(raceAudits.items.filter((a) => a.action === "PAYMENT_CAPTURED")).toHaveLength(1);

    // Cancelled appointment late capture also marks refundRecommended
    const apptCancel = await bookAppt("2026-12-14", "12:00");
    const cancelOrdRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptCancel}/payments/order`,
        caller: patient1,
      })
    );
    const cancelOrdId = (JSON.parse(cancelOrdRes.body) as { checkout: { orderId: string } })
      .checkout.orderId;
    await apptService.transitionStatus(
      patient1,
      apptCancel,
      { status: "CANCELLED", reason: "Patient rescheduled" },
      { ipAddress: "198.51.100.77", requestId: "can_late" }
    );
    const cancelCapBody = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_LateCan01",
            order_id: cancelOrdId,
            amount: 70000,
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: "/payments/webhook",
            rawBody: cancelCapBody,
            headers: {
              "X-Razorpay-Signature": computeWebhookSignature(cancelCapBody, WH_SECRET_CURRENT),
              "x-razorpay-event-id": "evt_late_can_1",
            },
          })
        )
      ).statusCode
    ).toBe(200);
    expect((await apptsRepo.getById(apptCancel))?.status).toBe("CANCELLED");
    expect((await paymentsRepo.getPaymentOrder(apptCancel))?.refundRecommended).toBe(true);
  });

  it("enforces partial/full refund reservations, concurrent refund protection, timeout reconciliation, RBAC, pagination, and rate limits", async () => {
    const apptId = await bookAppt("2026-12-15", "10:00");
    const ordRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/order`,
        caller: patient1,
      })
    );
    const orderId = (JSON.parse(ordRes.body) as { checkout: { orderId: string } }).checkout
      .orderId;
    razorpay.seedPayment({
      id: "pay_Rf01",
      entity: "payment",
      amount: 70000,
      currency: "INR",
      status: "captured",
      order_id: orderId,
    });
    await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/verify`,
        caller: patient1,
        body: {
          razorpay_order_id: orderId,
          razorpay_payment_id: "pay_Rf01",
          razorpay_signature: computeCheckoutSignature({
            orderId,
            paymentId: "pay_Rf01",
            keySecret: KEY_SECRET,
          }),
        },
      })
    );

    // RBAC checks
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: `/appointments/${apptId}/payments/refund`,
            caller: patient1,
            body: { reason: "Unauthorized patient refund" },
          })
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await router(
          makeEvent({
            method: "GET",
            path: `/appointments/${apptId}/payments`,
            caller: patient2,
          })
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await router(
          makeEvent({
            method: "GET",
            path: `/appointments/${apptId}/payments`,
            caller: doctor2,
          })
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await router(
          makeEvent({
            method: "GET",
            path: "/admin/payments",
            caller: doctor1,
          })
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await router(
          makeEvent({
            method: "GET",
            path: `/appointments/${apptId}/payments`,
            caller: doctor1,
          })
        )
      ).statusCode
    ).toBe(200);

    // Concurrent partial refund reservations: 40000 + 40000 -> only one wins (zero over-refund!)
    const [rf1, rf2] = await Promise.all([
      router(
        makeEvent({
          method: "POST",
          path: `/appointments/${apptId}/payments/refund`,
          caller: adminUser,
          body: { reason: "Partial consultation fee waiver", amountPaise: 40000 },
        })
      ),
      router(
        makeEvent({
          method: "POST",
          path: `/appointments/${apptId}/payments/refund`,
          caller: adminUser,
          body: { reason: "Concurrent second refund", amountPaise: 40000 },
        })
      ),
    ]);
    expect([rf1.statusCode, rf2.statusCode].sort()).toEqual([200, 409]);

    const afterPart = (await paymentsRepo.getPaymentOrder(apptId))!;
    expect(afterPart.appointmentPaymentStatus).toBe("PARTIALLY_REFUNDED");
    expect(afterPart.refundedAmountPaise).toBe(40000);

    // Over-refund remaining 30000 rejected cleanly
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: `/appointments/${apptId}/payments/refund`,
            caller: adminUser,
            body: { reason: "Excess refund", amountPaise: 30001 },
          })
        )
      ).statusCode
    ).toBe(409);

    // Simulated timeout after remote refund acceptance -> reservation remains REFUND_PENDING, reconciled cleanly without double refund!
    razorpay.nextRefundFault = "TIMEOUT_AFTER_REMOTE_ACCEPTANCE";
    const timedOutRefund = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/refund`,
        caller: adminUser,
        body: { reason: "Remaining fee refund" },
      })
    );
    expect(timedOutRefund.statusCode).toBe(200);
    const timedOutBody = JSON.parse(timedOutRefund.body) as {
      refund: { refundId: string; status: string };
      appointmentPaymentStatus: string;
    };
    expect(timedOutBody.refund.status).toBe("INITIATED");
    expect(timedOutBody.appointmentPaymentStatus).toBe("REFUND_PENDING");

    // Reconcile recovers remote processed refund via GET /payments/:id/refunds (0 extra POST refunds!)
    const callsBeforeRec = razorpay.refundCallCount;
    const recRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/refund/${timedOutBody.refund.refundId}/reconcile`,
        caller: adminUser,
      })
    );
    expect(recRes.statusCode).toBe(200);
    expect(razorpay.refundCallCount).toBe(callsBeforeRec);
    expect(
      (JSON.parse(recRes.body) as { appointmentPaymentStatus: string }).appointmentPaymentStatus
    ).toBe("REFUNDED");

    // Hard 4xx refund failure release test on a fresh captured payment
    const apptFailRf = await bookAppt("2026-12-15", "11:00");
    const ordFailRfRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptFailRf}/payments/order`,
        caller: patient1,
      })
    );
    const ordFailRfId = (
      JSON.parse(ordFailRfRes.body) as { checkout: { orderId: string } }
    ).checkout.orderId;
    razorpay.seedPayment({
      id: "pay_RfHardFail01",
      entity: "payment",
      amount: 70000,
      currency: "INR",
      status: "captured",
      order_id: ordFailRfId,
    });
    await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptFailRf}/payments/verify`,
        caller: patient1,
        body: {
          razorpay_order_id: ordFailRfId,
          razorpay_payment_id: "pay_RfHardFail01",
          razorpay_signature: computeCheckoutSignature({
            orderId: ordFailRfId,
            paymentId: "pay_RfHardFail01",
            keySecret: KEY_SECRET,
          }),
        },
      })
    );
    razorpay.nextRefundFault = "HARD_4XX";
    const hardFailRf = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptFailRf}/payments/refund`,
        caller: adminUser,
        body: { reason: "Full refund rejected" },
      })
    );
    expect(hardFailRf.statusCode).toBe(409);
    const releasedOrd = (await paymentsRepo.getPaymentOrder(apptFailRf))!;
    expect(releasedOrd.appointmentPaymentStatus).toBe("PAID");
    expect(releasedOrd.pendingRefundAmountPaise).toBe(0);

    // Admin paginated listing
    const adminPage1 = await router(
      makeEvent({
        method: "GET",
        path: "/admin/payments",
        caller: adminUser,
        query: { limit: "2" },
      })
    );
    expect(adminPage1.statusCode).toBe(200);
    expect((JSON.parse(adminPage1.body) as { items: unknown[] }).items).toHaveLength(2);
  });

  it("handles async pending refunds, refund.failed/processed webhooks, duplicate captures, recovery sweeps, admin filters, and 429 rate limits", async () => {
    const apptId = await bookAppt("2026-12-16", "10:00");

    // 404/403 authorization checks across order, verify, fail, and list
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: "/appointments/appt_nonexistent/payments/order",
            caller: patient1,
          })
        )
      ).statusCode
    ).toBe(404);
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: `/appointments/${apptId}/payments/order`,
            caller: patient2,
          })
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await router(
          makeEvent({
            method: "GET",
            path: "/appointments/appt_nonexistent/payments",
            caller: adminUser,
          })
        )
      ).statusCode
    ).toBe(404);

    // Order -> payment.failed webhook -> duplicate webhook retry -> capture -> duplicate capture anomaly
    const ordRes = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/order`,
        caller: patient1,
      })
    );
    const orderId = (JSON.parse(ordRes.body) as { checkout: { orderId: string } }).checkout
      .orderId;

    const failWh = JSON.stringify({
      event: "payment.failed",
      payload: {
        payment: {
          entity: {
            id: "pay_FailWh01",
            order_id: orderId,
            amount: 70000,
            currency: "INR",
            status: "failed",
            error_code: "GATEWAY_ERROR",
            error_description: "Timeout at bank",
          },
        },
      },
    });
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: "/payments/webhook",
            rawBody: failWh,
            headers: {
              "X-Razorpay-Signature": computeWebhookSignature(failWh, WH_SECRET_CURRENT),
              "x-razorpay-event-id": "evt_pay_fail_wh_1",
            },
          })
        )
      ).statusCode
    ).toBe(200);
    expect((await apptsRepo.getById(apptId))?.paymentStatus).toBe("FAILED");

    // Capture succeeds cleanly after earlier webhook failure
    razorpay.seedPayment({
      id: "pay_RecCap01",
      entity: "payment",
      amount: 70000,
      currency: "INR",
      status: "captured",
      order_id: orderId,
    });
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: `/appointments/${apptId}/payments/verify`,
            caller: patient1,
            body: {
              razorpay_order_id: orderId,
              razorpay_payment_id: "pay_RecCap01",
              razorpay_signature: computeCheckoutSignature({
                orderId,
                paymentId: "pay_RecCap01",
                keySecret: KEY_SECRET,
              }),
            },
          })
        )
      ).statusCode
    ).toBe(200);

    // Old payment.failed webhook after PAID stays NOOP_MONOTONIC without regressing PAID
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: "/payments/webhook",
            rawBody: failWh,
            headers: {
              "X-Razorpay-Signature": computeWebhookSignature(failWh, WH_SECRET_CURRENT),
              "x-razorpay-event-id": "evt_pay_fail_late_noop",
            },
          })
        )
      ).statusCode
    ).toBe(200);
    expect((await apptsRepo.getById(apptId))?.paymentStatus).toBe("PAID");

    // Secondary duplicate capture webhook flagged without crediting order twice
    const dupCapWh = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_DupSec02",
            order_id: orderId,
            amount: 70000,
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: "/payments/webhook",
            rawBody: dupCapWh,
            headers: {
              "X-Razorpay-Signature": computeWebhookSignature(dupCapWh, WH_SECRET_CURRENT),
              "x-razorpay-event-id": "evt_dup_cap_wh_1",
            },
          })
        )
      ).statusCode
    ).toBe(200);
    const listView = await router(
      makeEvent({
        method: "GET",
        path: `/appointments/${apptId}/payments`,
        caller: adminUser,
      })
    );
    expect(listView.statusCode).toBe(200);
    const listBody = JSON.parse(listView.body) as {
      attempts: Array<{ duplicateCaptureNeedsRefund?: boolean }>;
    };
    expect(listBody.attempts.some((a) => a.duplicateCaptureNeedsRefund)).toBe(true);

    // Async pending refund -> webhook refund.failed releases pending -> retry pending -> webhook refund.processed completes!
    razorpay.nextRefundFault = "RETURN_PENDING";
    const pendingRf1 = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/refund`,
        caller: adminUser,
        body: { reason: "Async pending partial", amountPaise: 30000 },
      })
    );
    expect(pendingRf1.statusCode).toBe(200);
    const rf1Id = (
      JSON.parse(pendingRf1.body) as {
        refund: { refundId: string; razorpayRefundId: string; status: string };
      }
    ).refund;
    expect(rf1Id.status).toBe("PENDING");

    const rfFailWh = JSON.stringify({
      event: "refund.failed",
      payload: {
        refund: {
          entity: {
            id: rf1Id.razorpayRefundId,
            payment_id: "pay_RecCap01",
            amount: 30000,
            currency: "INR",
            status: "failed",
          },
        },
      },
    });
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: "/payments/webhook",
            rawBody: rfFailWh,
            headers: {
              "X-Razorpay-Signature": computeWebhookSignature(rfFailWh, WH_SECRET_CURRENT),
              "x-razorpay-event-id": "evt_rf_fail_wh_1",
            },
          })
        )
      ).statusCode
    ).toBe(200);
    expect((await paymentsRepo.getPaymentOrder(apptId))?.appointmentPaymentStatus).toBe("PAID");

    // Second async pending refund resolved via worker recovery after mock refund completes remotely
    razorpay.nextRefundFault = "TIMEOUT_AFTER_REMOTE_ACCEPTANCE";
    const pendingRf2 = await router(
      makeEvent({
        method: "POST",
        path: `/appointments/${apptId}/payments/refund`,
        caller: adminUser,
        body: { reason: "Worker recovered refund" },
      })
    );
    expect(pendingRf2.statusCode).toBe(200);
    epoch += 40;
    const workerSweep = await recoveryHandler();
    expect(workerSweep.refundsReconciled).toBeGreaterThanOrEqual(1);
    expect((await paymentsRepo.getPaymentOrder(apptId))?.appointmentPaymentStatus).toBe("REFUNDED");

    // Filtered Admin listings
    const filteredAttempts = await router(
      makeEvent({
        method: "GET",
        path: "/admin/payments",
        caller: adminUser,
        query: {
          kind: "ATTEMPT",
          status: "CAPTURED",
          from: "2026-12-01",
          to: "2026-12-30",
        },
      })
    );
    expect(filteredAttempts.statusCode).toBe(200);
    const filteredRefunds = await router(
      makeEvent({
        method: "GET",
        path: "/admin/payments",
        caller: adminUser,
        query: { kind: "REFUND", status: "PROCESSED" },
      })
    );
    expect(filteredRefunds.statusCode).toBe(200);
    expect(
      (
        await router(
          makeEvent({
            method: "GET",
            path: "/admin/payments",
            caller: adminUser,
            query: { from: "2026-12-20", to: "2026-12-10" },
          })
        )
      ).statusCode
    ).toBe(400);

    // Rate limit (429) enforcement on payment order endpoint
    epoch += 61;
    const rl = new RateLimiter(db);
    for (let i = 0; i < 20; i += 1) {
      await rl.enforce({
        policy: { scope: "payment_order", maxRequests: 20, windowSeconds: 60 },
        identifier: patient1.userId,
        nowSeconds: epoch,
      });
    }
    expect(
      (
        await router(
          makeEvent({
            method: "POST",
            path: `/appointments/${apptId}/payments/order`,
            caller: patient1,
          })
        )
      ).statusCode
    ).toBe(429);
  });
});
