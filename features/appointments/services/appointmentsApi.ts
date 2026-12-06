import { getDefaultApiClient, type WebApiClient } from "../../../lib/api/client";
import type {
  AppointmentsListResponse,
  AppointmentStatus,
  AppointmentView,
  BookAppointmentInput,
  BookAppointmentResponse,
} from "../../../lib/types/api";
import { generateIdempotencyKey } from "../../../lib/validation/clinic";

export function createAppointmentsApi(apiClient?: WebApiClient) {
  const api = apiClient ?? getDefaultApiClient();

  return {
    async listAppointments(params?: {
      status?: AppointmentStatus | "";
      q?: string;
      from?: string;
      to?: string;
      limit?: number;
      cursor?: string;
    }): Promise<AppointmentsListResponse> {
      return api.get<AppointmentsListResponse>("/appointments", {
        status: params?.status || undefined,
        q: params?.q?.trim() || undefined,
        from: params?.from || undefined,
        to: params?.to || undefined,
        limit: params?.limit ?? 20,
        cursor: params?.cursor,
      });
    },

    async getAppointmentById(appointmentId: string): Promise<AppointmentView> {
      return api.get<AppointmentView>(
        `/appointments/${encodeURIComponent(appointmentId)}`
      );
    },

    async bookAppointment(
      input: BookAppointmentInput,
      idempotencyKey = generateIdempotencyKey("appt-book")
    ): Promise<BookAppointmentResponse> {
      return api.post<BookAppointmentResponse>(
        "/appointments",
        {
          doctorId: input.doctorId.trim(),
          date: input.date.trim(),
          startTime: input.startTime.trim(),
          reason: input.reason.trim(),
        },
        { idempotencyKey }
      );
    },

    async transitionStatus(
      appointmentId: string,
      input: {
        status: "CONFIRMED" | "REJECTED" | "CANCELLED" | "COMPLETED";
        reason?: string;
      }
    ): Promise<AppointmentView> {
      return api.patch<AppointmentView>(
        `/appointments/${encodeURIComponent(appointmentId)}/status`,
        {
          status: input.status,
          ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        }
      );
    },

    async deleteAppointment(appointmentId: string): Promise<AppointmentView> {
      return api.delete<AppointmentView>(
        `/appointments/${encodeURIComponent(appointmentId)}`
      );
    },
  };
}
