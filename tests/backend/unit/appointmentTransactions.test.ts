import { describe, expect, it } from "vitest";
import {
  AppointmentRepository,
  type AppointmentRecord,
} from "../../../backend/src/repositories/appointmentRepository.js";
import { DoctorRepository } from "../../../backend/src/repositories/doctorRepository.js";
import type { TransactOperation } from "../../../backend/src/repositories/dynamoAdapter.js";
import { AppError } from "../../../backend/src/types/common.js";
import { InMemoryDynamoDbAdapter } from "../helpers/inMemoryDynamo.js";

function extractOpKeys(ops: TransactOperation[]): string[] {
  return ops.map((op) => {
    if ("put" in op) return `${op.put.item.PK}::${op.put.item.SK}`;
    if ("update" in op) return `${op.update.key.PK}::${op.update.key.SK}`;
    return `${op.delete.key.PK}::${op.delete.key.SK}`;
  });
}

describe("Appointment TransactWriteItems composition", () => {
  const db = new InMemoryDynamoDbAdapter();
  const doctors = new DoctorRepository(db);
  const appointments = new AppointmentRepository(db, doctors);

  const sampleAppt: AppointmentRecord = {
    PK: "APPT#appt-1",
    SK: "META",
    GSI1PK: "APPTS#ALL",
    GSI1SK: "DATE#2026-12-12#2026-12-10T09:00:00.000Z#appt-1",
    GSI2PK: "PATIENT#pat-1",
    GSI2SK: "DATE#2026-12-12#appt-1",
    appointmentId: "appt-1",
    patientId: "pat-1",
    patientName: "Asha",
    doctorId: "doc-1",
    doctorName: "Dr. Rao",
    specialty: "Cardiology",
    date: "2026-12-12",
    startTime: "10:00",
    endTime: "10:30",
    reason: "Checkup",
    status: "PENDING",
    paymentStatus: "UNPAID",
    consultationFeeInr: 800,
    slotVersion: 2,
    version: 1,
    searchText: "asha dr. rao cardiology checkup",
    createdAt: "2026-12-10T09:00:00.000Z",
    updatedAt: "2026-12-10T09:00:00.000Z",
  };

  it("booking builds 7 unique-key operations with a single SCHEDULE_LOCK bump and daily/status increments", () => {
    const ops = appointments.buildBookTransactionOps({
      appointment: sampleAppt,
      expectedSlotVersion: 1,
      expectedScheduleVersion: 1,
    });

    const keys = extractOpKeys(ops);
    expect(keys).toHaveLength(7);
    expect(new Set(keys).size).toBe(7);
    expect(keys.filter((k) => k === "DOCTOR#doc-1::SCHEDULE_LOCK#2026-12-12")).toHaveLength(1);
    expect(keys).toContain("DOCTOR#doc-1::SLOT#2026-12-12#10:00");
    expect(keys).toContain("APPT#appt-1::META");
    expect(keys).toContain("DOCTOR#doc-1::APPT#2026-12-12#appt-1");
    expect(keys).toContain("APPT_STATUS#PENDING::DATE#2026-12-12#appt-1");
    expect(keys).toContain("STATS#DAILY::DATE#2026-12-12");
    expect(keys).toContain("STATS#STATUS::STATUS#PENDING");
  });

  it("confirm/complete builds 6 unique-key operations without touching SCHEDULE_LOCK or STATS#DAILY", () => {
    const ops = appointments.buildTransitionTransactionOps({
      current: sampleAppt,
      nextStatus: "CONFIRMED",
      nowIso: "2026-12-10T09:05:00.000Z",
    });

    const keys = extractOpKeys(ops);
    expect(keys).toHaveLength(6);
    expect(new Set(keys).size).toBe(6);
    expect(keys.some((k) => k.startsWith("STATS#DAILY"))).toBe(false);
    expect(keys.some((k) => k.includes("SCHEDULE_LOCK"))).toBe(false);
    expect(keys).toContain("APPT_STATUS#PENDING::DATE#2026-12-12#appt-1");
    expect(keys).toContain("APPT_STATUS#CONFIRMED::DATE#2026-12-12#appt-1");
    expect(keys).toContain("STATS#STATUS::STATUS#PENDING");
    expect(keys).toContain("STATS#STATUS::STATUS#CONFIRMED");
  });

  it("reject/cancel with slot release builds 8 unique-key operations, one SCHEDULE_LOCK bump, and leaves STATS#DAILY untouched", () => {
    const ops = appointments.buildTransitionTransactionOps({
      current: sampleAppt,
      nextStatus: "CANCELLED",
      nowIso: "2026-12-10T09:10:00.000Z",
      releaseSlot: {
        expectedSlotVersion: 2,
        expectedScheduleVersion: 2,
      },
    });

    const keys = extractOpKeys(ops);
    expect(keys).toHaveLength(8);
    expect(new Set(keys).size).toBe(8);
    expect(keys.filter((k) => k === "DOCTOR#doc-1::SCHEDULE_LOCK#2026-12-12")).toHaveLength(1);
    expect(keys).toContain("DOCTOR#doc-1::SLOT#2026-12-12#10:00");
    expect(keys.some((k) => k.startsWith("STATS#DAILY"))).toBe(false);
  });

  it("rejects no-op self-transitions to prevent duplicate STATS#STATUS keys", () => {
    expect(() =>
      appointments.buildTransitionTransactionOps({
        current: sampleAppt,
        nextStatus: "PENDING",
        nowIso: "2026-12-10T09:10:00.000Z",
      })
    ).toThrow(AppError);
  });
});
