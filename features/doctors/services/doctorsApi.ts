import { getDefaultApiClient, type WebApiClient } from "../../../lib/api/client";
import type {
  DoctorAuthorizedPatientsResponse,
  DoctorProfileView,
  DoctorsListResponse,
  DoctorSlotView,
  DoctorSlotsResponse,
  UpdateDoctorProfileInput,
} from "../../../lib/types/api";

export function createDoctorsApi(apiClient?: WebApiClient) {
  const api = apiClient ?? getDefaultApiClient();

  return {
    async listApprovedDoctors(params?: {
      q?: string;
      specialty?: string;
      limit?: number;
      cursor?: string;
    }): Promise<DoctorsListResponse> {
      return api.get<DoctorsListResponse>("/doctors", {
        q: params?.q?.trim() || undefined,
        specialty: params?.specialty?.trim() || undefined,
        limit: params?.limit ?? 20,
        cursor: params?.cursor,
      });
    },

    async getDoctorSlotsForDate(
      doctorId: string,
      date: string
    ): Promise<DoctorSlotsResponse> {
      return api.get<DoctorSlotsResponse>(
        `/doctors/${encodeURIComponent(doctorId)}/slots`,
        { date }
      );
    },

    async createDoctorSlot(input: {
      doctorId?: string;
      date: string;
      startTime: string;
      endTime: string;
    }): Promise<DoctorSlotView> {
      return api.post<DoctorSlotView>("/doctor/slots", input);
    },

    async deleteDoctorSlot(
      date: string,
      startTime: string
    ): Promise<{ deleted: true; slotId: string }> {
      return api.delete<{ deleted: true; slotId: string }>(
        `/doctor/slots/${encodeURIComponent(date)}/${encodeURIComponent(startTime)}`
      );
    },

    async getDoctorProfile(): Promise<{ doctor: DoctorProfileView }> {
      return api.get<{ doctor: DoctorProfileView }>("/doctor/profile");
    },

    async updateDoctorProfile(
      input: UpdateDoctorProfileInput
    ): Promise<{ doctor: DoctorProfileView }> {
      return api.patch<{ doctor: DoctorProfileView }>("/doctor/profile", {
        name: input.name.trim(),
        specialty: input.specialty.trim(),
        qualifications: input.qualifications.trim(),
        experienceYears: Number(input.experienceYears),
        consultationFeeInr: Number(input.consultationFeeInr),
      });
    },

    async listAuthorizedPatients(params?: {
      q?: string;
      limit?: number;
      cursor?: string;
    }): Promise<DoctorAuthorizedPatientsResponse> {
      return api.get<DoctorAuthorizedPatientsResponse>("/doctor/patients", {
        q: params?.q?.trim() || undefined,
        limit: params?.limit ?? 20,
        cursor: params?.cursor,
      });
    },
  };
}
