import { describe, expect, it } from "vitest";
import {
  authenticateRequest,
  requireRole,
  resolveRoleFromGroups,
  type JwtVerifier,
} from "../../../backend/src/middleware/auth.js";
import {
  buildSafeUpdateExpression,
  decodeCursor,
  encodeCursor,
} from "../../../backend/src/repositories/dynamoAdapter.js";
import {
  assertSafeUserText,
  safeTextSchema,
} from "../../../backend/src/security/sanitize.js";
import { AppError } from "../../../backend/src/types/common.js";

describe("Security: XSS & SQLi validation + safe DynamoDB expressions", () => {
  const nameSchema = safeTextSchema({ field: "name", min: 2, max: 60 });

  it("rejects SQL injection style payloads", () => {
    const sqliPayloads = [
      "' OR 1=1 --",
      `" OR "a"="a`,
      "admin' UNION SELECT password FROM users --",
      "test; DROP TABLE appointments; --",
    ];
    for (const payload of sqliPayloads) {
      expect(() => assertSafeUserText(payload, "query")).toThrow(AppError);
      expect(() => nameSchema.parse(payload)).toThrow();
    }
  });

  it("rejects XSS style payloads", () => {
    const xssPayloads = [
      "<script>alert('xss')</script>",
      `<img src=x onerror=alert(1)>`,
      "javascript:alert(document.cookie)",
      "data:text/html,<script>evil()</script>",
      `<iframe src="https://evil.example"></iframe>`,
    ];
    for (const payload of xssPayloads) {
      expect(() => assertSafeUserText(payload, "notes")).toThrow(AppError);
      expect(() => nameSchema.parse(payload)).toThrow();
    }
  });

  it("accepts clean clinical text and names", () => {
    expect(nameSchema.parse("  Dr. Asha Sharma  ")).toBe("Dr. Asha Sharma");
    expect(assertSafeUserText("Mild fever for 2 days; take rest.", "notes")).toBe(
      "Mild fever for 2 days; take rest."
    );
  });

  it("builds parameterized DynamoDB update expressions and rejects invalid attribute names", () => {
    const expr = buildSafeUpdateExpression(
      { status: "CONFIRMED", notes: "' OR 1=1 --" },
      { confirmedCount: 1 }
    );
    expect(expr.updateExpression).toBe("SET #u0 = :u0, #u1 = :u1 ADD #a2 :a2");
    expect(expr.expressionAttributeNames).toEqual({
      "#u0": "status",
      "#u1": "notes",
      "#a2": "confirmedCount",
    });
    // Untrusted values stay isolated inside ExpressionAttributeValues, never in expression text
    expect(expr.expressionAttributeValues[":u1"]).toBe("' OR 1=1 --");
    expect(expr.expressionAttributeValues[":a2"]).toBe(1);

    expect(() => buildSafeUpdateExpression({ "bad;field": "x" })).toThrow(AppError);
  });

  it("validates pagination cursors and rejects tampered cursors", () => {
    const encoded = encodeCursor({ PK: "APPT#1", SK: "META" });
    expect(decodeCursor(encoded)).toEqual({ PK: "APPT#1", SK: "META" });

    const invalidPayload = Buffer.from(
      JSON.stringify({ PK: "APPT#1", extraInjected: true }),
      "utf8"
    ).toString("base64url");
    expect(() => decodeCursor(invalidPayload)).toThrow(AppError);
    expect(() => decodeCursor("not-valid-json-cursor")).toThrow(AppError);
  });
});

describe("Security: JWT authentication & RBAC isolation", () => {
  const validVerifier: JwtVerifier = {
    async verify(token: string) {
      if (token === "patient-token") {
        return { sub: "user-1", email: "p@example.com", "cognito:groups": ["PATIENT"] };
      }
      if (token === "doctor-token") {
        return {
          sub: "user-2",
          email: "d@example.com",
          "cognito:groups": ["DOCTOR"],
          "custom:doctorId": "doc-2",
        };
      }
      if (token === "admin-token") {
        return { sub: "user-3", email: "a@example.com", "cognito:groups": ["ADMIN"] };
      }
      if (token === "no-role-token") {
        return { sub: "user-4", email: "x@example.com", "cognito:groups": [] };
      }
      throw new Error("jwt expired");
    },
  };

  it("rejects missing, malformed, or invalid JWT tokens with 401", async () => {
    await expect(authenticateRequest(undefined, validVerifier)).rejects.toMatchObject({
      statusCode: 401,
    });
    await expect(
      authenticateRequest({ Authorization: "Basic abc" }, validVerifier)
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      authenticateRequest({ Authorization: "Bearer expired-token" }, validVerifier)
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects tokens without a valid role group with 403", async () => {
    await expect(
      authenticateRequest({ Authorization: "Bearer no-role-token" }, validVerifier)
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(() => resolveRoleFromGroups(["UNKNOWN"])).toThrow(AppError);
  });

  it("blocks PATIENT and DOCTOR from ADMIN-only resources with 403", async () => {
    const patient = await authenticateRequest(
      { Authorization: "Bearer patient-token" },
      validVerifier
    );
    const doctor = await authenticateRequest(
      { Authorization: "Bearer doctor-token" },
      validVerifier
    );
    const admin = await authenticateRequest(
      { Authorization: "Bearer admin-token" },
      validVerifier
    );

    expect(() => requireRole(patient, ["ADMIN"])).toThrow(AppError);
    expect(() => requireRole(doctor, ["ADMIN"])).toThrow(AppError);
    expect(() => requireRole(admin, ["ADMIN"])).not.toThrow();
    expect(doctor.doctorId).toBe("doc-2");
  });
});
