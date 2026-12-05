import { z } from "zod";
import { parseJsonBody, type RouteDefinition } from "../middleware/http.js";
import { extractClientIp } from "../middleware/rateLimit.js";
import type { ReportService } from "../services/reportService.js";

const anyObjectSchema = z.record(z.unknown());

export function createReportRoutes(reportService: ReportService): RouteDefinition[] {
  return [
    {
      method: "POST",
      path: "/appointments/:apptId/reports/upload-url",
      authRequired: true,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await reportService.requestUploadUrl(
          ctx.user!,
          ctx.params.apptId!,
          body,
          {
            ipAddress: extractClientIp(ctx.event),
            requestId: ctx.requestId,
          }
        );
        return { statusCode: 201, body: result };
      },
    },
    {
      method: "POST",
      path: "/appointments/:apptId/reports/:reportId/confirm",
      authRequired: true,
      handler: async (ctx) => {
        const result = await reportService.confirmUpload(
          ctx.user!,
          ctx.params.apptId!,
          ctx.params.reportId!,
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
      path: "/appointments/:apptId/reports",
      authRequired: true,
      handler: async (ctx) => {
        const result = await reportService.listReports(
          ctx.user!,
          ctx.params.apptId!,
          ctx.query
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/appointments/:apptId/reports/:reportId/download-url",
      authRequired: true,
      handler: async (ctx) => {
        const result = await reportService.getDownloadUrl(
          ctx.user!,
          ctx.params.apptId!,
          ctx.params.reportId!,
          {
            ipAddress: extractClientIp(ctx.event),
            requestId: ctx.requestId,
          }
        );
        return { statusCode: 200, body: result };
      },
    },
  ];
}
