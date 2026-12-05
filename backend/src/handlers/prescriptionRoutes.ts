import { z } from "zod";
import { parseJsonBody, type RouteDefinition } from "../middleware/http.js";
import { extractClientIp } from "../middleware/rateLimit.js";
import type { PrescriptionService } from "../services/prescriptionService.js";

const anyObjectSchema = z.record(z.unknown());

export function createPrescriptionRoutes(
  prescriptionService: PrescriptionService
): RouteDefinition[] {
  return [
    {
      method: "POST",
      path: "/appointments/:apptId/prescriptions",
      authRequired: true,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const idempotencyKey =
          ctx.event.headers?.["Idempotency-Key"] ??
          ctx.event.headers?.["idempotency-key"];
        const result = await prescriptionService.createPrescription(
          ctx.user!,
          ctx.params.apptId!,
          body,
          {
            idempotencyKey,
            ipAddress: extractClientIp(ctx.event),
            requestId: ctx.requestId,
          }
        );
        return { statusCode: 201, body: result };
      },
    },
    {
      method: "POST",
      path: "/appointments/:apptId/prescriptions/:prescriptionId/amend",
      authRequired: true,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const idempotencyKey =
          ctx.event.headers?.["Idempotency-Key"] ??
          ctx.event.headers?.["idempotency-key"];
        const result = await prescriptionService.amendPrescription(
          ctx.user!,
          ctx.params.apptId!,
          ctx.params.prescriptionId!,
          body,
          {
            idempotencyKey,
            ipAddress: extractClientIp(ctx.event),
            requestId: ctx.requestId,
          }
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/appointments/:apptId/prescriptions",
      authRequired: true,
      handler: async (ctx) => {
        const result = await prescriptionService.listAppointmentPrescriptions(
          ctx.user!,
          ctx.params.apptId!,
          ctx.query
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/appointments/:apptId/prescriptions/:prescriptionId",
      authRequired: true,
      handler: async (ctx) => {
        const result = await prescriptionService.getPrescriptionById(
          ctx.user!,
          ctx.params.apptId!,
          ctx.params.prescriptionId!
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/appointments/:apptId/prescriptions/:prescriptionId/versions",
      authRequired: true,
      handler: async (ctx) => {
        const result = await prescriptionService.listPrescriptionVersions(
          ctx.user!,
          ctx.params.apptId!,
          ctx.params.prescriptionId!,
          ctx.query
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/prescriptions",
      authRequired: true,
      handler: async (ctx) => {
        const result = await prescriptionService.listCallerPrescriptions(
          ctx.user!,
          ctx.query
        );
        return { statusCode: 200, body: result };
      },
    },
  ];
}
