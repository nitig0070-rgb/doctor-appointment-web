import type { APIGatewayProxyWebsocketEventV2 } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { createNotificationRecoveryHandler } from "../../../backend/src/handlers/notificationRecovery.js";
import { createDefaultNotificationServiceFromEnv } from "../../../backend/src/handlers/notificationRuntime.js";
import { createWebSocketHandler } from "../../../backend/src/handlers/websocket.js";
import { RateLimiter } from "../../../backend/src/middleware/rateLimit.js";
import {
  AwsApiGatewayWebSocketPublisher,
  NoopWebSocketPublisher,
  normalizeManagementEndpoint,
  type WebSocketPublisher,
} from "../../../backend/src/providers/websocketProvider.js";
import { AuditRepository } from "../../../backend/src/repositories/auditRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import {
  hashWebSocketTicket,
  NotificationRepository,
} from "../../../backend/src/repositories/notificationRepository.js";
import { UserRepository } from "../../../backend/src/repositories/userRepository.js";
import { DoctorService } from "../../../backend/src/services/doctorService.js";
import { NotificationService } from "../../../backend/src/services/notificationService.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";
import {
  InMemoryEmailProvider,
  LocalCognitoTestHarness,
} from "../helpers/mockCognitoAndEmail.js";

class TrackingWsPublisher implements WebSocketPublisher {
  public readonly sent: Array<{ connectionId: string; payload: unknown }> = [];
  public readonly closed: string[] = [];
  public goneIds = new Set<string>();

  async sendToConnection(connectionId: string, payload: unknown) {
    if (this.goneIds.has(connectionId)) return "GONE" as const;
    this.sent.push({ connectionId, payload });
    return "SENT" as const;
  }

  async closeConnection(connectionId: string) {
    this.closed.push(connectionId);
  }
}

function makeWsEvent(params: {
  routeKey: "$connect" | "$disconnect" | "$default" | string;
  connectionId: string;
  queryStringParameters?: Record<string, string>;
  body?: string;
}): APIGatewayProxyWebsocketEventV2 {
  return {
    requestContext: {
      routeKey: params.routeKey,
      eventType:
        params.routeKey === "$connect"
          ? "CONNECT"
          : params.routeKey === "$disconnect"
          ? "DISCONNECT"
          : "MESSAGE",
      connectionId: params.connectionId,
      requestId: `ws_req_${params.connectionId}`,
      apiId: "wsapi",
      stage: "prod",
      domainName: "ws.example.com",
      messageId: "msg1",
      connectedAt: Date.now(),
      messageDirection: "IN",
      requestTimeEpoch: Date.now(),
      requestTime: "now",
      extendedRequestId: "ext1",
      identity: { sourceIp: "203.0.113.55" } as never,
    } as never,
    ...(params.queryStringParameters
      ? { queryStringParameters: params.queryStringParameters }
      : {}),
    ...(params.body !== undefined ? { body: params.body } : {}),
    isBase64Encoded: false,
  } as APIGatewayProxyWebsocketEventV2;
}

describe("WebSocket Handler, Atomic Single-Use Tickets & Publisher Security Unit Tests", () => {
  async function setupWs() {
    const db = new InMemoryDynamoDbAdapter();
    const users = new UserRepository(db);
    const doctors = new DoctorRepository(db);
    const audits = new AuditRepository(db);
    const notifications = new NotificationRepository(db);
    const rateLimiter = new RateLimiter(db);
    const wsPublisher = new TrackingWsPublisher();
    const cognito = new LocalCognitoTestHarness({
      emailProvider: new InMemoryEmailProvider(),
      hmacSecret: "ws-unit-hmac-secret-at-least-32-chars",
    });

    let epoch = Math.floor(new Date("2026-12-10T10:00:00Z").getTime() / 1000);
    const nowSeconds = () => epoch;
    const advance = (secs: number) => {
      epoch += secs;
    };

    const doctorService = new DoctorService({
      doctors,
      users,
      cognito,
      audit: audits,
      nowSeconds,
    });
    const notificationService = new NotificationService({
      notifications,
      users,
      doctors,
      doctorService,
      audits,
      wsPublisher,
      rateLimiter,
      enableNotificationEmails: false,
      wsEndpoint: "wss://ws.example.com/prod",
      nowSeconds,
    });

    await users.createUserProfile({
      userId: "usr_pat_ws",
      name: "WS Patient",
      email: "wspat@example.com",
      role: "PATIENT",
      status: "CONFIRMED",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    });
    await doctors.onboardDoctorTransaction({
      userId: "usr_doc_ws",
      doctorId: "doc_ws_1",
      name: "WS Doctor",
      email: "wsdoc@example.com",
      specialty: "Dermatology",
      qualifications: "MD",
      experienceYears: 5,
      consultationFeeInr: 600,
      nowIso: new Date(epoch * 1000).toISOString(),
    });
    const doc = (await doctors.getDoctorById("doc_ws_1"))!;
    await doctors.updateApprovalTransaction({
      doctorId: doc.doctorId,
      userId: doc.userId,
      approvalStatus: "APPROVED",
      expectedVersion: doc.version,
      nowIso: new Date(epoch * 1000).toISOString(),
    });

    const handler = createWebSocketHandler(notificationService);
    return {
      db,
      doctors,
      notifications,
      notificationService,
      wsPublisher,
      handler,
      advance,
      nowSeconds,
    };
  }

  it("enforces atomic single-use hashed 30s tickets and rejects replay, expiry, malformed, and spoofed connects", async () => {
    const { db, handler, notificationService, notifications, advance } = await setupWs();

    const patCaller = {
      userId: "usr_pat_ws",
      email: "wspat@example.com",
      role: "PATIENT" as const,
      groups: ["PATIENT" as const],
    };

    const issued = await notificationService.issueWebSocketTicket(patCaller, {}, {
      ipAddress: "203.0.113.55",
      requestId: "req_t1",
    });
    expect(issued.expiresInSeconds).toBe(30);

    // DynamoDB stores ONLY sha256(ticket), never plaintext ticket
    const storedTicket = await db.get({
      PK: `WS_TICKET#${hashWebSocketTicket(issued.ticket)}`,
      SK: "META",
    });
    expect(storedTicket).not.toBeNull();
    expect(JSON.stringify(storedTicket)).not.toContain(issued.ticket);

    // Reject spoofed query params
    const spoofed = (await handler(
      makeWsEvent({
        routeKey: "$connect",
        connectionId: "conn_spoof",
        queryStringParameters: {
          ticket: issued.ticket,
          userId: "usr_admin_fake",
          role: "ADMIN",
        },
      })
    )) as { statusCode: number };
    expect(spoofed.statusCode).toBe(401);

    // Concurrent $connect with same single-use ticket: strictly 1 succeeds
    const [c1, c2] = (await Promise.all([
      handler(
        makeWsEvent({
          routeKey: "$connect",
          connectionId: "conn_ok_1",
          queryStringParameters: { ticket: issued.ticket },
        })
      ),
      handler(
        makeWsEvent({
          routeKey: "$connect",
          connectionId: "conn_ok_2",
          queryStringParameters: { ticket: issued.ticket },
        })
      ),
    ])) as Array<{ statusCode: number }>;
    expect([c1.statusCode, c2.statusCode].sort()).toEqual([200, 401]);

    // Expired ticket rejected cleanly
    const t2 = await notificationService.issueWebSocketTicket(patCaller, {}, {
      ipAddress: "203.0.113.55",
      requestId: "req_t2",
    });
    advance(31);
    const expiredRes = (await handler(
      makeWsEvent({
        routeKey: "$connect",
        connectionId: "conn_exp",
        queryStringParameters: { ticket: t2.ticket },
      })
    )) as { statusCode: number };
    expect(expiredRes.statusCode).toBe(401);

    // Malformed ticket rejected
    const badRes = (await handler(
      makeWsEvent({
        routeKey: "$connect",
        connectionId: "conn_bad",
        queryStringParameters: { ticket: "short" },
      })
    )) as { statusCode: number };
    expect(badRes.statusCode).toBe(401);

    expect(await notifications.getConnection("conn_exp")).toBeNull();
  });

  it("blocks doctor WebSocket connections suspended after ticket issuance and handles ping, >4KB, disconnect, and 410 pruning", async () => {
    const { doctors, handler, notificationService, notifications, wsPublisher } =
      await setupWs();

    const docCaller = {
      userId: "usr_doc_ws",
      email: "wsdoc@example.com",
      role: "DOCTOR" as const,
      groups: ["DOCTOR" as const],
      doctorId: "doc_ws_1",
    };

    const ticketBeforeSuspend = await notificationService.issueWebSocketTicket(docCaller, {}, {
      ipAddress: "203.0.113.55",
      requestId: "req_doc_1",
    });

    // Suspend doctor between ticket mint and $connect
    const doc = (await doctors.getDoctorById("doc_ws_1"))!;
    await doctors.updateApprovalTransaction({
      doctorId: doc.doctorId,
      userId: doc.userId,
      approvalStatus: "SUSPENDED",
      expectedVersion: doc.version,
      nowIso: "2026-12-10T10:00:05.000Z",
    });

    const connectAfterSuspend = (await handler(
      makeWsEvent({
        routeKey: "$connect",
        connectionId: "conn_doc_susp",
        queryStringParameters: { ticket: ticketBeforeSuspend.ticket },
      })
    )) as { statusCode: number };
    expect(connectAfterSuspend.statusCode).toBe(403);
    expect(await notifications.getConnection("conn_doc_susp")).toBeNull();

    // Patient $default ping -> pong & oversize frame rejection
    const patCaller = {
      userId: "usr_pat_ws",
      email: "wspat@example.com",
      role: "PATIENT" as const,
      groups: ["PATIENT" as const],
    };
    const patTicket = await notificationService.issueWebSocketTicket(patCaller, {}, {
      ipAddress: "203.0.113.55",
      requestId: "req_pat_ping",
    });
    await handler(
      makeWsEvent({
        routeKey: "$connect",
        connectionId: "conn_pat_live",
        queryStringParameters: { ticket: patTicket.ticket },
      })
    );

    const pingRes = (await handler(
      makeWsEvent({
        routeKey: "$default",
        connectionId: "conn_pat_live",
        body: JSON.stringify({ action: "ping" }),
      })
    )) as { statusCode: number };
    expect(pingRes.statusCode).toBe(200);
    expect(wsPublisher.sent.some((m) => (m.payload as { type: string }).type === "pong")).toBe(
      true
    );

    const hugeRes = (await handler(
      makeWsEvent({
        routeKey: "$default",
        connectionId: "conn_pat_live",
        body: "x".repeat(5000),
      })
    )) as { statusCode: number };
    expect(hugeRes.statusCode).toBe(413);

    const badAction = (await handler(
      makeWsEvent({
        routeKey: "$default",
        connectionId: "conn_pat_live",
        body: JSON.stringify({ action: "broadcast_all", text: "hack" }),
      })
    )) as { statusCode: number };
    expect(badAction.statusCode).toBe(400);

    // AwsApiGatewayWebSocketPublisher 410 Gone handling
    const awsPub = new AwsApiGatewayWebSocketPublisher({
      endpoint: "wss://ws.example.com/prod",
      region: "ap-south-1",
      client: {
        async send() {
          const err = new Error("Gone") as Error & {
            name: string;
            $metadata: { httpStatusCode: number };
          };
          err.name = "GoneException";
          err.$metadata = { httpStatusCode: 410 };
          throw err;
        },
      },
    });
    expect(await awsPub.sendToConnection("conn_gone", { ok: true })).toBe("GONE");

    await handler(makeWsEvent({ routeKey: "$disconnect", connectionId: "conn_pat_live" }));
    expect(await notifications.getConnection("conn_pat_live")).toBeNull();
  });

  it("evicts oldest connections beyond 10 per user, handles GONE/expired $default frames, publisher errors, and runtime factory", async () => {
    const { handler, notificationService, notifications, wsPublisher, advance } = await setupWs();

    const patCaller = {
      userId: "usr_pat_ws",
      email: "wspat@example.com",
      role: "PATIENT" as const,
      groups: ["PATIENT" as const],
    };

    for (let i = 1; i <= 11; i += 1) {
      const t = await notificationService.issueWebSocketTicket(patCaller, {}, {
        ipAddress: "203.0.113.55",
        requestId: `req_cap_${i}`,
      });
      advance(1);
      const res = (await handler(
        makeWsEvent({
          routeKey: "$connect",
          connectionId: `conn_cap_${i}`,
          queryStringParameters: { ticket: t.ticket },
        })
      )) as { statusCode: number };
      expect(res.statusCode).toBe(200);
    }

    // Oldest connection conn_cap_1 evicted cleanly
    expect(wsPublisher.closed).toContain("conn_cap_1");
    expect(await notifications.getConnection("conn_cap_1")).toBeNull();

    // $default ping when underlying connection returns GONE prunes it
    wsPublisher.goneIds.add("conn_cap_11");
    const pongGone = (await handler(
      makeWsEvent({
        routeKey: "$default",
        connectionId: "conn_cap_11",
        body: JSON.stringify({ action: "ping" }),
      })
    )) as { statusCode: number };
    expect(pongGone.statusCode).toBe(200);
    expect(await notifications.getConnection("conn_cap_11")).toBeNull();

    // Invalid JSON frame and expired TTL connection rejection
    const badJson = (await handler(
      makeWsEvent({
        routeKey: "$default",
        connectionId: "conn_cap_10",
        body: "{bad",
      })
    )) as { statusCode: number };
    expect(badJson.statusCode).toBe(400);

    advance(7300); // expire connection TTL
    const expConnRes = (await handler(
      makeWsEvent({
        routeKey: "$default",
        connectionId: "conn_cap_10",
        body: JSON.stringify({ action: "ping" }),
      })
    )) as { statusCode: number };
    expect(expConnRes.statusCode).toBe(401);
    expect(await notifications.getConnection("conn_cap_10")).toBeNull();

    // Missing connectionId and unsupported routeKey in handler
    const noConn = (await handler({
      requestContext: { routeKey: "$connect" } as never,
    } as never)) as { statusCode: number };
    expect(noConn.statusCode).toBe(400);

    const weirdRoute = (await handler(
      makeWsEvent({ routeKey: "customRoute", connectionId: "conn_x" })
    )) as { statusCode: number };
    expect(weirdRoute.statusCode).toBe(400);

    // Revoking tickets rejects unconsumed ticket
    const revokedTicket = await notificationService.issueWebSocketTicket(patCaller, {}, {
      ipAddress: "203.0.113.55",
      requestId: "req_rev_t",
    });
    await notificationService.revokeUserConnections("usr_pat_ws");
    const revokedRes = (await handler(
      makeWsEvent({
        routeKey: "$connect",
        connectionId: "conn_after_rev",
        queryStringParameters: { ticket: revokedTicket.ticket },
      })
    )) as { statusCode: number };
    expect(revokedRes.statusCode).toBe(401);

    // Provider unit checks: normalizeManagementEndpoint, closeConnection (200, 410, 500), non-410 error, Noop
    expect(normalizeManagementEndpoint("wss://abc.execute-api.ap-south-1.amazonaws.com/prod/")).toBe(
      "https://abc.execute-api.ap-south-1.amazonaws.com/prod"
    );

    const errPub = new AwsApiGatewayWebSocketPublisher({
      endpoint: "https://ws.example.com/prod",
      region: "ap-south-1",
      client: {
        async send(cmd: unknown) {
          const name = (cmd as { constructor: { name: string } }).constructor.name;
          if (name === "DeleteConnectionCommand") {
            const err = new Error("Gone") as Error & { name: string };
            err.name = "GoneException";
            throw err;
          }
          throw new Error("Transient 500");
        },
      },
    });
    await expect(errPub.closeConnection("c1")).resolves.toBeUndefined();
    await expect(errPub.sendToConnection("c1", { a: 1 })).rejects.toThrow("Transient 500");

    const closeFailPub = new AwsApiGatewayWebSocketPublisher({
      endpoint: "https://ws.example.com/prod",
      region: "ap-south-1",
      client: {
        async send() {
          throw new Error("AccessDenied");
        },
      },
    });
    await expect(closeFailPub.closeConnection("c1")).rejects.toThrow("AccessDenied");

    const noop = new NoopWebSocketPublisher();
    expect(await noop.sendToConnection()).toBe("SENT");
    await expect(noop.closeConnection()).resolves.toBeUndefined();

    // NotificationRuntime & Recovery logger verification
    const svcNoWs = createDefaultNotificationServiceFromEnv({
      env: { NODE_ENV: "test", WEBSOCKET_ENDPOINT: "" },
    });
    expect(svcNoWs).toBeDefined();
    const svcWithWs = createDefaultNotificationServiceFromEnv({
      includeRateLimiter: true,
      env: { NODE_ENV: "test", WEBSOCKET_ENDPOINT: "wss://ws.example.com/prod" },
    });
    expect(svcWithWs).toBeDefined();

    const logs: string[] = [];
    const recHandler = createNotificationRecoveryHandler(notificationService, {
      logger: (line) => logs.push(line),
    });
    const sweep = await recHandler();
    expect(sweep.deadLettered).toBe(0);
    expect(JSON.parse(logs[0]!).event).toBe("NOTIFICATION_RECOVERY_SWEEP_COMPLETED");
  });
});
