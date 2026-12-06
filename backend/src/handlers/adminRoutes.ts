import type { RouteDefinition } from "../middleware/http.js";
import type { AdminService } from "../services/adminService.js";
import { AppError } from "../types/common.js";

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
  ];
}
