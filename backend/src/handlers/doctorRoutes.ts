import { z } from "zod";
import { parseJsonBody, type RouteDefinition } from "../middleware/http.js";
import { extractClientIp } from "../middleware/rateLimit.js";
import type { DoctorService } from "../services/doctorService.js";
import { AppError } from "../types/common.js";

const anyObjectSchema = z.record(z.unknown());

export function createDoctorRoutes(doctorService: DoctorService): RouteDefinition[] {
  return [
    {
      method: "POST",
      path: "/admin/doctors",
      authRequired: true,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await doctorService.createDoctorByAdmin(ctx.user!, body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: result.created ? 201 : 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/admin/doctors",
      authRequired: true,
      handler: async (ctx) => {
        const result = await doctorService.listAdminDoctors(ctx.user!, ctx.query);
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "PATCH",
      path: "/admin/doctors/:doctorId/approval",
      authRequired: true,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await doctorService.updateDoctorApproval(
          ctx.user!,
          ctx.params.doctorId!,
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
      method: "POST",
      path: "/admin/doctors/reconcile-sync",
      authRequired: true,
      handler: async (ctx) => {
        const result = await doctorService.reconcilePendingCognitoSyncs(ctx.user!, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/doctors",
      authRequired: true,
      handler: async (ctx) => {
        const result = await doctorService.listApprovedDoctors(ctx.query);
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/doctors/:doctorId/slots",
      authRequired: true,
      handler: async (ctx) => {
        const date = ctx.query.date;
        if (!date) {
          throw new AppError(400, "BAD_REQUEST", "Query parameter 'date' is required");
        }
        const result = await doctorService.getDoctorSlotsForDate(
          ctx.params.doctorId!,
          date
        );
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "POST",
      path: "/doctor/slots",
      authRequired: true,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await doctorService.createDoctorSlot(ctx.user!, body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 201, body: result };
      },
    },
    {
      method: "GET",
      path: "/doctor/profile",
      authRequired: true,
      handler: async (ctx) => {
        const result = await doctorService.getDoctorProfile(ctx.user!);
        return { statusCode: 200, body: { doctor: result } };
      },
    },
    {
      method: "PATCH",
      path: "/doctor/profile",
      authRequired: true,
      handler: async (ctx) => {
        const body = parseJsonBody(ctx.event, anyObjectSchema);
        const result = await doctorService.updateDoctorProfile(ctx.user!, body, {
          ipAddress: extractClientIp(ctx.event),
          requestId: ctx.requestId,
        });
        return { statusCode: 200, body: { doctor: result } };
      },
    },
    {
      method: "GET",
      path: "/doctor/patients",
      authRequired: true,
      handler: async (ctx) => {
        const result = await doctorService.listAuthorizedPatients(ctx.user!, ctx.query);
        return { statusCode: 200, body: result };
      },
    },
    {
      method: "DELETE",
      path: "/doctor/slots/:date/:startTime",
      authRequired: true,
      handler: async (ctx) => {
        const result = await doctorService.deleteDoctorSlot(
          ctx.user!,
          {
            date: ctx.params.date!,
            startTime: ctx.params.startTime!,
          },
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
