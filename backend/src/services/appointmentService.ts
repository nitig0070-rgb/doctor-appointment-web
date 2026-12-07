import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireRole } from "../middleware/auth.js";
import type {
  AppointmentRecord,
  AppointmentRepository,
} from "../repositories/appointmentRepository.js";
import type { AuditRepository } from "../repositories/auditRepository.js";
import type { DoctorRepository } from "../repositories/doctorRepository.js";
import type { IdempotencyService } from "../repositories/idempotencyRepository.js";
import type { NotificationOutboxEventInput } from "../repositories/notificationRepository.js";
import type { UserRepository } from "../repositories/userRepository.js";
import { safeTextSchema } from "../security/sanitize.js";
import {
  AppError,
  type AppointmentStatus,
  type AuthenticatedUser,
} from "../types/common.js";
import {
  clinicIstToUtcEpochSeconds,
  parseStrictCalendarDate,
  parseStrictTimeMinutes,
} from "../utils/time.js";
import type { DoctorService } from "./doctorService.js";

const bookAppointmentSchema = z
  .object({
    doctorId: z.string().trim().min(1).max(64),
    date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/),
    startTime: z.string().trim().regex(/^\d{2}:\d{2}$/),
    reason: safeTextSchema({ field: "reason", min: 3, max: 300 }),
  })
  .strict();

const transitionStatusSchema = z
  .object({
    status: z.enum(["CONFIRMED", "REJECTED", "CANCELLED", "COMPLETED"]),
    reason: safeTextSchema({ field: "reason", min: 2, max: 200 }).optional(),
  })
  .strict();

const listAppointmentsQuerySchema = z
  .object({
    status: z
      .enum(["PENDING", "CONFIRMED", "REJECTED", "CANCELLED", "COMPLETED"])
      .optional(),
    q: safeTextSchema({ field: "q", min: 1, max: 80 }).optional(),
    from: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    cursor: z.string().trim().max(1024).optional(),
  })
  .strict();

const ALLOWED_TRANSITIONS: Record<AppointmentStatus, readonly AppointmentStatus[]> = {
  PENDING: ["CONFIRMED", "REJECTED", "CANCELLED"],
  CONFIRMED: ["COMPLETED", "CANCELLED"],
  REJECTED: [],
  CANCELLED: [],
  COMPLETED: [],
};

export class AppointmentService {
  constructor(
    private readonly deps: {
      appointments: AppointmentRepository;
      doctors: DoctorRepository;
      doctorService: DoctorService;
      users: UserRepository;
      audit: AuditRepository;
      idempotency: IdempotencyService;
      nowSeconds?: () => number;
      onNotificationOutboxCreated?: (outboxId: string) => Promise<void>;
    }
  ) {}

  private async emitOutboxSafely(outboxId: string): Promise<void> {
    if (!this.deps.onNotificationOutboxCreated) return;
    try {
      await this.deps.onNotificationOutboxCreated(outboxId);
    } catch {
      // Outbox event is durably persisted; recovery worker will dispatch it
    }
  }

  private nowEpoch(): number {
    return this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000);
  }

  private nowIso(epoch = this.nowEpoch()): string {
    return new Date(epoch * 1000).toISOString();
  }

  async bookAppointment(
    caller: AuthenticatedUser,
    rawBody: unknown,
    meta: { idempotencyKey?: string; ipAddress: string; requestId: string }
  ): Promise<{ appointment: AppointmentRecord; replayed: boolean }> {
    requireRole(caller, ["PATIENT"]);
    const input = bookAppointmentSchema.parse(rawBody);
    parseStrictCalendarDate(input.date);
    parseStrictTimeMinutes(input.startTime);

    const outcome = await this.deps.idempotency.execute<AppointmentRecord>({
      userId: caller.userId,
      operationId: meta.idempotencyKey,
      method: "POST",
      path: "/appointments",
      body: input,
      statusCode: 201,
      run: async () => {
        const nowEpoch = this.nowEpoch();
        const nowIso = this.nowIso(nowEpoch);

        const slotStartUtc = clinicIstToUtcEpochSeconds(input.date, input.startTime);
        if (slotStartUtc <= nowEpoch) {
          throw new AppError(400, "BAD_REQUEST", "Cannot book a slot in the past");
        }

        const [patient, doctor, slot, lock] = await Promise.all([
          this.deps.users.getByUserId(caller.userId),
          this.deps.doctors.getDoctorById(input.doctorId),
          this.deps.doctors.getSlot(input.doctorId, input.date, input.startTime),
          this.deps.doctors.getScheduleLock(input.doctorId, input.date),
        ]);

        if (
          !patient ||
          patient.status !== "CONFIRMED" ||
          !patient.emailVerified ||
          patient.role !== "PATIENT" ||
          patient.approvalStatus === "SUSPENDED" ||
          patient.approvalStatus === "REJECTED" ||
          patient.approvalStatus === "PENDING_APPROVAL"
        ) {
          throw new AppError(
            403,
            "FORBIDDEN",
            "Patient account is not active or authorized for booking"
          );
        }
        if (!doctor || doctor.approvalStatus !== "APPROVED") {
          throw new AppError(404, "NOT_FOUND", "Approved doctor not found");
        }
        if (!slot) {
          throw new AppError(404, "NOT_FOUND", "Requested appointment slot not found");
        }
        if (slot.status !== "AVAILABLE") {
          throw new AppError(409, "CONFLICT", "Requested slot is no longer available");
        }

        const appointmentId = `appt-${randomUUID()}`;
        const searchText = [
          patient.name,
          doctor.name,
          doctor.specialty,
          input.reason,
          appointmentId,
        ]
          .join(" ")
          .toLowerCase();

        const appointment: AppointmentRecord = {
          PK: `APPT#${appointmentId}`,
          SK: "META",
          GSI1PK: "APPTS#ALL",
          GSI1SK: `DATE#${slot.date}#${nowIso}#${appointmentId}`,
          GSI2PK: `PATIENT#${patient.userId}`,
          GSI2SK: `DATE#${slot.date}#${appointmentId}`,
          entityKind: "APPOINTMENT",
          appointmentId,
          patientId: patient.userId,
          patientName: patient.name,
          doctorId: doctor.doctorId,
          doctorName: doctor.name,
          specialty: doctor.specialty,
          date: slot.date,
          startTime: slot.startTime,
          endTime: slot.endTime,
          reason: input.reason,
          status: "PENDING",
          paymentStatus: "UNPAID",
          consultationFeeInr: doctor.consultationFeeInr,
          slotVersion: slot.version + 1,
          version: 1,
          searchText,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        const outboxEvent: NotificationOutboxEventInput = {
          outboxId: `obx_appt_book_${appointment.appointmentId}`,
          eventType: "APPOINTMENT_BOOKED",
          sourceEventKey: `APPT_BOOKED:${appointment.appointmentId}:v1`,
          appointmentId: appointment.appointmentId,
          patientId: appointment.patientId,
          doctorId: appointment.doctorId,
          doctorUserId: doctor.userId,
          appointmentStatus: "PENDING",
          slotDate: appointment.date,
          slotStartTime: appointment.startTime,
          occurredAt: nowIso,
          nowEpoch,
        };

        await this.deps.appointments.bookAppointmentTransaction({
          appointment,
          expectedSlotVersion: slot.version,
          expectedScheduleVersion: lock?.scheduleVersion ?? null,
          outboxEvent,
        });

        await this.deps.audit.record({
          actorId: caller.userId,
          actorRole: caller.role,
          action: "APPOINTMENT_BOOKED",
          entityType: "APPOINTMENT",
          entityId: appointment.appointmentId,
          after: {
            doctorId: doctor.doctorId,
            date: slot.date,
            startTime: slot.startTime,
            status: "PENDING",
          },
          ipAddress: meta.ipAddress,
          requestId: meta.requestId,
          now: new Date(nowIso),
        });

        await this.emitOutboxSafely(outboxEvent.outboxId);

        return appointment;
      },
    });

    return { appointment: outcome.result, replayed: outcome.replayed };
  }

  async listAppointments(
    caller: AuthenticatedUser,
    rawQuery: Record<string, string>,
    options?: { maxPages?: number }
  ) {
    const query = listAppointmentsQuerySchema.parse(rawQuery);
    if (query.from) parseStrictCalendarDate(query.from);
    if (query.to) parseStrictCalendarDate(query.to);
    if (query.from && query.to && query.from > query.to) {
      throw new AppError(400, "BAD_REQUEST", "'from' date cannot be after 'to' date");
    }

    if (caller.role === "PATIENT") {
      return this.deps.appointments.listAppointments({
        scope: { kind: "PATIENT", patientId: caller.userId },
        status: query.status,
        query: query.q,
        fromDate: query.from,
        toDate: query.to,
        limit: query.limit,
        cursor: query.cursor,
        maxPages: options?.maxPages,
      });
    }

    if (caller.role === "DOCTOR") {
      const doctor = await this.deps.doctorService.requireApprovedDoctor(caller);
      return this.deps.appointments.listAppointments({
        scope: { kind: "DOCTOR", doctorId: doctor.doctorId },
        status: query.status,
        query: query.q,
        fromDate: query.from,
        toDate: query.to,
        limit: query.limit,
        cursor: query.cursor,
        maxPages: options?.maxPages,
      });
    }

    requireRole(caller, ["ADMIN"]);
    return this.deps.appointments.listAppointments({
      scope: { kind: "ADMIN" },
      status: query.status,
      query: query.q,
      fromDate: query.from,
      toDate: query.to,
      limit: query.limit,
      cursor: query.cursor,
      maxPages: options?.maxPages,
    });
  }

  async getAppointmentById(
    caller: AuthenticatedUser,
    appointmentId: string
  ): Promise<AppointmentRecord> {
    const appt = await this.deps.appointments.getById(appointmentId);
    if (!appt) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }

    if (caller.role === "PATIENT") {
      if (appt.patientId !== caller.userId) {
        throw new AppError(403, "FORBIDDEN", "Cannot access another patient's appointment");
      }
      return appt;
    }

    if (caller.role === "DOCTOR") {
      const doctor = await this.deps.doctorService.requireApprovedDoctor(caller);
      if (appt.doctorId !== doctor.doctorId) {
        throw new AppError(
          403,
          "FORBIDDEN",
          "Cannot access another doctor's assigned appointment"
        );
      }
      return appt;
    }

    requireRole(caller, ["ADMIN"]);
    return appt;
  }

  async transitionStatus(
    caller: AuthenticatedUser,
    appointmentId: string,
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<AppointmentRecord> {
    const input = transitionStatusSchema.parse(rawBody);
    const nowEpoch = this.nowEpoch();
    const nowIso = this.nowIso(nowEpoch);

    const current = await this.deps.appointments.getById(appointmentId);
    if (!current) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }

    // Role authorization for the requested status transition
    if (
      input.status === "CONFIRMED" ||
      input.status === "REJECTED" ||
      input.status === "COMPLETED"
    ) {
      const doctor = await this.deps.doctorService.requireApprovedDoctor(caller);
      if (current.doctorId !== doctor.doctorId) {
        throw new AppError(
          403,
          "FORBIDDEN",
          "Only the assigned approved doctor can update this appointment"
        );
      }
    } else if (input.status === "CANCELLED") {
      if (caller.role === "PATIENT") {
        if (current.patientId !== caller.userId) {
          throw new AppError(
            403,
            "FORBIDDEN",
            "Cannot cancel another patient's appointment"
          );
        }
        const slotStart = clinicIstToUtcEpochSeconds(current.date, current.startTime);
        if (nowEpoch >= slotStart) {
          throw new AppError(
            409,
            "CONFLICT",
            "Cannot cancel an appointment after its scheduled start time"
          );
        }
      } else if (caller.role !== "ADMIN") {
        throw new AppError(403, "FORBIDDEN", "Doctors cannot cancel via patient cancel flow");
      }
    }

    const allowedNext = ALLOWED_TRANSITIONS[current.status];
    if (!allowedNext.includes(input.status)) {
      throw new AppError(
        409,
        "CONFLICT",
        `Invalid appointment status transition: ${current.status} -> ${input.status}`
      );
    }

    const needsSlotRelease =
      input.status === "REJECTED" || input.status === "CANCELLED";

    let releaseSlot:
      | { expectedSlotVersion: number; expectedScheduleVersion: number | null }
      | undefined;

    if (needsSlotRelease) {
      const [slot, lock] = await Promise.all([
        this.deps.doctors.getSlot(current.doctorId, current.date, current.startTime),
        this.deps.doctors.getScheduleLock(current.doctorId, current.date),
      ]);

      // Only release if the slot still belongs to this exact appointment
      if (
        slot &&
        slot.status === "BOOKED" &&
        slot.appointmentId === current.appointmentId
      ) {
        releaseSlot = {
          expectedSlotVersion: slot.version,
          expectedScheduleVersion: lock?.scheduleVersion ?? null,
        };
      }
    }

    const apptEventType = `APPOINTMENT_${input.status}` as
      | "APPOINTMENT_CONFIRMED"
      | "APPOINTMENT_REJECTED"
      | "APPOINTMENT_CANCELLED"
      | "APPOINTMENT_COMPLETED";
    const outboxEvent: NotificationOutboxEventInput = {
      outboxId: `obx_appt_${current.appointmentId}_v${current.version + 1}`,
      eventType: apptEventType,
      sourceEventKey: `${apptEventType}:${current.appointmentId}:v${current.version + 1}`,
      appointmentId: current.appointmentId,
      patientId: current.patientId,
      doctorId: current.doctorId,
      appointmentStatus: input.status,
      paymentStatus: current.paymentStatus,
      slotDate: current.date,
      slotStartTime: current.startTime,
      occurredAt: nowIso,
      nowEpoch,
    };

    const updated = await this.deps.appointments.transitionStatusTransaction({
      current,
      nextStatus: input.status,
      statusReason: input.reason,
      nowIso,
      releaseSlot,
      outboxEvent,
    });

    await this.deps.audit.record({
      actorId: caller.userId,
      actorRole: caller.role,
      action: `APPOINTMENT_${input.status}`,
      entityType: "APPOINTMENT",
      entityId: updated.appointmentId,
      before: { status: current.status, version: current.version },
      after: {
        status: updated.status,
        version: updated.version,
        ...(input.reason ? { reason: input.reason } : {}),
      },
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      now: new Date(nowIso),
    });

    await this.emitOutboxSafely(outboxEvent.outboxId);

    return updated;
  }

  async deleteAppointment(
    caller: AuthenticatedUser,
    appointmentId: string,
    meta: { ipAddress: string; requestId: string }
  ): Promise<AppointmentRecord> {
    const current = await this.deps.appointments.getById(appointmentId);
    if (!current) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }

    if (caller.role === "PATIENT" && current.status !== "PENDING") {
      throw new AppError(
        409,
        "CONFLICT",
        "Patients can only delete PENDING appointments; cancel confirmed ones explicitly"
      );
    }

    return this.transitionStatus(
      caller,
      appointmentId,
      { status: "CANCELLED", reason: "Cancelled by user" },
      meta
    );
  }
}
