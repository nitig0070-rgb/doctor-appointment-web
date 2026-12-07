import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { ZodError, type ZodType } from "zod";
import type { UserRepository } from "../repositories/userRepository.js";
import { AppError, type ApiErrorEnvelope, type AuthenticatedUser } from "../types/common.js";
import {
  authenticateRequest,
  verifyAuthoritativeUserRecord,
  type JwtVerifier,
} from "./auth.js";

const MAX_JSON_BODY_BYTES = 128 * 1024; // 128 KB for JSON APIs (files go direct to S3)

export interface RequestContext {
  event: APIGatewayProxyEvent;
  requestId: string;
  params: Record<string, string>;
  query: Record<string, string>;
  user?: AuthenticatedUser;
}

export type RouteHandler = (ctx: RequestContext) => Promise<{
  statusCode?: number;
  body?: unknown;
  headers?: Record<string, string>;
}>;

export interface RouteDefinition {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string; // e.g. "/appointments/:apptId/status"
  authRequired: boolean;
  handler: RouteHandler;
}

export function parseAllowedCorsOrigins(corsOriginConfig: string): string[] {
  return corsOriginConfig
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter((origin) => origin.length > 0);
}

export function resolveCorsOrigin(
  corsOriginConfig: string,
  requestHeaders?: Record<string, string | undefined>
): string {
  const allowedOrigins = parseAllowedCorsOrigins(corsOriginConfig);
  const fallbackOrigin = allowedOrigins[0] ?? corsOriginConfig.trim();
  if (!requestHeaders || allowedOrigins.length === 0) {
    return fallbackOrigin;
  }

  let rawOrigin: string | undefined;
  for (const [headerName, headerValue] of Object.entries(requestHeaders)) {
    if (headerName.toLowerCase() === "origin" && typeof headerValue === "string") {
      rawOrigin = headerValue;
      break;
    }
  }

  const normalizedOrigin = rawOrigin?.trim().replace(/\/+$/, "");
  if (normalizedOrigin && allowedOrigins.includes(normalizedOrigin)) {
    return normalizedOrigin;
  }

  return fallbackOrigin;
}

export function buildSecurityHeaders(
  corsOrigin: string,
  requestHeaders?: Record<string, string | undefined>
): Record<string, string> {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-store",
    "Vary": "Origin",
    "Access-Control-Allow-Origin": resolveCorsOrigin(corsOrigin, requestHeaders),
    "Access-Control-Allow-Headers": "Content-Type,Authorization,Idempotency-Key",
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
  };
}

export function parseJsonBody<T>(event: APIGatewayProxyEvent, schema: ZodType<T>): T {
  const rawBody = event.body ?? "";
  if (Buffer.byteLength(rawBody, "utf8") > MAX_JSON_BODY_BYTES) {
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds maximum size");
  }
  let parsed: unknown;
  try {
    parsed = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    throw new AppError(400, "BAD_REQUEST", "Malformed JSON request body");
  }
  return schema.parse(parsed);
}

export function matchRoute(
  pattern: string,
  actualPath: string
): Record<string, string> | null {
  const cleanPattern = pattern.replace(/\/+$/, "") || "/";
  const cleanActual = actualPath.replace(/\/+$/, "") || "/";

  const patternSegments = cleanPattern.split("/");
  const actualSegments = cleanActual.split("/");
  if (patternSegments.length !== actualSegments.length) {
    return null;
  }

  const params: Record<string, string> = {};
  for (let i = 0; i < patternSegments.length; i += 1) {
    const pSeg = patternSegments[i]!;
    const aSeg = actualSegments[i]!;
    if (pSeg.startsWith(":")) {
      const key = pSeg.slice(1);
      params[key] = decodeURIComponent(aSeg);
    } else if (pSeg !== aSeg) {
      return null;
    }
  }
  return params;
}

function isZodError(err: unknown): err is ZodError {
  return (
    err instanceof ZodError ||
    (typeof err === "object" &&
      err !== null &&
      "name" in err &&
      (err as { name?: unknown }).name === "ZodError" &&
      "issues" in err &&
      Array.isArray((err as { issues?: unknown }).issues))
  );
}

export function toErrorResponse(
  err: unknown,
  requestId: string,
  corsOrigin: string,
  requestHeaders?: Record<string, string | undefined>
): APIGatewayProxyResult {
  const headers = buildSecurityHeaders(corsOrigin, requestHeaders);

  if (err instanceof AppError) {
    const payload: ApiErrorEnvelope = {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
        requestId,
      },
    };
    return { statusCode: err.statusCode, headers, body: JSON.stringify(payload) };
  }

  if (isZodError(err)) {
    const payload: ApiErrorEnvelope = {
      error: {
        code: "BAD_REQUEST",
        message: "Input validation failed",
        details: {
          issues: err.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
        requestId,
      },
    };
    return { statusCode: 400, headers, body: JSON.stringify(payload) };
  }

  const payload: ApiErrorEnvelope = {
    error: {
      code: "INTERNAL_ERROR",
      message: "An unexpected internal error occurred",
      requestId,
    },
  };
  return { statusCode: 500, headers, body: JSON.stringify(payload) };
}

export function createApiRouter(options: {
  routes: RouteDefinition[];
  jwtVerifier: JwtVerifier;
  corsOrigin: string;
  users?: UserRepository;
}) {
  return async function handleApiEvent(
    event: APIGatewayProxyEvent
  ): Promise<APIGatewayProxyResult> {
    const requestId = event.requestContext?.requestId ?? `req-${Date.now()}`;
    const headers = buildSecurityHeaders(options.corsOrigin, event.headers);
    const method = event.httpMethod.toUpperCase();

    if (method === "OPTIONS") {
      return {
        statusCode: 204,
        headers: { ...headers, "Access-Control-Max-Age": "600" },
        body: "",
      };
    }

    try {
      const path = event.path || "/";
      for (const route of options.routes) {
        if (route.method !== method) continue;
        const params = matchRoute(route.path, path);
        if (!params) continue;

        let user: AuthenticatedUser | undefined;
        if (route.authRequired) {
          const jwtUser = await authenticateRequest(event.headers, options.jwtVerifier);
          user = options.users
            ? await verifyAuthoritativeUserRecord(jwtUser, options.users)
            : jwtUser;
        }

        const query: Record<string, string> = {};
        for (const [k, v] of Object.entries(event.queryStringParameters ?? {})) {
          if (typeof v === "string") query[k] = v;
        }

        const result = await route.handler({
          event,
          requestId,
          params,
          query,
          user,
        });

        return {
          statusCode: result.statusCode ?? 200,
          headers: { ...headers, ...(result.headers ?? {}) },
          body: result.body === undefined ? "" : JSON.stringify(result.body),
        };
      }

      throw new AppError(404, "NOT_FOUND", `Route not found: ${method} ${event.path}`);
    } catch (err) {
      return toErrorResponse(err, requestId, options.corsOrigin, event.headers);
    }
  };
}
