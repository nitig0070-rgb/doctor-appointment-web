import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireRole } from "../middleware/auth.js";
import type { CognitoAuthProvider } from "../providers/cognitoAuthProvider.js";
import type { AppointmentRepository } from "../repositories/appointmentRepository.js";
import {
  redactSensitiveAuditFields,
  type AuditRecord,
  type AuditRepository,
} from "../repositories/auditRepository.js";
import type { DoctorRepository } from "../repositories/doctorRepository.js";
import type {
  AccountApprovalStatus,
  SystemConfigRecord,
  UserAccountStatus,
  UserProfileRecord,
  UserRepository,
} from "../repositories/userRepository.js";
import { safeTextSchema } from "../security/sanitize.js";
import type {
  AppointmentStatus,
  AuthenticatedUser,
  UserRole,
} from "../types/common.js";
import { AppError } from "../types/common.js";
import type { NotificationService } from "./notificationService.js";
import {
  CLINIC_TIMEZONE,
  formatUtcEpochAsIstDate,
  parseStrictCalendarDate,
  shiftIstCalendarDate,
} from "../utils/time.js";

const dashboardChartsQuerySchema = z
  .object({
    days: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(1).max(90).default(14)
    ),
  })
  .strict();

const auditLogsQuerySchema = z
  .object({
    date: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format")
      .optional(),
    actorId: safeTextSchema({ field: "actorId", min: 1, max: 128 }).optional(),
    entityId: safeTextSchema({ field: "entityId", min: 1, max: 128 }).optional(),
    limit: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(1).max(50).default(20)
    ),
    cursor: z.string().trim().min(1).max(1024).optional(),
  })
  .strict();

const listUsersQuerySchema = z
  .object({
    role: z.enum(["PATIENT", "DOCTOR", "ADMIN"]).optional(),
    approvalStatus: z
      .enum(["ACTIVE", "PENDING_APPROVAL", "APPROVED", "SUSPENDED", "REJECTED"])
      .optional(),
    q: safeTextSchema({ field: "q", min: 1, max: 80 }).optional(),
    limit: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(1).max(50).default(20)
    ),
    cursor: z.string().trim().max(128).optional(),
  })
  .strict();

const updateUserStatusSchema = z
  .object({
    approvalStatus: z.enum(["ACTIVE", "SUSPENDED"]),
    reason: safeTextSchema({ field: "reason", min: 2, max: 200 }).optional(),
  })
  .strict();

const updateUserRoleSchema = z
  .object({
    role: z.enum(["PATIENT", "DOCTOR", "ADMIN"]),
    reason: safeTextSchema({ field: "reason", min: 2, max: 200 }).optional(),
    doctorProfile: z
      .object({
        specialty: safeTextSchema({ field: "specialty", min: 2, max: 60 }),
        qualifications: safeTextSchema({ field: "qualifications", min: 2, max: 120 }),
        experienceYears: z.coerce.number().int().min(0).max(70),
        consultationFeeInr: z.coerce.number().int().min(50).max(50000),
      })
      .strict()
      .optional(),
  })
  .strict();

const updateSystemConfigSchema = z
  .object({
    clinicName: safeTextSchema({ field: "clinicName", min: 2, max: 80 }),
    patientSelfRegistrationEnabled: z.boolean(),
    doctorSelfRegistrationEnabled: z.boolean(),
    defaultConsultationFeeInr: z.coerce.number().int().min(50).max(50000),
    maxSlotDurationMinutes: z.coerce
      .number()
      .int()
      .min(15)
      .max(120)
      .refine((v) => v % 15 === 0, "maxSlotDurationMinutes must be a 15-minute increment"),
    maintenanceBanner: z.string().trim().max(240),
    expectedVersion: z.coerce.number().int().min(0).optional(),
  })
  .strict();

export interface AdminUserSummaryView {
  userId: string;
  name: string;
  email: string;
  role: UserRole;
  status: UserAccountStatus;
  emailVerified: boolean;
  approvalStatus: AccountApprovalStatus;
  doctorId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SystemConfigView {
  configId: "SYSTEM";
  clinicName: string;
  patientSelfRegistrationEnabled: boolean;
  doctorSelfRegistrationEnabled: boolean;
  defaultConsultationFeeInr: number;
  maxSlotDurationMinutes: number;
  maintenanceBanner: string;
  version: number;
  updatedAt: string;
  updatedByUserId?: string;
}

function toAdminUserSummaryView(record: UserProfileRecord): AdminUserSummaryView {
  return {
    userId: record.userId,
    name: record.name,
    email: record.email,
    role: record.role,
    status: record.status,
    emailVerified: record.emailVerified,
    approvalStatus: record.approvalStatus,
    ...(record.doctorId ? { doctorId: record.doctorId } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toSystemConfigView(record: SystemConfigRecord): SystemConfigView {
  return {
    configId: record.configId,
    clinicName: record.clinicName,
    patientSelfRegistrationEnabled: record.patientSelfRegistrationEnabled,
    doctorSelfRegistrationEnabled: record.doctorSelfRegistrationEnabled,
    defaultConsultationFeeInr: record.defaultConsultationFeeInr,
    maxSlotDurationMinutes: record.maxSlotDurationMinutes,
    maintenanceBanner: record.maintenanceBanner,
    version: record.version,
    updatedAt: record.updatedAt,
    ...(record.updatedByUserId ? { updatedByUserId: record.updatedByUserId } : {}),
  };
}

export interface DailyChartPoint {
  date: string;
  bookedCount: number;
}

export interface AdminDashboardChartsResponse {
  timezone: string;
  days: number;
  startDate: string;
  endDate: string;
  dailyCounts: DailyChartPoint[];
  upcomingDailyCounts: DailyChartPoint[];
  statusCounts: Record<AppointmentStatus, number>;
  totalBookedInRange: number;
  totalUpcomingBookedInRange: number;
  totalStatusAppointments: number;
  serverTime: string;
}

export interface SanitizedAuditLogView {
  auditId: string;
  actorId: string;
  actorRole: AuditRecord["actorRole"];
  action: string;
  entityType: string;
  entityId: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  ipAddress?: string;
  requestId: string;
  createdAt: string;
}

function toSanitizedAuditLogView(record: AuditRecord): SanitizedAuditLogView {
  const before = redactSensitiveAuditFields(record.before);
  const after = redactSensitiveAuditFields(record.after);
  return {
    auditId: record.auditId,
    actorId: record.actorId,
    actorRole: record.actorRole,
    action: record.action,
    entityType: record.entityType,
    entityId: record.entityId,
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
    ...(record.ipAddress ? { ipAddress: record.ipAddress } : {}),
    requestId: record.requestId,
    createdAt: record.createdAt,
  };
}

export class AdminService {
  constructor(
    private readonly deps: {
      appointments: AppointmentRepository;
      audit: AuditRepository;
      users?: UserRepository;
      doctors?: DoctorRepository;
      cognito?: CognitoAuthProvider;
      notificationService?: Pick<NotificationService, "revokeUserConnections">;
      nowSeconds?: () => number;
    }
  ) {}

  private nowEpoch(): number {
    return this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000);
  }

  async getDashboardCharts(
    caller: AuthenticatedUser,
    rawQuery: Record<string, string>
  ): Promise<AdminDashboardChartsResponse> {
    requireRole(caller, ["ADMIN"]);
    const query = dashboardChartsQuerySchema.parse(rawQuery);
    const nowEpoch = this.nowEpoch();
    const endDate = formatUtcEpochAsIstDate(nowEpoch);
    const startDate = shiftIstCalendarDate(endDate, -(query.days - 1));
    const upcomingEndDate = shiftIstCalendarDate(endDate, query.days);

    const counters = await this.deps.appointments.getDashboardCounters({
      startDate,
      endDate: upcomingEndDate,
    });

    const dailyCounts: DailyChartPoint[] = [];
    let totalBookedInRange = 0;
    for (let i = 0; i < query.days; i += 1) {
      const date = shiftIstCalendarDate(startDate, i);
      const bookedCount = counters.dailyByDate[date] ?? 0;
      totalBookedInRange += bookedCount;
      dailyCounts.push({ date, bookedCount });
    }

    const upcomingDailyCounts: DailyChartPoint[] = [];
    let totalUpcomingBookedInRange = 0;
    for (let i = 1; i <= query.days; i += 1) {
      const date = shiftIstCalendarDate(endDate, i);
      const bookedCount = counters.dailyByDate[date] ?? 0;
      totalUpcomingBookedInRange += bookedCount;
      upcomingDailyCounts.push({ date, bookedCount });
    }

    const totalStatusAppointments = Object.values(counters.statusCounts).reduce(
      (sum, n) => sum + n,
      0
    );

    return {
      timezone: CLINIC_TIMEZONE,
      days: query.days,
      startDate,
      endDate,
      dailyCounts,
      upcomingDailyCounts,
      statusCounts: counters.statusCounts,
      totalBookedInRange,
      totalUpcomingBookedInRange,
      totalStatusAppointments,
      serverTime: new Date(nowEpoch * 1000).toISOString(),
    };
  }

  async listAuditLogs(
    caller: AuthenticatedUser,
    rawQuery: Record<string, string>
  ): Promise<{
    items: SanitizedAuditLogView[];
    nextCursor?: string;
    hasMore: boolean;
  }> {
    requireRole(caller, ["ADMIN"]);
    const query = auditLogsQuerySchema.parse(rawQuery);
    if (query.date) {
      parseStrictCalendarDate(query.date);
    }
    if (query.actorId && query.entityId) {
      throw new AppError(
        400,
        "BAD_REQUEST",
        "Specify at most one of 'actorId' or 'entityId'"
      );
    }
    if (query.date && (query.actorId || query.entityId)) {
      throw new AppError(
        400,
        "BAD_REQUEST",
        "'date' filter cannot be combined with 'actorId' or 'entityId'"
      );
    }

    const effectiveDate =
      query.date ??
      (!query.actorId && !query.entityId
        ? new Date(this.nowEpoch() * 1000).toISOString().slice(0, 10)
        : undefined);

    const result = await this.deps.audit.queryLogs({
      date: effectiveDate,
      actorId: query.actorId,
      entityId: query.entityId,
      limit: query.limit,
      cursor: query.cursor,
    });

    return {
      items: result.items.map(toSanitizedAuditLogView),
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      hasMore: Boolean(result.nextCursor),
    };
  }

  private requireUserDeps(): UserRepository {
    if (!this.deps.users) {
      throw new AppError(500, "INTERNAL_ERROR", "User repository is not configured");
    }
    return this.deps.users;
  }

  async listUsers(
    caller: AuthenticatedUser,
    rawQuery: Record<string, string>
  ): Promise<{
    items: AdminUserSummaryView[];
    nextCursor?: string;
    hasMore: boolean;
  }> {
    requireRole(caller, ["ADMIN"]);
    const usersRepo = this.requireUserDeps();
    const query = listUsersQuerySchema.parse(rawQuery);
    const rolesToQuery: UserRole[] = query.role
      ? [query.role]
      : ["PATIENT", "DOCTOR", "ADMIN"];

    const collected: UserProfileRecord[] = [];
    for (const role of rolesToQuery) {
      let roleCursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const res = await usersRepo.listUsersByRole({
          role,
          approvalStatus: query.approvalStatus,
          limit: 50,
          cursor: roleCursor,
        });
        collected.push(...res.items);
        if (!res.nextCursor) break;
        roleCursor = res.nextCursor;
      }
    }

    let filtered = collected;
    if (query.q) {
      const needle = query.q.trim().toLowerCase();
      filtered = filtered.filter(
        (u) =>
          u.name.toLowerCase().includes(needle) ||
          u.email.toLowerCase().includes(needle) ||
          u.userId.toLowerCase().includes(needle) ||
          (u.doctorId?.toLowerCase().includes(needle) ?? false)
      );
    }

    filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const offset = query.cursor && /^\d+$/.test(query.cursor) ? Number(query.cursor) : 0;
    const safeOffset = Math.max(0, Math.min(offset, filtered.length));
    const pageItems = filtered.slice(safeOffset, safeOffset + query.limit);
    const nextOffset = safeOffset + pageItems.length;
    const hasMore = nextOffset < filtered.length;

    return {
      items: pageItems.map(toAdminUserSummaryView),
      ...(hasMore ? { nextCursor: String(nextOffset) } : {}),
      hasMore,
    };
  }

  async updateUserStatus(
    caller: AuthenticatedUser,
    targetUserId: string,
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<AdminUserSummaryView> {
    requireRole(caller, ["ADMIN"]);
    const usersRepo = this.requireUserDeps();
    const input = updateUserStatusSchema.parse(rawBody);
    const nowEpoch = this.nowEpoch();
    const nowIso = new Date(nowEpoch * 1000).toISOString();

    if (targetUserId === caller.userId && input.approvalStatus === "SUSPENDED") {
      throw new AppError(409, "CONFLICT", "Administrators cannot suspend their own account");
    }

    const existing = await usersRepo.getByUserId(targetUserId);
    if (!existing) {
      throw new AppError(404, "NOT_FOUND", "User account not found");
    }

    if (existing.role === "DOCTOR") {
      if (input.approvalStatus === "ACTIVE") {
        throw new AppError(
          400,
          "BAD_REQUEST",
          "Use the doctor approval workflow to approve or reactivate doctor accounts"
        );
      }
      if (!this.deps.doctors || !this.deps.cognito) {
        throw new AppError(500, "INTERNAL_ERROR", "Doctor/Cognito dependencies are not configured");
      }
      const doc = await this.deps.doctors.getDoctorByUserId(existing.userId);
      if (doc && doc.approvalStatus !== "SUSPENDED") {
        await this.deps.doctors.updateApprovalTransaction({
          doctorId: doc.doctorId,
          userId: existing.userId,
          approvalStatus: "SUSPENDED",
          expectedVersion: doc.version,
          nowIso,
        });
        try {
          await this.deps.cognito.removeUserFromGroup({
            username: existing.email,
            group: "DOCTOR",
          });
        } catch {
          // Best-effort Cognito group cleanup; DynamoDB immediately blocks access
        }
      } else {
        await usersRepo.updateUserApprovalStatus({
          userId: existing.userId,
          approvalStatus: "SUSPENDED",
          nowIso,
        });
      }
    } else {
      await usersRepo.updateUserApprovalStatus({
        userId: existing.userId,
        approvalStatus: input.approvalStatus,
        nowIso,
      });
    }

    let cognitoSignOutPending = false;
    if (input.approvalStatus === "SUSPENDED") {
      if (this.deps.cognito?.globalSignOut) {
        try {
          await this.deps.cognito.globalSignOut({ username: existing.email });
        } catch {
          cognitoSignOutPending = true;
        }
      }
      if (this.deps.notificationService) {
        try {
          await this.deps.notificationService.revokeUserConnections(existing.userId);
        } catch {
          // Best-effort WS teardown
        }
      }
    }

    await this.deps.audit.record({
      actorId: caller.userId,
      actorRole: caller.role,
      action: "USER_STATUS_UPDATED",
      entityType: "USER",
      entityId: existing.userId,
      before: {
        role: existing.role,
        approvalStatus: existing.approvalStatus,
      },
      after: {
        role: existing.role,
        approvalStatus: input.approvalStatus,
        ...(input.approvalStatus === "SUSPENDED" ? { cognitoSignOutPending } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
      },
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      now: new Date(nowEpoch * 1000),
    });

    const refreshed = await usersRepo.getByUserId(existing.userId);
    return toAdminUserSummaryView(refreshed!);
  }

  async updateUserRole(
    caller: AuthenticatedUser,
    targetUserId: string,
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<AdminUserSummaryView> {
    requireRole(caller, ["ADMIN"]);
    const usersRepo = this.requireUserDeps();
    if (!this.deps.doctors || !this.deps.cognito) {
      throw new AppError(500, "INTERNAL_ERROR", "Doctor/Cognito dependencies are not configured");
    }

    const input = updateUserRoleSchema.parse(rawBody);
    const nowEpoch = this.nowEpoch();
    const nowIso = new Date(nowEpoch * 1000).toISOString();

    if (targetUserId === caller.userId && input.role !== "ADMIN") {
      throw new AppError(409, "CONFLICT", "Administrators cannot remove their own ADMIN role");
    }

    const existing = await usersRepo.getByUserId(targetUserId);
    if (!existing) {
      throw new AppError(404, "NOT_FOUND", "User account not found");
    }
    if (existing.status !== "CONFIRMED" || !existing.emailVerified) {
      throw new AppError(
        409,
        "CONFLICT",
        "User email must be verified before assigning or modifying roles"
      );
    }

    if (existing.role === input.role) {
      return toAdminUserSummaryView(existing);
    }

    const existingDoc = await this.deps.doctors.getDoctorByUserId(existing.userId);
    if (input.role === "DOCTOR" && !existingDoc && !input.doctorProfile) {
      throw new AppError(
        400,
        "BAD_REQUEST",
        "doctorProfile details (specialty, qualifications, experienceYears, consultationFeeInr) are required when promoting a user to DOCTOR"
      );
    }

    // Reconcile Cognito group membership first
    try {
      await this.deps.cognito.removeUserFromGroup({
        username: existing.email,
        group: existing.role,
      });
    } catch {
      // Safe no-op if legacy user lacked explicit source group membership
    }

    await this.deps.cognito.addUserToGroup({
      username: existing.email,
      group: input.role,
    });

    // If demoting an active doctor profile, mark their doctor directory record suspended
    if (existing.role === "DOCTOR" && existingDoc && existingDoc.approvalStatus !== "SUSPENDED") {
      await this.deps.doctors.updateApprovalTransaction({
        doctorId: existingDoc.doctorId,
        userId: existing.userId,
        approvalStatus: "SUSPENDED",
        expectedVersion: existingDoc.version,
        nowIso,
      });
    }

    if (input.role === "DOCTOR") {
      if (existingDoc) {
        if (existingDoc.approvalStatus !== "APPROVED") {
          await this.deps.doctors.updateApprovalTransaction({
            doctorId: existingDoc.doctorId,
            userId: existing.userId,
            approvalStatus: "APPROVED",
            expectedVersion: existingDoc.version,
            nowIso,
          });
        }
        await usersRepo.updateUserRoleAndStatus({
          userId: existing.userId,
          role: "DOCTOR",
          name: existing.name,
          approvalStatus: "APPROVED",
          doctorId: existingDoc.doctorId,
          nowIso,
        });
      } else {
        const doctorId = `doc-${randomUUID()}`;
        await this.deps.doctors.promoteExistingUserToDoctorTransaction({
          userId: existing.userId,
          doctorId,
          name: existing.name,
          email: existing.email,
          specialty: input.doctorProfile!.specialty,
          qualifications: input.doctorProfile!.qualifications,
          experienceYears: input.doctorProfile!.experienceYears,
          consultationFeeInr: input.doctorProfile!.consultationFeeInr,
          nowIso,
        });
      }
    } else {
      await usersRepo.updateUserRoleAndStatus({
        userId: existing.userId,
        role: input.role,
        name: existing.name,
        approvalStatus: "ACTIVE",
        clearDoctorId: Boolean(existing.doctorId),
        nowIso,
      });
    }

    const updated = (await usersRepo.getByUserId(existing.userId))!;

    let cognitoSignOutPending = false;
    if (this.deps.cognito.globalSignOut) {
      try {
        await this.deps.cognito.globalSignOut({ username: existing.email });
      } catch {
        cognitoSignOutPending = true;
      }
    }
    if (this.deps.notificationService) {
      try {
        await this.deps.notificationService.revokeUserConnections(existing.userId);
      } catch {
        // Best-effort WS teardown
      }
    }

    await this.deps.audit.record({
      actorId: caller.userId,
      actorRole: caller.role,
      action: "USER_ROLE_UPDATED",
      entityType: "USER",
      entityId: existing.userId,
      before: {
        role: existing.role,
        approvalStatus: existing.approvalStatus,
        ...(existing.doctorId ? { doctorId: existing.doctorId } : {}),
      },
      after: {
        role: updated.role,
        approvalStatus: updated.approvalStatus,
        cognitoSignOutPending,
        ...(updated.doctorId ? { doctorId: updated.doctorId } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
      },
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      now: new Date(nowEpoch * 1000),
    });

    return toAdminUserSummaryView(updated);
  }

  async getSystemConfig(caller: AuthenticatedUser): Promise<SystemConfigView> {
    requireRole(caller, ["ADMIN"]);
    const usersRepo = this.requireUserDeps();
    const record = await usersRepo.getSystemConfig();
    return toSystemConfigView(record);
  }

  async updateSystemConfig(
    caller: AuthenticatedUser,
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<SystemConfigView> {
    requireRole(caller, ["ADMIN"]);
    const usersRepo = this.requireUserDeps();
    const input = updateSystemConfigSchema.parse(rawBody);
    const nowEpoch = this.nowEpoch();
    const nowIso = new Date(nowEpoch * 1000).toISOString();

    const before = await usersRepo.getSystemConfig();
    const updated = await usersRepo.upsertSystemConfig({
      clinicName: input.clinicName,
      patientSelfRegistrationEnabled: input.patientSelfRegistrationEnabled,
      doctorSelfRegistrationEnabled: input.doctorSelfRegistrationEnabled,
      defaultConsultationFeeInr: input.defaultConsultationFeeInr,
      maxSlotDurationMinutes: input.maxSlotDurationMinutes,
      maintenanceBanner: input.maintenanceBanner,
      expectedVersion: input.expectedVersion,
      updatedByUserId: caller.userId,
      nowIso,
    });

    await this.deps.audit.record({
      actorId: caller.userId,
      actorRole: caller.role,
      action: "SYSTEM_CONFIG_UPDATED",
      entityType: "SYSTEM",
      entityId: "SYSTEM_CONFIG",
      before: {
        clinicName: before.clinicName,
        patientSelfRegistrationEnabled: before.patientSelfRegistrationEnabled,
        doctorSelfRegistrationEnabled: before.doctorSelfRegistrationEnabled,
        defaultConsultationFeeInr: before.defaultConsultationFeeInr,
        maxSlotDurationMinutes: before.maxSlotDurationMinutes,
        version: before.version,
      },
      after: {
        clinicName: updated.clinicName,
        patientSelfRegistrationEnabled: updated.patientSelfRegistrationEnabled,
        doctorSelfRegistrationEnabled: updated.doctorSelfRegistrationEnabled,
        defaultConsultationFeeInr: updated.defaultConsultationFeeInr,
        maxSlotDurationMinutes: updated.maxSlotDurationMinutes,
        version: updated.version,
      },
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      now: new Date(nowEpoch * 1000),
    });

    return toSystemConfigView(updated);
  }
}
