import { z } from "zod";
import { parseJsonBody, type RouteDefinition } from "../middleware/http.js";
import { extractClientIp } from "../middleware/rateLimit.js";
import type { AdminService } from "../services/adminService.js";
import { AppError } from "../types/common.js";

const anyObjectSchema = z.record(z.unknown());

export function createAdminRoutes(adminService: AdminService): RouteDefinition[] {
  return [
    {
      method: "GET",
      path: "/admin/dashboard/charts",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const result = await adminService.getDashboardCharts(ctx.user, ctx.query);
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/admin/audit-logs",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const result = await adminService.listAuditLogs(ctx.user, ctx.query);
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/admin/users",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const result = await adminService.listUsers(ctx.user, ctx.query);
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "PATCH",
      path: "/admin/users/:userId/status",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await adminService.updateUserStatus(
          ctx.user,
          ctx.params.userId!,
          body,
          {
            ipAddress: extractClientIp(ctx.event),
            requestId: ctx.requestId,
          }
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "PATCH",
      path: "/admin/users/:userId/role",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await adminService.updateUserRole(
          ctx.user,
          ctx.params.userId!,
          body,
          {
            ipAddress: extractClientIp(ctx.event),
            requestId: ctx.requestId,
          }
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/admin/config",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const result = await adminService.getSystemConfig(ctx.user);
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "PATCH",
      path: "/admin/config",
      authRequired: true,
      handler: async (ctx) => {
        if (!ctx.user) {
          throw new AppError(401, "UNAUTHORIZED", "Authentication required");
        }
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await adminService.updateSystemConfig(ctx.user, body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 200, body: result };
      },
    },
  ];
}
