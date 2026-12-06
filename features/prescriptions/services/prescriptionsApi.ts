import { getDefaultApiClient, type WebApiClient } from "../../../lib/api/client";
import type {
  MedicineItem,
  PrescriptionVersionView,
  PrescriptionView,
} from "../../../lib/types/api";
import { generateIdempotencyKey } from "../../../lib/validation/clinic";

export function createPrescriptionsApi(apiClient?: WebApiClient) {
  const api = apiClient ?? getDefaultApiClient();

  return {
    async listCallerPrescriptions(params?: {
      from?: string;
      to?: string;
      q?: string;
      limit?: number;
      cursor?: string;
    }): Promise<{ items: PrescriptionView[]; nextCursor?: string }> {
      return api.get<{ items: PrescriptionView[]; nextCursor?: string }>(
        "/prescriptions",
        {
          from: params?.from || undefined,
          to: params?.to || undefined,
          q: params?.q?.trim() || undefined,
          limit: params?.limit ?? 20,
          cursor: params?.cursor,
        }
      );
    },

    async listAppointmentPrescriptions(
      appointmentId: string,
      params?: { limit?: number; cursor?: string }
    ): Promise<{ items: PrescriptionView[]; nextCursor?: string }> {
      return api.get<{ items: PrescriptionView[]; nextCursor?: string }>(
        `/appointments/${encodeURIComponent(appointmentId)}/prescriptions`,
        {
          limit: params?.limit ?? 20,
          cursor: params?.cursor,
        }
      );
    },

    async listPrescriptionVersions(
      appointmentId: string,
      prescriptionId: string,
      params?: { limit?: number; cursor?: string }
    ): Promise<{ items: PrescriptionVersionView[]; nextCursor?: string }> {
      return api.get<{ items: PrescriptionVersionView[]; nextCursor?: string }>(
        `/appointments/${encodeURIComponent(appointmentId)}/prescriptions/${encodeURIComponent(prescriptionId)}/versions`,
        {
          limit: params?.limit ?? 20,
          cursor: params?.cursor,
        }
      );
    },

    async createPrescription(
      appointmentId: string,
      input: {
        medicines: MedicineItem[];
        prescribedDate?: string;
        diagnosisSummary?: string;
        clinicalNotes?: string;
        followUpDate?: string;
        referencedReportIds?: string[];
      },
      idempotencyKey = generateIdempotencyKey("rx-create")
    ): Promise<{ prescription: PrescriptionView; replayed: boolean }> {
      return api.post<{ prescription: PrescriptionView; replayed: boolean }>(
        `/appointments/${encodeURIComponent(appointmentId)}/prescriptions`,
        input,
        { idempotencyKey }
      );
    },

    async amendPrescription(
      appointmentId: string,
      prescriptionId: string,
      input: {
        expectedVersion: number;
        amendmentReason: string;
        medicines: MedicineItem[];
        prescribedDate?: string;
        diagnosisSummary?: string;
        clinicalNotes?: string;
        followUpDate?: string;
        referencedReportIds?: string[];
      },
      idempotencyKey = generateIdempotencyKey("rx-amend")
    ): Promise<{ prescription: PrescriptionView; replayed: boolean }> {
      return api.post<{ prescription: PrescriptionView; replayed: boolean }>(
        `/appointments/${encodeURIComponent(appointmentId)}/prescriptions/${encodeURIComponent(prescriptionId)}/amend`,
        input,
        { idempotencyKey }
      );
    },
  };
}
