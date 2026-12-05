import { z } from "zod";
import { parseJsonBody, type RouteDefinition } from "../middleware/http.js";
import { extractClientIp } from "../middleware/rateLimit.js";
import type { AppointmentService } from "../services/appointmentService.js";

const anyObjectSchema = z.record(z.unknown());

export function createAppointmentRoutes(
  appointmentService: AppointmentService
): RouteDefinition[] {
  return [
    {
      method: "POST",
      path: "/appointments",
      authRequired: true,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const idempotencyKey =
          ctx.event.headers?.["Idempotency-Key"] ??
          ctx.event.headers?.["idempotency-key"];
        const result = await appointmentService.bookAppointment(ctx.user!, body, {
          idempotencyKey,
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 201, body: result };
      },
    },
    {
      method: "GET",
      path: "/appointments",
      authRequired: true,
      handler: async (ctx) => {
        const result = await appointmentService.listAppointments(ctx.user!, ctx.query);
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/appointments/:apptId",
      authRequired: true,
      handler: async (ctx) => {
        const result = await appointmentService.getAppointmentById(
          ctx.user!,
          ctx.params.apptId!
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "PATCH",
      path: "/appointments/:apptId/status",
      authRequired: true,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await appointmentService.transitionStatus(
          ctx.user!,
          ctx.params.apptId!,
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
      method: "DELETE",
      path: "/appointments/:apptId",
      authRequired: true,
      handler: async (ctx) => {
        const result = await appointmentService.deleteAppointment(
          ctx.user!,
          ctx.params.apptId!,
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
