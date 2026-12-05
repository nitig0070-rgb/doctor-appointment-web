import type { AppointmentRecord, AppointmentRepository } from "./appointmentRepository.js";
import type { DynamoDbAdapter } from "./dynamoAdapter.js";
import { AppError, type AppointmentStatus } from "../types/common.js";

const SEED_STATUSES: readonly AppointmentStatus[] = [
  "PENDING",
  "CONFIRMED",
  "REJECTED",
  "CANCELLED",
  "COMPLETED",
];

const SEED_SPECIALTIES = [
  "Cardiology",
  "Dermatology",
  "Pediatrics",
  "Orthopedics",
  "Neurology",
] as const;

const SEED_REASONS = [
  "Routine cardiac checkup",
  "Follow-up consultation",
  "Skin rash evaluation",
  "Annual wellness review",
  "Joint pain assessment",
] as const;

export interface SeedResult {
  requestedCount: number;
  insertedCount: number;
  skippedDuplicateCount: number;
  dailyCountsAdded: Record<string, number>;
  statusCountsAdded: Record<string, number>;
}

function isConditionalDuplicateFailure(err: unknown): boolean {
  if (!(err instanceof AppError) || err.code !== "CONFLICT") {
    return false;
  }
  const reasons = err.details?.cancellationReasons;
  if (!Array.isArray(reasons)) {
    return false;
  }
  return reasons.some((r) => r === "ConditionalCheckFailed");
}

/**
 * Deterministic, idempotent seeder inserting >= 1,000 synthetic appointments without
 * repeating STATS# keys inside any TransactWriteItems batch. Inspects CancellationReasons
 * so only newly inserted records increment aggregate STATS#DAILY and STATS#STATUS counters.
 */
export async function seedAppointmentsDataset(
  db: DynamoDbAdapter,
  appointmentsRepo: AppointmentRepository,
  options?: { count?: number; concurrency?: number }
): Promise<SeedResult> {
  const count = options?.count ?? 1050;
  const concurrency = Math.max(options?.concurrency ?? 25, 1);
  const nowIso = "2026-12-05T00:00:00.000Z";

  // 1. Seed deterministic doctors & patients idempotently
  for (let d = 1; d <= 5; d += 1) {
    const doctorId = `doc-seed-${String(d).padStart(2, "0")}`;
    const name = `Dr. Seed Specialist ${d}`;
    const specialty = SEED_SPECIALTIES[(d - 1) % SEED_SPECIALTIES.length]!;
    try {
      await db.put({
        item: {
          PK: `DOCTOR#${doctorId}`,
          SK: "PROFILE",
          GSI1PK: "DOCTORS",
          GSI1SK: `SPEC#${specialty.toLowerCase()}#${name.toLowerCase()}#${doctorId}`,
          GSI2PK: `DOCTOR_USER#user-${doctorId}`,
          GSI2SK: "PROFILE",
          entityKind: "DOCTOR_PROFILE",
          doctorId,
          userId: `user-${doctorId}`,
          name,
          nameLower: name.toLowerCase(),
          email: `${doctorId}@seed.example.com`,
          specialty,
          specialtyLower: specialty.toLowerCase(),
          qualifications: "MD, MBBS",
          experienceYears: 5 + d,
          consultationFeeInr: 500 + d * 100,
          approvalStatus: "APPROVED",
          searchText: `${name.toLowerCase()} ${specialty.toLowerCase()}`,
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        conditionExpression: "attribute_not_exists(PK)",
      });
    } catch (err) {
      if (!(err instanceof AppError && err.code === "CONFLICT")) throw err;
    }
  }

  for (let p = 1; p <= 20; p += 1) {
    const patientId = `pat-seed-${String(p).padStart(2, "0")}`;
    const name = `Patient Seed ${p}`;
    try {
      await db.put({
        item: {
          PK: `USER#${patientId}`,
          SK: "PROFILE",
          GSI1PK: "USERS#PATIENT",
          GSI1SK: `NAME#${name.toLowerCase()}#${patientId}`,
          GSI2PK: `EMAIL#${patientId}@seed.example.com`,
          GSI2SK: "PROFILE",
          entityKind: "USER_PROFILE",
          userId: patientId,
          name,
          email: `${patientId}@seed.example.com`,
          role: "PATIENT",
          status: "CONFIRMED",
          emailVerified: true,
          approvalStatus: "ACTIVE",
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        conditionExpression: "attribute_not_exists(PK)",
      });
    } catch (err) {
      if (!(err instanceof AppError && err.code === "CONFLICT")) throw err;
    }
  }

  // 2. Insert each appointment + its 2 index records in a 3-item transaction
  let insertedCount = 0;
  let skippedDuplicateCount = 0;
  const dailyCountsAdded: Record<string, number> = {};
  const statusCountsAdded: Record<string, number> = {};

  for (let start = 1; start <= count; start += concurrency) {
    const end = Math.min(start + concurrency - 1, count);
    const batchPromises: Array<Promise<void>> = [];

    for (let idx = start; idx <= end; idx += 1) {
      const padded = String(idx).padStart(4, "0");
      const appointmentId = `appt-seed-${padded}`;
      const docNum = ((idx - 1) % 5) + 1;
      const patNum = ((idx - 1) % 20) + 1;
      const dayOffset = (idx - 1) % 14;
      const date = `2026-12-${String(10 + dayOffset).padStart(2, "0")}`;
      const hour = 9 + ((idx - 1) % 9);
      const startTime = `${String(hour).padStart(2, "0")}:00`;
      const endTime = `${String(hour).padStart(2, "0")}:30`;
      const doctorId = `doc-seed-${String(docNum).padStart(2, "0")}`;
      const patientId = `pat-seed-${String(patNum).padStart(2, "0")}`;
      const doctorName = `Dr. Seed Specialist ${docNum}`;
      const patientName = `Patient Seed ${patNum}`;
      const specialty = SEED_SPECIALTIES[(docNum - 1) % SEED_SPECIALTIES.length]!;
      const status = SEED_STATUSES[(idx - 1) % SEED_STATUSES.length]!;
      const reason = SEED_REASONS[(idx - 1) % SEED_REASONS.length]!;

      const appt: AppointmentRecord = {
        PK: `APPT#${appointmentId}`,
        SK: "META",
        GSI1PK: "APPTS#ALL",
        GSI1SK: `DATE#${date}#${nowIso}#${appointmentId}`,
        GSI2PK: `PATIENT#${patientId}`,
        GSI2SK: `DATE#${date}#${appointmentId}`,
        entityKind: "APPOINTMENT",
        appointmentId,
        patientId,
        patientName,
        doctorId,
        doctorName,
        specialty,
        date,
        startTime,
        endTime,
        reason,
        status,
        paymentStatus: status === "COMPLETED" ? "PAID" : "UNPAID",
        consultationFeeInr: 500 + docNum * 100,
        slotVersion: 1,
        version: 1,
        searchText: `${patientName} ${doctorName} ${specialty} ${reason} ${appointmentId}`.toLowerCase(),
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const { doctorIndex, statusIndex } = appointmentsRepo.buildIndexRecords(appt);

      batchPromises.push(
        (async () => {
          try {
            await db.transactWrite([
              { put: { item: appt, conditionExpression: "attribute_not_exists(PK)" } },
              {
                put: {
                  item: doctorIndex,
                  conditionExpression: "attribute_not_exists(PK)",
                },
              },
              {
                put: {
                  item: statusIndex,
                  conditionExpression: "attribute_not_exists(PK)",
                },
              },
            ]);
            insertedCount += 1;
            dailyCountsAdded[date] = (dailyCountsAdded[date] ?? 0) + 1;
            statusCountsAdded[status] = (statusCountsAdded[status] ?? 0) + 1;
          } catch (err) {
            if (isConditionalDuplicateFailure(err)) {
              skippedDuplicateCount += 1;
              return;
            }
            throw err;
          }
        })()
      );
    }

    await Promise.all(batchPromises);
  }

  // 3. Apply tallied aggregate counters once per distinct (PK, SK) key for newly inserted items only
  for (const [date, delta] of Object.entries(dailyCountsAdded)) {
    await db.update({
      key: { PK: "STATS#DAILY", SK: `DATE#${date}` },
      updateExpression: "SET #upd = :upd ADD #bc :delta",
      expressionAttributeNames: { "#upd": "updatedAt", "#bc": "bookedCount" },
      expressionAttributeValues: { ":upd": nowIso, ":delta": delta },
    });
  }

  for (const [status, delta] of Object.entries(statusCountsAdded)) {
    await db.update({
      key: { PK: "STATS#STATUS", SK: `STATUS#${status}` },
      updateExpression: "SET #upd = :upd ADD #cnt :delta",
      expressionAttributeNames: { "#upd": "updatedAt", "#cnt": "count" },
      expressionAttributeValues: { ":upd": nowIso, ":delta": delta },
    });
  }

  return {
    requestedCount: count,
    insertedCount,
    skippedDuplicateCount,
    dailyCountsAdded,
    statusCountsAdded,
  };
}
