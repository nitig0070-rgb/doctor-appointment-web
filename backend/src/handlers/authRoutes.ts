import { z } from "zod";
import { parseJsonBody, type RouteDefinition } from "../middleware/http.js";
import { extractClientIp } from "../middleware/rateLimit.js";
import type { AuthService } from "../services/authService.js";

const anyObjectSchema = z.record(z.unknown());

export function createAuthRoutes(authService: AuthService): RouteDefinition[] {
  return [
    {
      method: "POST",
      path: "/auth/register",
      authRequired: false,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await authService.register(body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 201, body: result };
      },
    },
    {
      method: "POST",
      path: "/auth/doctor/register",
      authRequired: false,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await authService.registerDoctor(body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 201, body: result };
      },
    },
    {
      method: "POST",
      path: "/auth/register/confirm",
      authRequired: false,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await authService.confirmRegistration(body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "POST",
      path: "/auth/doctor/register/confirm",
      authRequired: false,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await authService.confirmRegistration(body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "POST",
      path: "/auth/register/resend",
      authRequired: false,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await authService.resendRegistrationCode(body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "POST",
      path: "/auth/doctor/register/resend",
      authRequired: false,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await authService.resendRegistrationCode(body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "POST",
      path: "/auth/otp/request",
      authRequired: false,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await authService.requestLoginOtp(body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "POST",
      path: "/auth/otp/verify",
      authRequired: false,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await authService.verifyLoginOtp(body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "POST",
      path: "/auth/refresh",
      authRequired: false,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await authService.refreshSession(body, {
          ipAddress: extractClientIp(ctx.event),
        });
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/me",
      authRequired: true,
      handler: async (ctx) => {
        const result = await authService.getMe(ctx.user!);
        return { statusCode: 200, body: result };
      },
    },
  ];
}
