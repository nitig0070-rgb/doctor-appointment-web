import type { APIGatewayProxyEvent } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { requireRole, type JwtVerifier } from "../../../backend/src/middleware/auth.js";
import { createApiRouter, parseJsonBody } from "../../../backend/src/middleware/http.js";

function makeEvent(overrides: Partial<APIGatewayProxyEvent> = {}): APIGatewayProxyEvent {
  return {
    body: null,
    headers: {},
    multiValueHeaders: {},
    httpMethod: "GET",
    isBase64Encoded: false,
    path: "/",
    pathParameters: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: "/",
    requestContext: {
      accountId: "123",
      apiId: "api",
      authorizer: null,
      httpMethod: overrides.httpMethod ?? "GET",
      identity: {} as APIGatewayProxyEvent["requestContext"]["identity"],
      path: overrides.path ?? "/",
      protocol: "HTTP/1.1",
      requestId: "test-req-1",
      requestTimeEpoch: 0,
      resourceId: "res",
      resourcePath: "/",
      stage: "test",
    },
    ...overrides,
  };
}

const verifier: JwtVerifier = {
  async verify(token: string) {
    if (token === "patient") {
      return { sub: "u1", email: "p@example.com", "cognito:groups": ["PATIENT"] };
    }
    if (token === "admin") {
      return { sub: "u2", email: "a@example.com", "cognito:groups": ["ADMIN"] };
    }
    throw new Error("bad token");
  },
};

describe("API Lambda HTTP router", () => {
  const router = createApiRouter({
    corsOrigin: "https://web.example.com",
    jwtVerifier: verifier,
    routes: [
      {
        method: "GET",
        path: "/health",
        authRequired: false,
        handler: async () => ({ body: { ok: true } }),
      },
      {
        method: "POST",
        path: "/appointments/:apptId/echo",
        authRequired: true,
        handler: async (ctx) => {
          const body = parseJsonBody(
            ctx.event,
            z.object({ note: z.string().min(1) }).strict()
          );
          return {
            statusCode: 201,
            body: { apptId: ctx.params.apptId, userId: ctx.user?.userId, note: body.note },
          };
        },
      },
      {
        method: "GET",
        path: "/admin/stats",
        authRequired: true,
        handler: async (ctx) => {
          requireRole(ctx.user!, ["ADMIN"]);
          return { body: { total: 42 } };
        },
      },
      {
        method: "GET",
        path: "/boom",
        authRequired: false,
        handler: async () => {
          throw new Error("sensitive db stack detail");
        },
      },
    ],
  });

  it("handles OPTIONS preflight and security headers", async () => {
    const res = await router(makeEvent({ httpMethod: "OPTIONS", path: "/health" }));
    expect(res.statusCode).toBe(204);
    expect(res.headers?.["Access-Control-Allow-Origin"]).toBe("https://web.example.com");
    expect(res.headers?.["X-Content-Type-Options"]).toBe("nosniff");
  });

  it("returns 404 for unknown routes", async () => {
    const res = await router(makeEvent({ httpMethod: "GET", path: "/missing" }));
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe("NOT_FOUND");
  });

  it("parses path params and Zod-validated JSON body for authenticated routes", async () => {
    const res = await router(
      makeEvent({
        httpMethod: "POST",
        path: "/appointments/appt-99/echo",
        headers: { Authorization: "Bearer patient" },
        body: JSON.stringify({ note: "checkup" }),
      })
    );
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body)).toEqual({
      apptId: "appt-99",
      userId: "u1",
      note: "checkup",
    });
  });

  it("returns 400 on malformed JSON or Zod validation errors", async () => {
    const badJson = await router(
      makeEvent({
        httpMethod: "POST",
        path: "/appointments/appt-99/echo",
        headers: { Authorization: "Bearer patient" },
        body: "{bad",
      })
    );
    expect(badJson.statusCode).toBe(400);

    const badSchema = await router(
      makeEvent({
        httpMethod: "POST",
        path: "/appointments/appt-99/echo",
        headers: { Authorization: "Bearer patient" },
        body: JSON.stringify({ note: "", unknownField: true }),
      })
    );
    expect(badSchema.statusCode).toBe(400);
    expect(JSON.parse(badSchema.body).error.code).toBe("BAD_REQUEST");
  });

  it("blocks non-admin from /admin/stats with 403 and allows admin", async () => {
    const forbidden = await router(
      makeEvent({
        httpMethod: "GET",
        path: "/admin/stats",
        headers: { Authorization: "Bearer patient" },
      })
    );
    expect(forbidden.statusCode).toBe(403);

    const allowed = await router(
      makeEvent({
        httpMethod: "GET",
        path: "/admin/stats",
        headers: { Authorization: "Bearer admin" },
      })
    );
    expect(allowed.statusCode).toBe(200);
    expect(JSON.parse(allowed.body)).toEqual({ total: 42 });
  });

  it("masks unexpected 500 error messages without leaking internal details", async () => {
    const res = await router(makeEvent({ httpMethod: "GET", path: "/boom" }));
    expect(res.statusCode).toBe(500);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(body.error.message).not.toContain("sensitive db stack detail");
  });

  it("matches comma-separated CORS origins strictly without reflecting untrusted origins", async () => {
    const multiOriginRouter = createApiRouter({
      corsOrigin: "https://doctor-appointment-web-silk.vercel.app, http://localhost:3000/",
      jwtVerifier: verifier,
      routes: [
        {
          method: "GET",
          path: "/health",
          authRequired: false,
          handler: async () => ({ body: { ok: true } }),
        },
        {
          method: "GET",
          path: "/boom",
          authRequired: false,
          handler: async () => {
            throw new Error("internal");
          },
        },
      ],
    });

    const vercelPreflight = await multiOriginRouter(
      makeEvent({
        httpMethod: "OPTIONS",
        path: "/health",
        headers: { Origin: "https://doctor-appointment-web-silk.vercel.app" },
      })
    );
    expect(vercelPreflight.statusCode).toBe(204);
    expect(vercelPreflight.headers?.["Access-Control-Allow-Origin"]).toBe(
      "https://doctor-appointment-web-silk.vercel.app"
    );
    expect(vercelPreflight.headers?.["Vary"]).toBe("Origin");
    expect(vercelPreflight.headers?.["Access-Control-Max-Age"]).toBe("600");

    const localGet = await multiOriginRouter(
      makeEvent({
        httpMethod: "GET",
        path: "/health",
        headers: { origin: "http://localhost:3000" },
      })
    );
    expect(localGet.statusCode).toBe(200);
    expect(localGet.headers?.["Access-Control-Allow-Origin"]).toBe("http://localhost:3000");

    const localErr = await multiOriginRouter(
      makeEvent({
        httpMethod: "GET",
        path: "/boom",
        headers: { origin: "http://localhost:3000" },
      })
    );
    expect(localErr.statusCode).toBe(500);
    expect(localErr.headers?.["Access-Control-Allow-Origin"]).toBe("http://localhost:3000");

    const untrustedGet = await multiOriginRouter(
      makeEvent({
        httpMethod: "GET",
        path: "/health",
        headers: { Origin: "https://evil.example.com" },
      })
    );
    expect(untrustedGet.statusCode).toBe(200);
    expect(untrustedGet.headers?.["Access-Control-Allow-Origin"]).toBe(
      "https://doctor-appointment-web-silk.vercel.app"
    );
  });
});
