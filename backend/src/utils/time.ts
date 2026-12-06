import { AppError } from "../types/common.js";

export const CLINIC_TIMEZONE = "Asia/Kolkata";
export const IST_OFFSET_MINUTES = 330; // +05:30
export const CLINIC_OPEN_MINUTES = 8 * 60; // 08:00 IST
export const CLINIC_CLOSE_MINUTES = 20 * 60; // 20:00 IST
export const MIN_SLOT_DURATION_MINUTES = 15;
export const MAX_SLOT_DURATION_MINUTES = 120;
export const SLOT_DURATION_STEP_MINUTES = 15;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2})$/;

export function parseStrictCalendarDate(dateStr: string): {
  year: number;
  month: number;
  day: number;
} {
  const match = DATE_RE.exec(dateStr);
  if (!match) {
    throw new AppError(400, "BAD_REQUEST", "Date must be in YYYY-MM-DD format");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    throw new AppError(400, "BAD_REQUEST", `Invalid calendar date: ${dateStr}`);
  }
  return { year, month, day };
}

export function parseStrictTimeMinutes(timeStr: string): {
  hours: number;
  minutes: number;
  totalMinutes: number;
} {
  const match = TIME_RE.exec(timeStr);
  if (!match) {
    throw new AppError(400, "BAD_REQUEST", "Time must be in HH:MM 24-hour format");
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    throw new AppError(400, "BAD_REQUEST", `Invalid time value: ${timeStr}`);
  }
  return { hours, minutes, totalMinutes: hours * 60 + minutes };
}

/**
 * Converts a clinic local date/time in Asia/Kolkata (+05:30) to UTC epoch seconds.
 */
export function clinicIstToUtcEpochSeconds(dateStr: string, timeStr: string): number {
  const { year, month, day } = parseStrictCalendarDate(dateStr);
  const { hours, minutes } = parseStrictTimeMinutes(timeStr);
  const utcMsIfUtc = Date.UTC(year, month - 1, day, hours, minutes, 0);
  return Math.floor(utcMsIfUtc / 1000) - IST_OFFSET_MINUTES * 60;
}

export function formatUtcEpochAsIstDate(epochSeconds: number): string {
  const istMs = (epochSeconds + IST_OFFSET_MINUTES * 60) * 1000;
  return new Date(istMs).toISOString().slice(0, 10);
}

/**
 * Shifts a strict YYYY-MM-DD calendar date by deltaDays without local-host timezone drift.
 */
export function shiftIstCalendarDate(dateStr: string, deltaDays: number): string {
  const { year, month, day } = parseStrictCalendarDate(dateStr);
  const utcMs = Date.UTC(year, month - 1, day) + deltaDays * 86_400_000;
  return new Date(utcMs).toISOString().slice(0, 10);
}

export function validateSlotWindow(params: {
  date: string;
  startTime: string;
  endTime: string;
  nowEpochSeconds: number;
}): {
  durationMinutes: number;
  startMinutes: number;
  endMinutes: number;
  slotStartEpochUtc: number;
} {
  parseStrictCalendarDate(params.date);
  const start = parseStrictTimeMinutes(params.startTime);
  const end = parseStrictTimeMinutes(params.endTime);

  if (start.totalMinutes >= end.totalMinutes) {
    throw new AppError(400, "BAD_REQUEST", "startTime must be strictly earlier than endTime");
  }

  if (
    start.totalMinutes < CLINIC_OPEN_MINUTES ||
    end.totalMinutes > CLINIC_CLOSE_MINUTES
  ) {
    throw new AppError(
      400,
      "BAD_REQUEST",
      `Slots must fall within clinic working hours (08:00–20:00 ${CLINIC_TIMEZONE})`
    );
  }

  const durationMinutes = end.totalMinutes - start.totalMinutes;
  if (
    durationMinutes < MIN_SLOT_DURATION_MINUTES ||
    durationMinutes > MAX_SLOT_DURATION_MINUTES ||
    durationMinutes % SLOT_DURATION_STEP_MINUTES !== 0
  ) {
    throw new AppError(
      400,
      "BAD_REQUEST",
      `Slot duration must be between ${MIN_SLOT_DURATION_MINUTES} and ${MAX_SLOT_DURATION_MINUTES} minutes in ${SLOT_DURATION_STEP_MINUTES}-minute increments`
    );
  }

  const slotStartEpochUtc = clinicIstToUtcEpochSeconds(params.date, params.startTime);
  if (slotStartEpochUtc <= params.nowEpochSeconds) {
    throw new AppError(
      400,
      "BAD_REQUEST",
      `Cannot create or modify a slot in the past (${CLINIC_TIMEZONE})`
    );
  }

  return {
    durationMinutes,
    startMinutes: start.totalMinutes,
    endMinutes: end.totalMinutes,
    slotStartEpochUtc,
  };
}
