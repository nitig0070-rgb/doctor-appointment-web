import { getDefaultApiClient, type WebApiClient } from "../../../lib/api/client";
import type {
  AdminDashboardChartsResponse,
  AdminPaymentsListResponse,
  AuditLogsListResponse,
  CreateDoctorByAdminInput,
  DoctorApprovalStatus,
  DoctorProfileView,
  DoctorsListResponse,
  PaymentOrderView,
  PaymentStatus,
  RefundView,
} from "../../../lib/types/api";
import { generateIdempotencyKey } from "../../../lib/validation/clinic";

export function createAdminApi(apiClient?: WebApiClient) {
  const api = apiClient ?? getDefaultApiClient();

  return {
    async getDashboardCharts(days = 14): Promise<AdminDashboardChartsResponse> {
      return api.get<AdminDashboardChartsResponse>("/admin/dashboard/charts", {
        days,
      });
    },

    async listAuditLogs(params?: {
      date?: string;
      actorId?: string;
      entityId?: string;
      limit?: number;
      cursor?: string;
    }): Promise<AuditLogsListResponse> {
      return api.get<AuditLogsListResponse>("/admin/audit-logs", {
        date: params?.date?.trim() || undefined,
        actorId: params?.actorId?.trim() || undefined,
        entityId: params?.entityId?.trim() || undefined,
        limit: params?.limit ?? 20,
        cursor: params?.cursor,
      });
    },

    async listAdminDoctors(params?: {
      status?: DoctorApprovalStatus | "";
      q?: string;
      specialty?: string;
      limit?: number;
      cursor?: string;
    }): Promise<DoctorsListResponse> {
      return api.get<DoctorsListResponse>("/admin/doctors", {
        status: params?.status || undefined,
        q: params?.q?.trim() || undefined,
        specialty: params?.specialty?.trim() || undefined,
        limit: params?.limit ?? 20,
        cursor: params?.cursor,
      });
    },

    async createDoctorByAdmin(
      input: CreateDoctorByAdminInput
    ): Promise<{ doctor: DoctorProfileView; created: boolean }> {
      return api.post<{ doctor: DoctorProfileView; created: boolean }>(
        "/admin/doctors",
        {
          name: input.name.trim(),
          email: input.email.trim(),
          specialty: input.specialty.trim(),
          qualifications: input.qualifications.trim(),
          experienceYears: Number(input.experienceYears),
          consultationFeeInr: Number(input.consultationFeeInr),
        }
      );
    },

    async updateDoctorApproval(
      doctorId: string,
      input: { approvalStatus: "APPROVED" | "SUSPENDED"; reason?: string }
    ): Promise<DoctorProfileView> {
      return api.patch<DoctorProfileView>(
        `/admin/doctors/${encodeURIComponent(doctorId)}/approval`,
        {
          approvalStatus: input.approvalStatus,
          ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        }
      );
    },

    async reconcileDoctorSync(): Promise<{
      resolved: number;
      failed: number;
      remaining: number;
    }> {
      return api.post<{ resolved: number; failed: number; remaining: number }>(
        "/admin/doctors/reconcile-sync",
        {}
      );
    },

    async listAdminPayments(params?: {
      status?: string;
      kind?: "ATTEMPT" | "REFUND" | "";
      from?: string;
      to?: string;
      limit?: number;
      cursor?: string;
    }): Promise<AdminPaymentsListResponse> {
      return api.get<AdminPaymentsListResponse>("/admin/payments", {
        status: params?.status?.trim() || undefined,
        kind: params?.kind || undefined,
        from: params?.from || undefined,
        to: params?.to || undefined,
        limit: params?.limit ?? 20,
        cursor: params?.cursor,
      });
    },

    async initiateRefund(
      appointmentId: string,
      input: { reason: string; amountPaise?: number },
      idempotencyKey = generateIdempotencyKey("admin-refund")
    ): Promise<{
      refund: RefundView;
      paymentOrder: PaymentOrderView;
      appointmentPaymentStatus: PaymentStatus;
      replayed: boolean;
    }> {
      return api.post<{
        refund: RefundView;
        paymentOrder: PaymentOrderView;
        appointmentPaymentStatus: PaymentStatus;
        replayed: boolean;
      }>(
        `/appointments/${encodeURIComponent(appointmentId)}/payments/refund`,
        {
          reason: input.reason.trim(),
          ...(typeof input.amountPaise === "number" && input.amountPaise > 0
            ? { amountPaise: Math.round(input.amountPaise) }
            : {}),
        },
        { idempotencyKey }
      );
    },

    async reconcileRefund(
      appointmentId: string,
      refundId: string
    ): Promise<{
      refund: RefundView;
      paymentOrder: PaymentOrderView;
      appointmentPaymentStatus: PaymentStatus;
    }> {
      return api.post<{
        refund: RefundView;
        paymentOrder: PaymentOrderView;
        appointmentPaymentStatus: PaymentStatus;
      }>(
        `/appointments/${encodeURIComponent(appointmentId)}/payments/refund/${encodeURIComponent(refundId)}/reconcile`,
        {}
      );
    },
  };
}
