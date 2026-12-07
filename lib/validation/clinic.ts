import { ApiClientError } from "../api/client";
import type {
  AccountRestrictionInfo,
  AllowedReportMimeType,
  AuthoritativeUserProfile,
  UserRole,
} from "../types/api";

export const CLINIC_TIMEZONE = "Asia/Kolkata";
export const MAX_REPORT_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB

const IST_OFFSET_MS = 330 * 60 * 1000;

const ALLOWED_EXTENSION_MIME_MAP: Record<string, AllowedReportMimeType> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
};

export function getClinicTodayIstDate(nowMs = Date.now()): string {
  return new Date(nowMs + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function isValidCalendarDate(dateStr: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function validateDoctorSlotInput(params: {
  date: string;
  startTime: string;
  endTime: string;
}): { ok: true } | { ok: false; message: string } {
  if (!isValidCalendarDate(params.date)) {
    return { ok: false, message: "Enter a valid calendar date (YYYY-MM-DD)." };
  }
  const timeRe = /^(\d{2}):(\d{2})$/;
  const startMatch = timeRe.exec(params.startTime.trim());
  const endMatch = timeRe.exec(params.endTime.trim());
  if (!startMatch || !endMatch) {
    return { ok: false, message: "Use 24-hour HH:MM time format." };
  }
  const startMin = Number(startMatch[1]) * 60 + Number(startMatch[2]);
  const endMin = Number(endMatch[1]) * 60 + Number(endMatch[2]);
  if (
    Number(startMatch[1]) > 23 ||
    Number(startMatch[2]) > 59 ||
    Number(endMatch[1]) > 23 ||
    Number(endMatch[2]) > 59
  ) {
    return { ok: false, message: "Invalid hour or minute value." };
  }
  if (startMin >= endMin) {
    return { ok: false, message: "Start time must be earlier than end time." };
  }
  if (startMin < 8 * 60 || endMin > 20 * 60) {
    return { ok: false, message: "Slots must fall within 08:00–20:00 Asia/Kolkata." };
  }
  const duration = endMin - startMin;
  if (duration < 15 || duration > 120 || duration % 15 !== 0) {
    return {
      ok: false,
      message: "Slot duration must be 15–120 minutes in 15-minute increments.",
    };
  }
  return { ok: true };
}

export function validateReportFile(file: {
  name: string;
  type: string;
  size: number;
}): { ok: true; contentType: AllowedReportMimeType } | { ok: false; message: string } {
  const cleanName = file.name.trim();
  const ext = cleanName.includes(".") ? cleanName.split(".").pop()?.toLowerCase() ?? "" : "";
  const expectedMime = ALLOWED_EXTENSION_MIME_MAP[ext];
  if (!expectedMime) {
    return { ok: false, message: "Only PDF, JPG, JPEG, and PNG files are allowed." };
  }
  const normalizedType = file.type.trim().toLowerCase();
  if (normalizedType && normalizedType !== expectedMime) {
    return {
      ok: false,
      message: `File extension (.${ext}) does not match file MIME type (${normalizedType}).`,
    };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, message: "Selected file is empty." };
  }
  if (file.size > MAX_REPORT_FILE_BYTES) {
    return { ok: false, message: "Report size must not exceed 5 MB." };
  }
  return { ok: true, contentType: expectedMime };
}

export function generateIdempotencyKey(prefix = "web"): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9._:-]/g, "").slice(0, 20) || "web";
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${cleanPrefix}-${globalThis.crypto.randomUUID()}`;
  }
  return `${cleanPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export function formatInrFromPaise(amountPaise: number): string {
  return `₹${(amountPaise / 100).toFixed(2)}`;
}

export function parseAccountRestriction(err: unknown): AccountRestrictionInfo | null {
  if (!(err instanceof ApiClientError) || err.status !== 403 || !err.details) {
    return null;
  }
  const reason = err.details.reason;
  const approvalStatus = err.details.approvalStatus;
  if (reason === "ACCOUNT_SUSPENDED" && approvalStatus === "SUSPENDED") {
    return {
      reason: "ACCOUNT_SUSPENDED",
      approvalStatus: "SUSPENDED",
      message: err.message || "Account is suspended.",
    };
  }
  if (reason === "DOCTOR_REJECTED" && approvalStatus === "REJECTED") {
    return {
      reason: "DOCTOR_REJECTED",
      approvalStatus: "REJECTED",
      message: err.message || "Doctor registration was rejected by Admin.",
    };
  }
  if (reason === "DOCTOR_PENDING_APPROVAL" && approvalStatus === "PENDING_APPROVAL") {
    return {
      reason: "DOCTOR_PENDING_APPROVAL",
      approvalStatus: "PENDING_APPROVAL",
      message: err.message || "Doctor account requires Admin approval.",
    };
  }
  return null;
}

export function getDefaultDashboardForRole(role: UserRole): string {
  if (role === "PATIENT") return "/patient/dashboard";
  if (role === "DOCTOR") return "/doctor/dashboard";
  return "/admin/dashboard";
}

export type RouteAccessDecision =
  | "loading"
  | "restricted"
  | "unauthenticated"
  | "forbidden"
  | "allowed";

export function evaluateRouteAccess(params: {
  status: "loading" | "authenticated" | "unauthenticated";
  profile: AuthoritativeUserProfile | null;
  accountRestriction: AccountRestrictionInfo | null;
  allowedRoles: readonly UserRole[];
}): RouteAccessDecision {
  if (params.status === "loading") {
    return "loading";
  }
  if (params.accountRestriction) {
    return "restricted";
  }
  if (params.status !== "authenticated" || !params.profile) {
    return "unauthenticated";
  }
  if (!params.allowedRoles.includes(params.profile.role)) {
    return "forbidden";
  }
  if (params.profile.approvalStatus === "SUSPENDED") {
    return "restricted";
  }
  if (
    params.profile.role === "DOCTOR" &&
    params.profile.approvalStatus !== "APPROVED"
  ) {
    return "restricted";
  }
  return "allowed";
}
