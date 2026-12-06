import { z } from "zod";
import { requireRole } from "../middleware/auth.js";
import type { RateLimiter } from "../middleware/rateLimit.js";
import type { AppointmentRecord, AppointmentRepository } from "../repositories/appointmentRepository.js";
import type { AuditRepository } from "../repositories/auditRepository.js";
import type { DoctorRepository } from "../repositories/doctorRepository.js";
import type { IdempotencyService } from "../repositories/idempotencyRepository.js";
import type { NotificationOutboxEventInput } from "../repositories/notificationRepository.js";
import {
  canonicalPrescriptionId,
  type MedicineItem,
  type PrescriptionHeadRecord,
  type PrescriptionRepository,
  type PrescriptionStatus,
  type PrescriptionVersionRecord,
} from "../repositories/prescriptionRepository.js";
import type { ReportRepository } from "../repositories/reportRepository.js";
import { safeTextSchema } from "../security/sanitize.js";
import type { DoctorService } from "../services/doctorService.js";
import { AppError, type AuthenticatedUser } from "../types/common.js";
import { formatUtcEpochAsIstDate, parseStrictCalendarDate } from "../utils/time.js";

const medicineSchema = z
  .object({
    name: safeTextSchema({ field: "medicine.name", min: 2, max: 100 }),
    dosage: safeTextSchema({ field: "medicine.dosage", min: 1, max: 60 }),
    frequency: safeTextSchema({ field: "medicine.frequency", min: 2, max: 60 }),
    duration: safeTextSchema({ field: "medicine.duration", min: 2, max: 40 }),
    instructions: safeTextSchema({
      field: "medicine.instructions",
      min: 1,
      max: 200,
    }).optional(),
  })
  .strict();

export const createPrescriptionSchema = z
  .object({
    medicines: z.array(medicineSchema).min(1).max(20),
    prescribedDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    diagnosisSummary: safeTextSchema({
      field: "diagnosisSummary",
      min: 2,
      max: 200,
    }).optional(),
    clinicalNotes: safeTextSchema({
      field: "clinicalNotes",
      min: 2,
      max: 500,
    }).optional(),
    followUpDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    referencedReportIds: z
      .array(safeTextSchema({ field: "referencedReportId", min: 4, max: 64 }))
      .max(10)
      .optional(),
  })
  .strict();

export const amendPrescriptionSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    amendmentReason: safeTextSchema({ field: "amendmentReason", min: 3, max: 200 }),
    medicines: z.array(medicineSchema).min(1).max(20),
    prescribedDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    diagnosisSummary: safeTextSchema({
      field: "diagnosisSummary",
      min: 2,
      max: 200,
    }).optional(),
    clinicalNotes: safeTextSchema({
      field: "clinicalNotes",
      min: 2,
      max: 500,
    }).optional(),
    followUpDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    referencedReportIds: z
      .array(safeTextSchema({ field: "referencedReportId", min: 4, max: 64 }))
      .max(10)
      .optional(),
  })
  .strict();

const listByApptQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(20),
    cursor: z.string().trim().max(1024).optional(),
  })
  .strict();

const listGlobalQuerySchema = z
  .object({
    from: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    q: safeTextSchema({ field: "q", min: 1, max: 80 }).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    cursor: z.string().trim().max(1024).optional(),
  })
  .strict();

export interface PrescriptionView {
  prescriptionId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  currentVersion: number;
  status: PrescriptionStatus;
  prescribedDate: string;
  medicines: MedicineItem[];
  diagnosisSummary?: string;
  clinicalNotes?: string;
  followUpDate?: string;
  referencedReportIds?: string[];
  createdByDoctorId: string;
  lastAmendedByDoctorId?: string;
  amendmentReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PrescriptionVersionView {
  version: number;
  prescriptionId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  prescribedDate: string;
  medicines: MedicineItem[];
  diagnosisSummary?: string;
  clinicalNotes?: string;
  followUpDate?: string;
  referencedReportIds?: string[];
  authorDoctorId: string;
  amendmentReason?: string;
  createdAt: string;
}

export interface AdminPrescriptionMetadataView {
  prescriptionId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  currentVersion: number;
  status: PrescriptionStatus;
  prescribedDate: string;
  medicineCount: number;
  createdByDoctorId: string;
  lastAmendedByDoctorId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AdminPrescriptionVersionMetadataView {
  version: number;
  prescriptionId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  prescribedDate: string;
  medicineCount: number;
  createdByDoctorId: string;
  createdAt: string;
}

export type PrescriptionChangedEvent = {
  action: "PRESCRIPTION_CREATED" | "PRESCRIPTION_AMENDED";
  appointmentId: string;
  prescriptionId: string;
  patientId: string;
  doctorId: string;
  version: number;
};

function toClinicalView(record: PrescriptionHeadRecord): PrescriptionView {
  return {
    prescriptionId: record.prescriptionId,
    appointmentId: record.appointmentId,
    patientId: record.patientId,
    doctorId: record.doctorId,
    currentVersion: record.currentVersion,
    status: record.status,
    prescribedDate: record.prescribedDate,
    medicines: record.medicines,
    ...(record.diagnosisSummary ? { diagnosisSummary: record.diagnosisSummary } : {}),
    ...(record.clinicalNotes ? { clinicalNotes: record.clinicalNotes } : {}),
    ...(record.followUpDate ? { followUpDate: record.followUpDate } : {}),
    ...(record.referencedReportIds?.length
      ? { referencedReportIds: record.referencedReportIds }
      : {}),
    createdByDoctorId: record.createdByDoctorId,
    ...(record.lastAmendedByDoctorId
      ? { lastAmendedByDoctorId: record.lastAmendedByDoctorId }
      : {}),
    ...(record.amendmentReason ? { amendmentReason: record.amendmentReason } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toAdminMetadataView(
  record: PrescriptionHeadRecord
): AdminPrescriptionMetadataView {
  return {
    prescriptionId: record.prescriptionId,
    appointmentId: record.appointmentId,
    patientId: record.patientId,
    doctorId: record.doctorId,
    currentVersion: record.currentVersion,
    status: record.status,
    prescribedDate: record.prescribedDate,
    medicineCount: record.medicines.length,
    createdByDoctorId: record.createdByDoctorId,
    ...(record.lastAmendedByDoctorId
      ? { lastAmendedByDoctorId: record.lastAmendedByDoctorId }
      : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toClinicalVersionView(
  record: PrescriptionVersionRecord
): PrescriptionVersionView {
  return {
    version: record.version,
    prescriptionId: record.prescriptionId,
    appointmentId: record.appointmentId,
    patientId: record.patientId,
    doctorId: record.doctorId,
    prescribedDate: record.prescribedDate,
    medicines: record.medicines,
    ...(record.diagnosisSummary ? { diagnosisSummary: record.diagnosisSummary } : {}),
    ...(record.clinicalNotes ? { clinicalNotes: record.clinicalNotes } : {}),
    ...(record.followUpDate ? { followUpDate: record.followUpDate } : {}),
    ...(record.referencedReportIds?.length
      ? { referencedReportIds: record.referencedReportIds }
      : {}),
    authorDoctorId: record.authorDoctorId,
    ...(record.amendmentReason ? { amendmentReason: record.amendmentReason } : {}),
    createdAt: record.createdAt,
  };
}

function toAdminVersionMetadataView(
  record: PrescriptionVersionRecord
): AdminPrescriptionVersionMetadataView {
  return {
    version: record.version,
    prescriptionId: record.prescriptionId,
    appointmentId: record.appointmentId,
    patientId: record.patientId,
    doctorId: record.doctorId,
    prescribedDate: record.prescribedDate,
    medicineCount: record.medicines.length,
    createdByDoctorId: record.authorDoctorId,
    createdAt: record.createdAt,
  };
}

export class PrescriptionService {
  private readonly nowSeconds: () => number;

  constructor(
    private readonly deps: {
      prescriptions: PrescriptionRepository;
      appointments: AppointmentRepository;
      doctors: DoctorRepository;
      doctorService: DoctorService;
      reports: ReportRepository;
      audits: AuditRepository;
      idempotency: IdempotencyService;
      rateLimiter?: RateLimiter;
      nowSeconds?: () => number;
      onPrescriptionChanged?: (event: PrescriptionChangedEvent) => Promise<void>;
      onNotificationOutboxCreated?: (outboxId: string) => Promise<void>;
    }
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  private async emitOutboxSafely(outboxId: string): Promise<void> {
    if (!this.deps.onNotificationOutboxCreated) return;
    try {
      await this.deps.onNotificationOutboxCreated(outboxId);
    } catch {
      // Outbox event is durably persisted; recovery worker handles retry
    }
  }

  private nowIso(epochSeconds: number): string {
    return new Date(epochSeconds * 1000).toISOString();
  }

  private resolveAndValidateDates(params: {
    appointmentDate: string;
    prescribedDate?: string;
    followUpDate?: string;
    nowEpoch: number;
  }): { prescribedDate: string; followUpDate?: string } {
    const currentIstDate = formatUtcEpochAsIstDate(params.nowEpoch);
    const prescribedDate = params.prescribedDate ?? currentIstDate;
    parseStrictCalendarDate(prescribedDate);

    if (prescribedDate < params.appointmentDate) {
      throw new AppError(
        400,
        "BAD_REQUEST",
        "prescribedDate cannot be earlier than the appointment date"
      );
    }
    if (prescribedDate > currentIstDate) {
      throw new AppError(
        400,
        "BAD_REQUEST",
        "prescribedDate cannot be in the future"
      );
    }

    if (params.followUpDate) {
      parseStrictCalendarDate(params.followUpDate);
      if (params.followUpDate < prescribedDate) {
        throw new AppError(
          400,
          "BAD_REQUEST",
          "followUpDate cannot be earlier than prescribedDate"
        );
      }
    }

    return {
      prescribedDate,
      ...(params.followUpDate ? { followUpDate: params.followUpDate } : {}),
    };
  }

  private async validateReferencedReports(
    appointmentId: string,
    rawIds?: string[]
  ): Promise<string[] | undefined> {
    if (!rawIds?.length) {
      return undefined;
    }
    const deduped = [...new Set(rawIds)];
    for (const reportId of deduped) {
      const report = await this.deps.reports.getById(appointmentId, reportId);
      if (!report) {
        throw new AppError(
          400,
          "BAD_REQUEST",
          `Referenced medical report '${reportId}' does not belong to this appointment`
        );
      }
      if (report.status !== "CONFIRMED") {
        throw new AppError(
          409,
          "CONFLICT",
          `Referenced medical report '${reportId}' is not in CONFIRMED state`
        );
      }
    }
    return deduped;
  }

  private async mapTransactionFailure(params: {
    err: unknown;
    mode: "CREATE" | "AMEND";
    appointmentId: string;
    doctorId: string;
  }): Promise<never> {
    if (params.err instanceof AppError && params.err.code === "CONFLICT") {
      const reasons = params.err.details?.cancellationReasons;
      if (Array.isArray(reasons)) {
        if (reasons[1] === "ConditionalCheckFailed") {
          throw new AppError(
            403,
            "FORBIDDEN",
            "Doctor account is not approved for clinical operations"
          );
        }
        if (reasons[0] === "ConditionalCheckFailed") {
          const latestAppt = await this.deps.appointments.getById(params.appointmentId);
          if (latestAppt && latestAppt.doctorId !== params.doctorId) {
            throw new AppError(
              403,
              "FORBIDDEN",
              "Only the assigned approved doctor can issue or amend prescriptions"
            );
          }
          throw new AppError(
            409,
            "CONFLICT",
            "Prescriptions can only be created or amended for CONFIRMED appointments"
          );
        }
        if (reasons[2] === "ConditionalCheckFailed" || reasons[3] === "ConditionalCheckFailed") {
          throw new AppError(
            409,
            "CONFLICT",
            params.mode === "CREATE"
              ? "Prescription already exists for this appointment"
              : "Prescription was modified concurrently; retry with the latest version"
          );
        }
      }
    }
    throw params.err;
  }

  private async requireAppointmentForRead(
    caller: AuthenticatedUser,
    appointmentId: string
  ): Promise<AppointmentRecord> {
    const appointment = await this.deps.appointments.getById(appointmentId);
    if (!appointment) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }

    if (caller.role === "ADMIN") {
      return appointment;
    }

    if (caller.role === "PATIENT") {
      if (appointment.patientId !== caller.userId) {
        throw new AppError(
          403,
          "FORBIDDEN",
          "Cannot access prescriptions for another patient"
        );
      }
      return appointment;
    }

    if (caller.role === "DOCTOR") {
      const doctor = await this.deps.doctorService.requireApprovedDoctor(caller);
      if (appointment.doctorId !== doctor.doctorId) {
        throw new AppError(
          403,
          "FORBIDDEN",
          "Cannot access prescriptions for another doctor's appointment"
        );
      }
      return appointment;
    }

    throw new AppError(403, "FORBIDDEN", "Access denied");
  }

  async createPrescription(
    caller: AuthenticatedUser,
    appointmentId: string,
    rawBody: unknown,
    meta: { idempotencyKey?: string; ipAddress: string; requestId: string }
  ): Promise<{ prescription: PrescriptionView; replayed: boolean }> {
    const doctor = await this.deps.doctorService.requireApprovedDoctor(caller);
    const input = createPrescriptionSchema.parse(rawBody);
    const nowEpoch = this.nowSeconds();

    if (this.deps.rateLimiter) {
      await this.deps.rateLimiter.enforce({
        policy: { scope: "prescription_write", maxRequests: 30, windowSeconds: 60 },
        identifier: doctor.doctorId,
        nowSeconds: nowEpoch,
      });
    }

    const outcome = await this.deps.idempotency.execute<PrescriptionView>({
      userId: caller.userId,
      operationId: meta.idempotencyKey,
      method: "POST",
      path: `/appointments/${appointmentId}/prescriptions`,
      body: input,
      statusCode: 201,
      run: async () => {
        const appointment = await this.deps.appointments.getById(appointmentId);
        if (!appointment) {
          throw new AppError(404, "NOT_FOUND", "Appointment not found");
        }
        if (appointment.doctorId !== doctor.doctorId) {
          throw new AppError(
            403,
            "FORBIDDEN",
            "Only the assigned approved doctor can issue a prescription for this appointment"
          );
        }
        if (appointment.status !== "CONFIRMED") {
          throw new AppError(
            409,
            "CONFLICT",
            `Cannot create prescription when appointment is ${appointment.status}`
          );
        }

        const dates = this.resolveAndValidateDates({
          appointmentDate: appointment.date,
          prescribedDate: input.prescribedDate,
          followUpDate: input.followUpDate,
          nowEpoch,
        });

        const referencedReportIds = await this.validateReferencedReports(
          appointmentId,
          input.referencedReportIds
        );

        const prescriptionId = canonicalPrescriptionId(appointmentId);
        const nowIso = this.nowIso(nowEpoch);
        const outboxEvent: NotificationOutboxEventInput = {
          outboxId: `obx_rx_${prescriptionId}_v1`,
          eventType: "PRESCRIPTION_CREATED",
          sourceEventKey: `PRESCRIPTION_CREATED:${prescriptionId}:v1`,
          appointmentId,
          patientId: appointment.patientId,
          doctorId: doctor.doctorId,
          doctorUserId: caller.userId,
          prescriptionId,
          prescriptionVersion: 1,
          occurredAt: nowIso,
          nowEpoch,
        };

        try {
          const created = await this.deps.prescriptions.createWithTransaction({
            appointmentId,
            patientId: appointment.patientId,
            doctorId: doctor.doctorId,
            userId: caller.userId,
            prescriptionId,
            prescribedDate: dates.prescribedDate,
            medicines: input.medicines,
            ...(input.diagnosisSummary
              ? { diagnosisSummary: input.diagnosisSummary }
              : {}),
            ...(input.clinicalNotes ? { clinicalNotes: input.clinicalNotes } : {}),
            ...(dates.followUpDate ? { followUpDate: dates.followUpDate } : {}),
            ...(referencedReportIds ? { referencedReportIds } : {}),
            nowIso,
            auditContext: {
              ipAddress: meta.ipAddress,
              requestId: meta.requestId,
            },
            outboxEvent,
          });

          if (this.deps.onPrescriptionChanged) {
            await this.deps.onPrescriptionChanged({
              action: "PRESCRIPTION_CREATED",
              appointmentId,
              prescriptionId: created.prescriptionId,
              patientId: created.patientId,
              doctorId: created.doctorId,
              version: 1,
            });
          }
          await this.emitOutboxSafely(outboxEvent.outboxId);

          return toClinicalView(created);
        } catch (err) {
          return this.mapTransactionFailure({
            err,
            mode: "CREATE",
            appointmentId,
            doctorId: doctor.doctorId,
          });
        }
      },
    });

    return { prescription: outcome.result, replayed: outcome.replayed };
  }

  async amendPrescription(
    caller: AuthenticatedUser,
    appointmentId: string,
    prescriptionId: string,
    rawBody: unknown,
    meta: { idempotencyKey?: string; ipAddress: string; requestId: string }
  ): Promise<{ prescription: PrescriptionView; replayed: boolean }> {
    const doctor = await this.deps.doctorService.requireApprovedDoctor(caller);
    const input = amendPrescriptionSchema.parse(rawBody);
    const nowEpoch = this.nowSeconds();

    if (this.deps.rateLimiter) {
      await this.deps.rateLimiter.enforce({
        policy: { scope: "prescription_write", maxRequests: 30, windowSeconds: 60 },
        identifier: doctor.doctorId,
        nowSeconds: nowEpoch,
      });
    }

    const outcome = await this.deps.idempotency.execute<PrescriptionView>({
      userId: caller.userId,
      operationId: meta.idempotencyKey,
      method: "POST",
      path: `/appointments/${appointmentId}/prescriptions/${prescriptionId}/amend`,
      body: input,
      statusCode: 200,
      run: async () => {
        const [appointment, existing] = await Promise.all([
          this.deps.appointments.getById(appointmentId),
          this.deps.prescriptions.getById(appointmentId, prescriptionId),
        ]);

        if (!appointment) {
          throw new AppError(404, "NOT_FOUND", "Appointment not found");
        }
        if (appointment.doctorId !== doctor.doctorId) {
          throw new AppError(
            403,
            "FORBIDDEN",
            "Only the assigned approved doctor can amend prescriptions for this appointment"
          );
        }
        if (appointment.status !== "CONFIRMED") {
          throw new AppError(
            409,
            "CONFLICT",
            `Cannot amend prescription when appointment is ${appointment.status}`
          );
        }
        if (!existing) {
          throw new AppError(404, "NOT_FOUND", "Prescription not found");
        }
        if (existing.currentVersion !== input.expectedVersion) {
          throw new AppError(
            409,
            "CONFLICT",
            "Prescription version mismatch; reload the latest prescription before amending"
          );
        }

        const dates = this.resolveAndValidateDates({
          appointmentDate: appointment.date,
          prescribedDate: input.prescribedDate ?? existing.prescribedDate,
          followUpDate: input.followUpDate,
          nowEpoch,
        });

        const referencedReportIds = await this.validateReferencedReports(
          appointmentId,
          input.referencedReportIds
        );

        const nowIso = this.nowIso(nowEpoch);
        const nextVersion = input.expectedVersion + 1;
        const outboxEvent: NotificationOutboxEventInput = {
          outboxId: `obx_rx_${prescriptionId}_v${nextVersion}`,
          eventType: "PRESCRIPTION_AMENDED",
          sourceEventKey: `PRESCRIPTION_AMENDED:${prescriptionId}:v${nextVersion}`,
          appointmentId,
          patientId: appointment.patientId,
          doctorId: doctor.doctorId,
          doctorUserId: caller.userId,
          prescriptionId,
          prescriptionVersion: nextVersion,
          occurredAt: nowIso,
          nowEpoch,
        };

        try {
          const amended = await this.deps.prescriptions.amendWithTransaction({
            appointmentId,
            patientId: appointment.patientId,
            doctorId: doctor.doctorId,
            userId: caller.userId,
            prescriptionId,
            expectedVersion: input.expectedVersion,
            amendmentReason: input.amendmentReason,
            prescribedDate: dates.prescribedDate,
            medicines: input.medicines,
            ...(input.diagnosisSummary
              ? { diagnosisSummary: input.diagnosisSummary }
              : {}),
            ...(input.clinicalNotes ? { clinicalNotes: input.clinicalNotes } : {}),
            ...(dates.followUpDate ? { followUpDate: dates.followUpDate } : {}),
            ...(referencedReportIds ? { referencedReportIds } : {}),
            nowIso,
            auditContext: {
              ipAddress: meta.ipAddress,
              requestId: meta.requestId,
            },
            outboxEvent,
          });

          if (this.deps.onPrescriptionChanged) {
            await this.deps.onPrescriptionChanged({
              action: "PRESCRIPTION_AMENDED",
              appointmentId,
              prescriptionId: amended.prescriptionId,
              patientId: amended.patientId,
              doctorId: amended.doctorId,
              version: amended.currentVersion,
            });
          }
          await this.emitOutboxSafely(outboxEvent.outboxId);

          return toClinicalView(amended);
        } catch (err) {
          return this.mapTransactionFailure({
            err,
            mode: "AMEND",
            appointmentId,
            doctorId: doctor.doctorId,
          });
        }
      },
    });

    return { prescription: outcome.result, replayed: outcome.replayed };
  }

  async listAppointmentPrescriptions(
    caller: AuthenticatedUser,
    appointmentId: string,
    rawQuery: Record<string, string>
  ): Promise<{
    items: PrescriptionView[] | AdminPrescriptionMetadataView[];
    nextCursor?: string;
  }> {
    await this.requireAppointmentForRead(caller, appointmentId);
    const query = listByApptQuerySchema.parse(rawQuery);
    const res = await this.deps.prescriptions.listByAppointment({
      appointmentId,
      limit: query.limit,
      cursor: query.cursor,
    });

    const items =
      caller.role === "ADMIN"
        ? res.items.map(toAdminMetadataView)
        : res.items.map(toClinicalView);

    return {
      items,
      ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
    };
  }

  async getPrescriptionById(
    caller: AuthenticatedUser,
    appointmentId: string,
    prescriptionId: string
  ): Promise<PrescriptionView | AdminPrescriptionMetadataView> {
    await this.requireAppointmentForRead(caller, appointmentId);
    const record = await this.deps.prescriptions.getById(appointmentId, prescriptionId);
    if (!record) {
      throw new AppError(404, "NOT_FOUND", "Prescription not found");
    }
    return caller.role === "ADMIN"
      ? toAdminMetadataView(record)
      : toClinicalView(record);
  }

  async listPrescriptionVersions(
    caller: AuthenticatedUser,
    appointmentId: string,
    prescriptionId: string,
    rawQuery: Record<string, string>
  ): Promise<{
    items: PrescriptionVersionView[] | AdminPrescriptionVersionMetadataView[];
    nextCursor?: string;
  }> {
    await this.requireAppointmentForRead(caller, appointmentId);
    const head = await this.deps.prescriptions.getById(appointmentId, prescriptionId);
    if (!head) {
      throw new AppError(404, "NOT_FOUND", "Prescription not found");
    }

    const query = listByApptQuerySchema.parse(rawQuery);
    const res = await this.deps.prescriptions.listVersions({
      appointmentId,
      prescriptionId,
      limit: query.limit,
      cursor: query.cursor,
    });

    const items =
      caller.role === "ADMIN"
        ? res.items.map(toAdminVersionMetadataView)
        : res.items.map(toClinicalVersionView);

    return {
      items,
      ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
    };
  }

  async listCallerPrescriptions(
    caller: AuthenticatedUser,
    rawQuery: Record<string, string>
  ): Promise<{ items: PrescriptionView[]; nextCursor?: string }> {
    if (caller.role === "ADMIN") {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Admins must query sanitized metadata through appointment-scoped endpoints"
      );
    }

    const query = listGlobalQuerySchema.parse(rawQuery);
    if (query.from) parseStrictCalendarDate(query.from);
    if (query.to) parseStrictCalendarDate(query.to);
    if (query.from && query.to && query.from > query.to) {
      throw new AppError(400, "BAD_REQUEST", "'from' date cannot be after 'to' date");
    }

    if (caller.role === "PATIENT") {
      const gsiRes = await this.deps.prescriptions.listByPatientGsi({
        patientId: caller.userId,
        fromDate: query.from,
        toDate: query.to,
        query: query.q,
        limit: query.limit,
        cursor: query.cursor,
      });

      const verified: PrescriptionView[] = [];
      for (const candidate of gsiRes.items) {
        const [baseAppt, baseRx] = await Promise.all([
          this.deps.appointments.getById(candidate.appointmentId),
          this.deps.prescriptions.getById(
            candidate.appointmentId,
            candidate.prescriptionId
          ),
        ]);
        if (
          baseAppt &&
          baseRx &&
          baseAppt.patientId === caller.userId &&
          baseRx.patientId === caller.userId
        ) {
          verified.push(toClinicalView(baseRx));
        }
      }

      return {
        items: verified,
        ...(gsiRes.nextCursor ? { nextCursor: gsiRes.nextCursor } : {}),
      };
    }

    if (caller.role === "DOCTOR") {
      const doctor = await this.deps.doctorService.requireApprovedDoctor(caller);
      const gsiRes = await this.deps.prescriptions.listByDoctorGsi({
        doctorId: doctor.doctorId,
        fromDate: query.from,
        toDate: query.to,
        query: query.q,
        limit: query.limit,
        cursor: query.cursor,
      });

      const verified: PrescriptionView[] = [];
      for (const candidate of gsiRes.items) {
        const [baseAppt, baseRx] = await Promise.all([
          this.deps.appointments.getById(candidate.appointmentId),
          this.deps.prescriptions.getById(
            candidate.appointmentId,
            candidate.prescriptionId
          ),
        ]);
        if (
          baseAppt &&
          baseRx &&
          baseAppt.doctorId === doctor.doctorId &&
          baseRx.doctorId === doctor.doctorId
        ) {
          verified.push(toClinicalView(baseRx));
        }
      }

      return {
        items: verified,
        ...(gsiRes.nextCursor ? { nextCursor: gsiRes.nextCursor } : {}),
      };
    }

    requireRole(caller, ["PATIENT", "DOCTOR"]);
    return { items: [] };
  }
}
