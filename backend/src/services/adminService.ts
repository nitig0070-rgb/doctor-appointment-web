import { z } from "zod";
import { requireRole } from "../middleware/auth.js";
import type { AppointmentRepository } from "../repositories/appointmentRepository.js";
import {
  redactSensitiveAuditFields,
  type AuditRecord,
  type AuditRepository,
} from "../repositories/auditRepository.js";
import { safeTextSchema } from "../security/sanitize.js";
import {
  AppError,
  type AppointmentStatus,
  type AuthenticatedUser,
} from "../types/common.js";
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
}
