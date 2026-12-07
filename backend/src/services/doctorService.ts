import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireRole } from "../middleware/auth.js";
import type { CognitoAuthProvider } from "../providers/cognitoAuthProvider.js";
import type { AppointmentRepository } from "../repositories/appointmentRepository.js";
import type { AuditRepository } from "../repositories/auditRepository.js";
import type {
  DoctorProfileRecord,
  DoctorRepository,
  DoctorSlotRecord,
} from "../repositories/doctorRepository.js";
import type { NotificationOutboxEventInput } from "../repositories/notificationRepository.js";
import type { UserRepository } from "../repositories/userRepository.js";
import { safeTextSchema } from "../security/sanitize.js";
import {
  AppError,
  type AppointmentStatus,
  type AuthenticatedUser,
} from "../types/common.js";
import {
  CLINIC_TIMEZONE,
  parseStrictCalendarDate,
  parseStrictTimeMinutes,
  validateSlotWindow,
} from "../utils/time.js";

const MAX_CAS_RETRIES = 3;
const MAX_COGNITO_RETRIES = 3;
const MAX_SYNC_TASK_ATTEMPTS = 5;

const createDoctorSchema = z
  .object({
    name: safeTextSchema({ field: "name", min: 2, max: 80 }),
    email: z
      .string()
      .trim()
      .email("Valid email address is required")
      .max(254)
      .transform((v) => v.toLowerCase()),
    specialty: safeTextSchema({ field: "specialty", min: 2, max: 60 }),
    qualifications: safeTextSchema({ field: "qualifications", min: 2, max: 120 }),
    experienceYears: z.number().int().min(0).max(70),
    consultationFeeInr: z.number().int().min(50).max(50000),
  })
  .strict();

const updateApprovalSchema = z
  .object({
    approvalStatus: z.enum(["APPROVED", "SUSPENDED", "REJECTED"]),
    reason: safeTextSchema({ field: "reason", min: 2, max: 200 }).optional(),
  })
  .strict();

const updateDoctorProfileSchema = z
  .object({
    name: safeTextSchema({ field: "name", min: 2, max: 80 }),
    specialty: safeTextSchema({ field: "specialty", min: 2, max: 60 }),
    qualifications: safeTextSchema({ field: "qualifications", min: 2, max: 120 }),
    experienceYears: z.coerce.number().int().min(0).max(70),
    consultationFeeInr: z.coerce.number().int().min(50).max(50000),
  })
  .strict();

const listDoctorPatientsQuerySchema = z
  .object({
    q: safeTextSchema({ field: "q", min: 1, max: 80 }).optional(),
    limit: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(1).max(50).default(20)
    ),
    cursor: z.string().trim().max(128).optional(),
  })
  .strict();

export interface DoctorAuthorizedPatientView {
  patientId: string;
  patientName: string;
  appointmentCount: number;
  latestAppointmentId: string;
  latestAppointmentDate: string;
  latestStartTime: string;
  latestStatus: AppointmentStatus;
}

const createSlotSchema = z
  .object({
    doctorId: z.string().trim().min(1).max(64).optional(),
    date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/),
    startTime: z.string().trim().regex(/^\d{2}:\d{2}$/),
    endTime: z.string().trim().regex(/^\d{2}:\d{2}$/),
  })
  .strict();

const listDoctorsQuerySchema = z
  .object({
    q: safeTextSchema({ field: "q", min: 1, max: 80 }).optional(),
    specialty: safeTextSchema({ field: "specialty", min: 1, max: 60 }).optional(),
    status: z.enum(["PENDING_APPROVAL", "APPROVED", "SUSPENDED", "REJECTED"]).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    cursor: z.string().trim().max(1024).optional(),
  })
  .strict();

async function retryWithBounds<T>(
  op: () => Promise<T>,
  maxAttempts = MAX_COGNITO_RETRIES
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await op();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

export class DoctorService {
  constructor(
    private readonly deps: {
      doctors: DoctorRepository;
      users: UserRepository;
      cognito: CognitoAuthProvider;
      audit: AuditRepository;
      appointments?: AppointmentRepository;
      nowSeconds?: () => number;
      onNotificationOutboxCreated?: (outboxId: string) => Promise<void>;
    }
  ) {}

  private async emitOutboxSafely(outboxId: string): Promise<void> {
    if (!this.deps.onNotificationOutboxCreated) return;
    try {
      await this.deps.onNotificationOutboxCreated(outboxId);
    } catch {
      // Outbox event is durably persisted; recovery worker handles retry
    }
  }

  private nowEpoch(): number {
    return this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000);
  }

  private nowIso(epochSeconds = this.nowEpoch()): string {
    return new Date(epochSeconds * 1000).toISOString();
  }

  async requireApprovedDoctor(user: AuthenticatedUser): Promise<DoctorProfileRecord> {
    requireRole(user, ["DOCTOR"]);

    const userProfile = await this.deps.users.getByUserId(user.userId);
    const doctorProfile = await this.deps.doctors.getDoctorByUserId(user.userId);

    if (
      !userProfile ||
      !doctorProfile ||
      userProfile.status !== "CONFIRMED" ||
      !userProfile.emailVerified ||
      userProfile.role !== "DOCTOR" ||
      userProfile.approvalStatus !== "APPROVED" ||
      doctorProfile.approvalStatus !== "APPROVED"
    ) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Doctor account is not approved for clinical operations"
      );
    }

    return doctorProfile;
  }

  async createDoctorByAdmin(
    adminUser: AuthenticatedUser,
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<{ doctor: DoctorProfileRecord; created: boolean }> {
    requireRole(adminUser, ["ADMIN"]);
    const input = createDoctorSchema.parse(rawBody);
    const nowIso = this.nowIso();

    const existingUser = await this.deps.users.getByEmail(input.email);
    if (existingUser) {
      if (existingUser.role !== "DOCTOR") {
        throw new AppError(
          409,
          "CONFLICT",
          "Email is already registered under a non-doctor account"
        );
      }
      const existingDoctor = await this.deps.doctors.getDoctorByUserId(existingUser.userId);
      if (existingDoctor) {
        return { doctor: existingDoctor, created: false };
      }
    }

    const { userSub } = await this.deps.cognito.adminCreateUser({
      email: input.email,
      name: input.name,
    });

    const doctorId = `doc-${randomUUID()}`;
    try {
      const doctor = await this.deps.doctors.onboardDoctorTransaction({
        userId: userSub,
        doctorId,
        name: input.name,
        email: input.email,
        specialty: input.specialty,
        qualifications: input.qualifications,
        experienceYears: input.experienceYears,
        consultationFeeInr: input.consultationFeeInr,
        nowIso,
      });

      await this.deps.audit.record({
        actorId: adminUser.userId,
        actorRole: adminUser.role,
        action: "DOCTOR_CREATED",
        entityType: "DOCTOR",
        entityId: doctor.doctorId,
        after: {
          doctorId: doctor.doctorId,
          userId: doctor.userId,
          specialty: doctor.specialty,
          approvalStatus: doctor.approvalStatus,
        },
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        now: new Date(nowIso),
      });

      return { doctor, created: true };
    } catch (err) {
      await this.deps.doctors.savePendingCognitoSync({
        doctorId,
        userId: userSub,
        email: input.email,
        desiredAction: "REMOVE_DOCTOR_GROUP",
        lastError: err instanceof Error ? err.message : "Doctor onboarding failed",
        nowIso,
      });
      throw err;
    }
  }

  async listAdminDoctors(
    adminUser: AuthenticatedUser,
    rawQuery: Record<string, string>
  ): Promise<{ items: DoctorProfileRecord[]; nextCursor?: string }> {
    requireRole(adminUser, ["ADMIN"]);
    const query = listDoctorsQuerySchema.parse(rawQuery);
    return this.deps.doctors.listDoctors({
      onlyApproved: false,
      statusFilter: query.status,
      specialty: query.specialty,
      query: query.q,
      limit: query.limit,
      cursor: query.cursor,
    });
  }

  async updateDoctorApproval(
    adminUser: AuthenticatedUser,
    doctorId: string,
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<DoctorProfileRecord> {
    requireRole(adminUser, ["ADMIN"]);
    const input = updateApprovalSchema.parse(rawBody);
    const nowIso = this.nowIso();

    const doctor = await this.deps.doctors.getDoctorById(doctorId);
    if (!doctor) {
      throw new AppError(404, "NOT_FOUND", "Doctor profile not found");
    }

    if (doctor.approvalStatus === input.approvalStatus) {
      return doctor;
    }

    const approvalOutboxId = `obx_doc_${doctor.doctorId}_v${doctor.version + 1}`;
    const approvalNowEpoch = this.nowEpoch();
    const eventType =
      input.approvalStatus === "APPROVED"
        ? "DOCTOR_APPROVED"
        : input.approvalStatus === "REJECTED"
          ? "DOCTOR_REJECTED"
          : "DOCTOR_SUSPENDED";
    const approvalOutboxEvent: NotificationOutboxEventInput = {
      outboxId: approvalOutboxId,
      eventType,
      sourceEventKey: `DOCTOR_${input.approvalStatus}:${doctor.doctorId}:v${doctor.version + 1}`,
      doctorId: doctor.doctorId,
      doctorUserId: doctor.userId,
      occurredAt: nowIso,
      nowEpoch: approvalNowEpoch,
    };

    if (input.approvalStatus === "APPROVED") {
      // Step 1: Add DOCTOR group in Cognito first; DynamoDB stays unapproved until Cognito succeeds
      await retryWithBounds(() =>
        this.deps.cognito.addUserToGroup({
          username: doctor.email,
          group: "DOCTOR",
        })
      );

      // Step 2: Atomically update DOCTOR# and USER# in DynamoDB
      try {
        await this.deps.doctors.updateApprovalTransaction({
          doctorId: doctor.doctorId,
          userId: doctor.userId,
          approvalStatus: "APPROVED",
          expectedVersion: doctor.version,
          nowIso,
          outboxEvent: approvalOutboxEvent,
        });
      } catch (dbErr) {
        // Compensate Cognito group addition; persist durable pending-sync task if compensation fails
        try {
          await retryWithBounds(() =>
            this.deps.cognito.removeUserFromGroup({
              username: doctor.email,
              group: "DOCTOR",
            })
          );
        } catch (compErr) {
          await this.deps.doctors.savePendingCognitoSync({
            doctorId: doctor.doctorId,
            userId: doctor.userId,
            email: doctor.email,
            desiredAction: "REMOVE_DOCTOR_GROUP",
            lastError:
              compErr instanceof Error ? compErr.message : "Cognito compensation failed",
            nowIso,
          });
          await this.deps.audit.record({
            actorId: adminUser.userId,
            actorRole: adminUser.role,
            action: "DOCTOR_APPROVAL_COMPENSATION_PENDING",
            entityType: "DOCTOR",
            entityId: doctor.doctorId,
            before: { approvalStatus: doctor.approvalStatus },
            after: { targetStatus: "APPROVED", durableSync: "PENDING" },
            ipAddress: meta.ipAddress,
            requestId: meta.requestId,
            now: new Date(nowIso),
          });
        }
        throw dbErr;
      }

      await this.deps.audit.record({
        actorId: adminUser.userId,
        actorRole: adminUser.role,
        action: "DOCTOR_APPROVED",
        entityType: "DOCTOR",
        entityId: doctor.doctorId,
        before: { approvalStatus: doctor.approvalStatus },
        after: {
          approvalStatus: "APPROVED",
          ...(input.reason ? { reason: input.reason } : {}),
        },
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        now: new Date(nowIso),
      });
      await this.emitOutboxSafely(approvalOutboxId);
    } else {
      const targetRevokedStatus =
        input.approvalStatus === "REJECTED" ? "REJECTED" : "SUSPENDED";
      // Persist revoked/rejected state in DynamoDB first so access is immediately blocked
      await this.deps.doctors.updateApprovalTransaction({
        doctorId: doctor.doctorId,
        userId: doctor.userId,
        approvalStatus: targetRevokedStatus,
        expectedVersion: doctor.version,
        nowIso,
        outboxEvent: approvalOutboxEvent,
      });

      let cognitoSyncPending = false;
      try {
        await retryWithBounds(() =>
          this.deps.cognito.removeUserFromGroup({
            username: doctor.email,
            group: "DOCTOR",
          })
        );
      } catch (cogErr) {
        cognitoSyncPending = true;
        await this.deps.doctors.savePendingCognitoSync({
          doctorId: doctor.doctorId,
          userId: doctor.userId,
          email: doctor.email,
          desiredAction: "REMOVE_DOCTOR_GROUP",
          lastError: cogErr instanceof Error ? cogErr.message : "Cognito group removal failed",
          nowIso,
        });
      }

      if (this.deps.cognito.globalSignOut) {
        try {
          await retryWithBounds(() =>
            this.deps.cognito.globalSignOut!({
              username: doctor.email,
            })
          );
        } catch (signOutErr) {
          cognitoSyncPending = true;
          await this.deps.doctors.savePendingCognitoSync({
            doctorId: doctor.doctorId,
            userId: doctor.userId,
            email: doctor.email,
            desiredAction: "GLOBAL_SIGN_OUT",
            lastError:
              signOutErr instanceof Error
                ? signOutErr.message
                : "Cognito global sign-out failed",
            nowIso,
          });
        }
      }

      const baseAuditAction =
        targetRevokedStatus === "REJECTED" ? "DOCTOR_REJECTED" : "DOCTOR_SUSPENDED";
      await this.deps.audit.record({
        actorId: adminUser.userId,
        actorRole: adminUser.role,
        action: cognitoSyncPending
          ? `${baseAuditAction}_COGNITO_SYNC_PENDING`
          : baseAuditAction,
        entityType: "DOCTOR",
        entityId: doctor.doctorId,
        before: { approvalStatus: doctor.approvalStatus },
        after: {
          approvalStatus: targetRevokedStatus,
          cognitoSyncPending,
          ...(input.reason ? { reason: input.reason } : {}),
        },
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        now: new Date(nowIso),
      });
      await this.emitOutboxSafely(approvalOutboxId);
    }

    return (await this.deps.doctors.getDoctorById(doctorId))!;
  }

  async reconcilePendingCognitoSyncs(
    adminUser: AuthenticatedUser,
    meta: { ipAddress: string; requestId: string }
  ): Promise<{ resolved: number; failed: number; remaining: number }> {
    requireRole(adminUser, ["ADMIN"]);
    const nowIso = this.nowIso();
    const tasks = await this.deps.doctors.listPendingCognitoSyncs();

    let resolved = 0;
    let failed = 0;
    let remaining = 0;

    for (const task of tasks) {
      const nextAttempts = task.attempts + 1;
      try {
        if (task.desiredAction === "ADD_DOCTOR_GROUP") {
          await this.deps.cognito.addUserToGroup({
            username: task.email,
            group: "DOCTOR",
          });
        } else if (task.desiredAction === "GLOBAL_SIGN_OUT") {
          await this.deps.cognito.globalSignOut?.({
            username: task.email,
          });
        } else {
          await this.deps.cognito.removeUserFromGroup({
            username: task.email,
            group: "DOCTOR",
          });
        }
        await this.deps.doctors.updatePendingCognitoSync({
          sk: task.SK,
          status: "RESOLVED",
          attempts: nextAttempts,
          nowIso,
        });
        resolved += 1;
      } catch (err) {
        const exhausted = nextAttempts >= MAX_SYNC_TASK_ATTEMPTS;
        await this.deps.doctors.updatePendingCognitoSync({
          sk: task.SK,
          status: exhausted ? "FAILED" : "PENDING",
          attempts: nextAttempts,
          lastError: err instanceof Error ? err.message : "Reconciliation error",
          nowIso,
        });
        if (exhausted) failed += 1;
        else remaining += 1;
      }
    }

    await this.deps.audit.record({
      actorId: adminUser.userId,
      actorRole: adminUser.role,
      action: "COGNITO_SYNC_RECONCILED",
      entityType: "SYSTEM",
      entityId: "COGNITO_SYNC",
      after: { resolved, failed, remaining },
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      now: new Date(nowIso),
    });

    return { resolved, failed, remaining };
  }

  async listApprovedDoctors(
    rawQuery: Record<string, string>
  ): Promise<{ items: DoctorProfileRecord[]; nextCursor?: string }> {
    const query = listDoctorsQuerySchema.parse(rawQuery);
    return this.deps.doctors.listDoctors({
      onlyApproved: true,
      specialty: query.specialty,
      query: query.q,
      limit: query.limit,
      cursor: query.cursor,
    });
  }

  async getDoctorSlotsForDate(
    doctorId: string,
    date: string
  ): Promise<{ doctorId: string; date: string; timezone: string; slots: DoctorSlotRecord[] }> {
    parseStrictCalendarDate(date);
    const doctor = await this.deps.doctors.getDoctorById(doctorId);
    if (!doctor || doctor.approvalStatus !== "APPROVED") {
      throw new AppError(404, "NOT_FOUND", "Approved doctor not found");
    }

    const slots = await this.deps.doctors.listSlotsForDoctorDate(doctorId, date);
    return {
      doctorId,
      date,
      timezone: CLINIC_TIMEZONE,
      slots,
    };
  }

  async createDoctorSlot(
    caller: AuthenticatedUser,
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<DoctorSlotRecord> {
    const doctor = await this.requireApprovedDoctor(caller);
    const input = createSlotSchema.parse(rawBody);

    if (input.doctorId && input.doctorId !== doctor.doctorId) {
      throw new AppError(403, "FORBIDDEN", "Doctors can only manage their own slots");
    }

    const nowEpoch = this.nowEpoch();
    const nowIso = this.nowIso(nowEpoch);
    const validated = validateSlotWindow({
      date: input.date,
      startTime: input.startTime,
      endTime: input.endTime,
      nowEpochSeconds: nowEpoch,
    });
    const sysConfig = await this.deps.users.getSystemConfig();
    if (validated.durationMinutes > sysConfig.maxSlotDurationMinutes) {
      throw new AppError(
        400,
        "BAD_REQUEST",
        `Slot duration cannot exceed configured maximum of ${sysConfig.maxSlotDurationMinutes} minutes`
      );
    }

    for (let attempt = 1; attempt <= MAX_CAS_RETRIES; attempt += 1) {
      // Strongly consistent base-table read (never GSI)
      const [existingSlots, lock] = await Promise.all([
        this.deps.doctors.listSlotsForDoctorDate(doctor.doctorId, input.date),
        this.deps.doctors.getScheduleLock(doctor.doctorId, input.date),
      ]);

      const overlap = existingSlots.find(
        (slot) =>
          validated.startMinutes < slot.endMinutes &&
          validated.endMinutes > slot.startMinutes
      );

      if (overlap) {
        throw new AppError(
          409,
          "CONFLICT",
          `Slot ${input.startTime}-${input.endTime} overlaps with existing slot ${overlap.startTime}-${overlap.endTime}`
        );
      }

      const slot: DoctorSlotRecord = {
        PK: `DOCTOR#${doctor.doctorId}`,
        SK: `SLOT#${input.date}#${input.startTime}`,
        GSI1PK: `SLOTS#${input.date}`,
        GSI1SK: `DOCTOR#${doctor.doctorId}#${input.startTime}`,
        entityKind: "DOCTOR_SLOT",
        slotId: `${doctor.doctorId}#${input.date}#${input.startTime}`,
        doctorId: doctor.doctorId,
        date: input.date,
        startTime: input.startTime,
        endTime: input.endTime,
        startMinutes: validated.startMinutes,
        endMinutes: validated.endMinutes,
        durationMinutes: validated.durationMinutes,
        timezone: CLINIC_TIMEZONE,
        status: "AVAILABLE",
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      try {
        await this.deps.doctors.createSlotWithScheduleLock({
          slot,
          expectedScheduleVersion: lock?.scheduleVersion ?? null,
          nowIso,
        });

        await this.deps.audit.record({
          actorId: caller.userId,
          actorRole: caller.role,
          action: "SLOT_CREATED",
          entityType: "DOCTOR_SLOT",
          entityId: slot.slotId,
          after: {
            doctorId: doctor.doctorId,
            date: slot.date,
            startTime: slot.startTime,
            endTime: slot.endTime,
            timezone: CLINIC_TIMEZONE,
          },
          ipAddress: meta.ipAddress,
          requestId: meta.requestId,
          now: new Date(nowIso),
        });

        return slot;
      } catch (err) {
        if (err instanceof AppError && err.code === "CONFLICT" && attempt < MAX_CAS_RETRIES) {
          continue;
        }
        throw err;
      }
    }

    throw new AppError(409, "CONFLICT", "Schedule update conflict; please retry");
  }

  async deleteDoctorSlot(
    caller: AuthenticatedUser,
    params: { doctorId?: string; date: string; startTime: string },
    meta: { ipAddress: string; requestId: string }
  ): Promise<{ deleted: true; slotId: string }> {
    const doctor = await this.requireApprovedDoctor(caller);
    if (params.doctorId && params.doctorId !== doctor.doctorId) {
      throw new AppError(403, "FORBIDDEN", "Doctors can only manage their own slots");
    }

    parseStrictCalendarDate(params.date);
    parseStrictTimeMinutes(params.startTime);
    const nowIso = this.nowIso();

    const [slot, lock] = await Promise.all([
      this.deps.doctors.getSlot(doctor.doctorId, params.date, params.startTime),
      this.deps.doctors.getScheduleLock(doctor.doctorId, params.date),
    ]);

    if (!slot) {
      throw new AppError(404, "NOT_FOUND", "Availability slot not found");
    }
    if (slot.status !== "AVAILABLE") {
      throw new AppError(
        409,
        "CONFLICT",
        "Booked or locked slots cannot be deleted"
      );
    }

    await this.deps.doctors.deleteSlotWithScheduleLock({
      doctorId: doctor.doctorId,
      date: params.date,
      startTime: params.startTime,
      expectedSlotVersion: slot.version,
      expectedScheduleVersion: lock?.scheduleVersion ?? null,
      nowIso,
    });

    await this.deps.audit.record({
      actorId: caller.userId,
      actorRole: caller.role,
      action: "SLOT_DELETED",
      entityType: "DOCTOR_SLOT",
      entityId: slot.slotId,
      before: {
        doctorId: doctor.doctorId,
        date: slot.date,
        startTime: slot.startTime,
        endTime: slot.endTime,
        status: slot.status,
      },
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      now: new Date(nowIso),
    });

    return { deleted: true, slotId: slot.slotId };
  }

  async getDoctorProfile(caller: AuthenticatedUser): Promise<DoctorProfileRecord> {
    return this.requireApprovedDoctor(caller);
  }

  async updateDoctorProfile(
    caller: AuthenticatedUser,
    rawBody: unknown,
    meta: { ipAddress: string; requestId: string }
  ): Promise<DoctorProfileRecord> {
    const doctor = await this.requireApprovedDoctor(caller);
    const input = updateDoctorProfileSchema.parse(rawBody);
    const nowIso = this.nowIso();

    await this.deps.doctors.updateDoctorProfileTransaction({
      doctorId: doctor.doctorId,
      userId: doctor.userId,
      name: input.name,
      specialty: input.specialty,
      qualifications: input.qualifications,
      experienceYears: input.experienceYears,
      consultationFeeInr: input.consultationFeeInr,
      expectedVersion: doctor.version,
      nowIso,
    });

    await this.deps.audit.record({
      actorId: caller.userId,
      actorRole: caller.role,
      action: "DOCTOR_PROFILE_UPDATED",
      entityType: "DOCTOR",
      entityId: doctor.doctorId,
      before: {
        name: doctor.name,
        specialty: doctor.specialty,
        qualifications: doctor.qualifications,
        experienceYears: doctor.experienceYears,
        consultationFeeInr: doctor.consultationFeeInr,
      },
      after: {
        name: input.name,
        specialty: input.specialty,
        qualifications: input.qualifications,
        experienceYears: input.experienceYears,
        consultationFeeInr: input.consultationFeeInr,
      },
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      now: new Date(nowIso),
    });

    return (await this.deps.doctors.getDoctorById(doctor.doctorId))!;
  }

  async listAuthorizedPatients(
    caller: AuthenticatedUser,
    rawQuery: Record<string, string>
  ): Promise<{
    items: DoctorAuthorizedPatientView[];
    nextCursor?: string;
    hasMore: boolean;
  }> {
    const doctor = await this.requireApprovedDoctor(caller);
    if (!this.deps.appointments) {
      throw new AppError(500, "INTERNAL_ERROR", "Appointment repository is not configured");
    }

    const query = listDoctorPatientsQuerySchema.parse(rawQuery);
    const patientMap = new Map<string, DoctorAuthorizedPatientView>();
    let repoCursor: string | undefined;

    for (let page = 0; page < 10; page += 1) {
      const res = await this.deps.appointments.listAppointments({
        scope: { kind: "DOCTOR", doctorId: doctor.doctorId },
        limit: 50,
        cursor: repoCursor,
      });

      for (const appt of res.items) {
        if (appt.doctorId !== doctor.doctorId) {
          continue;
        }
        const existing = patientMap.get(appt.patientId);
        const apptSortKey = `${appt.date}#${appt.startTime}`;
        const existingSortKey = existing
          ? `${existing.latestAppointmentDate}#${existing.latestStartTime}`
          : "";

        if (!existing) {
          patientMap.set(appt.patientId, {
            patientId: appt.patientId,
            patientName: appt.patientName,
            appointmentCount: 1,
            latestAppointmentId: appt.appointmentId,
            latestAppointmentDate: appt.date,
            latestStartTime: appt.startTime,
            latestStatus: appt.status,
          });
        } else {
          existing.appointmentCount += 1;
          if (apptSortKey >= existingSortKey) {
            existing.patientName = appt.patientName;
            existing.latestAppointmentId = appt.appointmentId;
            existing.latestAppointmentDate = appt.date;
            existing.latestStartTime = appt.startTime;
            existing.latestStatus = appt.status;
          }
        }
      }

      if (!res.nextCursor) break;
      repoCursor = res.nextCursor;
    }

    let patients = Array.from(patientMap.values()).sort((a, b) =>
      `${b.latestAppointmentDate}#${b.latestStartTime}`.localeCompare(
        `${a.latestAppointmentDate}#${a.latestStartTime}`
      )
    );

    if (query.q) {
      const needle = query.q.trim().toLowerCase();
      patients = patients.filter(
        (p) =>
          p.patientName.toLowerCase().includes(needle) ||
          p.patientId.toLowerCase().includes(needle)
      );
    }

    const offset = query.cursor && /^\d+$/.test(query.cursor) ? Number(query.cursor) : 0;
    const safeOffset = Math.max(0, Math.min(offset, patients.length));
    const slice = patients.slice(safeOffset, safeOffset + query.limit);
    const nextOffset = safeOffset + slice.length;
    const hasMore = nextOffset < patients.length;

    return {
      items: slice,
      ...(hasMore ? { nextCursor: String(nextOffset) } : {}),
      hasMore,
    };
  }
}
