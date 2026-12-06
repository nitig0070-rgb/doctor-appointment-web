import {
  ApiClientError,
  getDefaultApiClient,
  type WebApiClient,
} from "../../../lib/api/client";
import type {
  AllowedReportMimeType,
  ReportConfirmResponse,
  ReportDownloadUrlResponse,
  ReportsListResponse,
  ReportStatus,
  ReportUploadUrlResponse,
} from "../../../lib/types/api";

export function createReportsApi(
  apiClient?: WebApiClient,
  rawFetchImpl?: typeof fetch
) {
  const api = apiClient ?? getDefaultApiClient();
  const s3Fetch =
    rawFetchImpl ??
    ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));

  return {
    async requestUploadUrl(
      appointmentId: string,
      input: {
        fileName: string;
        contentType: AllowedReportMimeType;
        sizeBytes: number;
      }
    ): Promise<ReportUploadUrlResponse> {
      return api.post<ReportUploadUrlResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/reports/upload-url`,
        input
      );
    },

    /**
     * Uploads directly to S3 pre-signed staging URL using only server requiredHeaders.
     * Never attaches API Bearer tokens or Authorization headers.
     */
    async uploadFileToPresignedS3(params: {
      uploadUrl: string;
      requiredHeaders: Record<string, string>;
      file: Blob;
    }): Promise<void> {
      const headers = new Headers();
      for (const [k, v] of Object.entries(params.requiredHeaders)) {
        if (k.toLowerCase() === "authorization") continue;
        headers.set(k, v);
      }

      const res = await s3Fetch(params.uploadUrl, {
        method: "PUT",
        headers,
        body: params.file,
      });
      if (!res.ok) {
        throw new ApiClientError({
          status: res.status,
          code: "INTERNAL_ERROR",
          message: `Direct S3 upload failed with HTTP ${res.status}`,
        });
      }
    },

    async confirmUpload(
      appointmentId: string,
      reportId: string
    ): Promise<ReportConfirmResponse> {
      return api.post<ReportConfirmResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/reports/${encodeURIComponent(reportId)}/confirm`,
        {}
      );
    },

    async listReports(
      appointmentId: string,
      params?: { status?: ReportStatus; limit?: number; cursor?: string }
    ): Promise<ReportsListResponse> {
      return api.get<ReportsListResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/reports`,
        {
          status: params?.status,
          limit: params?.limit ?? 20,
          cursor: params?.cursor,
        }
      );
    },

    async getDownloadUrl(
      appointmentId: string,
      reportId: string
    ): Promise<ReportDownloadUrlResponse> {
      return api.get<ReportDownloadUrlResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/reports/${encodeURIComponent(reportId)}/download-url`
      );
    },
  };
}
