import type { APIGatewayProxyEvent } from "aws-lambda";
import { z } from "zod";
import { parseJsonBody, type RouteDefinition } from "../middleware/http.js";
import { extractClientIp } from "../middleware/rateLimit.js";
import type { NotificationService } from "../services/notificationService.js";
import { AppError } from "../types/common.js";

const optionalEmptyBodySchema = z.object({}).strict();

function extractIdempotencyKey(event: APIGatewayProxyEvent): string | undefined {
  return (
    event.headers?.["Idempotency-Key"] ??
    event.headers?.["idempotency-key"] ??
    undefined
  );
}

export function createNotificationRoutes(
  notificationService: NotificationService
): RouteDefinition[] {
  return [
    {
      method: "POST",
      path: "/realtime/ws-ticket",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const body = ctx.event.body
          ? parseJsonBody(ctx.event, optionalEmptyBodySchema)
          : {};
        const result = await notificationService.issueWebSocketTicket(ctx.user, body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return {
          statusCode: 200,
          body: result,
        };
      },
    },
    {
      method: "GET",
      path: "/notifications",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const result = await notificationService.listNotifications(ctx.user, ctx.query);
        return {
          statusCode: 200,
          body: result,
        };
      },
    },
    {
      method: "GET",
      path: "/notifications/unread-count",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const result = await notificationService.getUnreadCount(ctx.user);
        return {
          statusCode: 200,
          body: result,
        };
      },
    },
    {
      method: "PATCH",
      path: "/notifications/:notifId/read",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const body = ctx.event.body
          ? parseJsonBody(ctx.event, optionalEmptyBodySchema)
          : {};
        const result = await notificationService.markNotificationRead(
          ctx.user,
          ctx.params.notifId!,
          body,
          { idempotencyKey: extractIdempotencyKey(ctx.event) }
        );
        return {
          statusCode: 200,
          body: result,
        };
      },
    },
    {
      method: "PATCH",
      path: "/notifications/:notifId/unread",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const body = ctx.event.body
          ? parseJsonBody(ctx.event, optionalEmptyBodySchema)
          : {};
        const result = await notificationService.markNotificationUnread(
          ctx.user,
          ctx.params.notifId!,
          body,
          { idempotencyKey: extractIdempotencyKey(ctx.event) }
        );
        return {
          statusCode: 200,
          body: result,
        };
      },
    },
    {
      method: "POST",
      path: "/notifications/read-all",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const body = ctx.event.body
          ? parseJsonBody(ctx.event, optionalEmptyBodySchema)
          : {};
        const result = await notificationService.markAllRead(ctx.user, body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return {
          statusCode: 200,
          body: result,
        };
      },
    },
  ];
}
