import { describe, expect, it } from "vitest";
import { AppError } from "../../../backend/src/types/common.js";
import {
  clinicIstToUtcEpochSeconds,
  formatUtcEpochAsIstDate,
  parseStrictCalendarDate,
  parseStrictTimeMinutes,
  validateSlotWindow,
} from "../../../backend/src/utils/time.js";

describe("Asia/Kolkata clinic time & slot validation", () => {
  // 2026-12-10 09:00:00 IST == 2026-12-10 03:30:00 UTC
  const nowUtc = Math.floor(Date.UTC(2026, 11, 10, 3, 30, 0) / 1000);

  it("converts Asia/Kolkata (+05:30) date/times to exact UTC epochs", () => {
    expect(clinicIstToUtcEpochSeconds("2026-12-10", "09:00")).toBe(nowUtc);
    expect(formatUtcEpochAsIstDate(nowUtc)).toBe("2026-12-10");
  });

  it("rejects invalid date/time formats and impossible calendar dates", () => {
    expect(() => parseStrictCalendarDate("2026-02-30")).toThrow(AppError);
    expect(() => parseStrictCalendarDate("10-12-2026")).toThrow(AppError);
    expect(() => parseStrictTimeMinutes("24:00")).toThrow(AppError);
    expect(() => parseStrictTimeMinutes("9:00")).toThrow(AppError);
  });

  it("accepts valid future slots within 08:00-20:00 IST and 15-min increments", () => {
    const out = validateSlotWindow({
      date: "2026-12-10",
      startTime: "10:00",
      endTime: "10:30",
      nowEpochSeconds: nowUtc,
    });
    expect(out.durationMinutes).toBe(30);
    expect(out.startMinutes).toBe(600);
    expect(out.endMinutes).toBe(630);
  });

  it("rejects past slots, inverted windows, outside working hours, and invalid durations", () => {
    // Past slot (08:30 IST when now is 09:00 IST)
    expect(() =>
      validateSlotWindow({
        date: "2026-12-10",
        startTime: "08:30",
        endTime: "09:00",
        nowEpochSeconds: nowUtc,
      })
    ).toThrow(/past/i);

    // Inverted or zero duration
    expect(() =>
      validateSlotWindow({
        date: "2026-12-11",
        startTime: "11:00",
        endTime: "10:30",
        nowEpochSeconds: nowUtc,
      })
    ).toThrow(/earlier/i);

    // Outside working hours (07:30 or 20:30 IST)
    expect(() =>
      validateSlotWindow({
        date: "2026-12-11",
        startTime: "07:30",
        endTime: "08:00",
        nowEpochSeconds: nowUtc,
      })
    ).toThrow(/working hours/i);

    expect(() =>
      validateSlotWindow({
        date: "2026-12-11",
        startTime: "19:30",
        endTime: "20:30",
        nowEpochSeconds: nowUtc,
      })
    ).toThrow(/working hours/i);

    // Invalid duration (20 min not multiple of 15, or > 120 min)
    expect(() =>
      validateSlotWindow({
        date: "2026-12-11",
        startTime: "10:00",
        endTime: "10:20",
        nowEpochSeconds: nowUtc,
      })
    ).toThrow(/increments/i);

    expect(() =>
      validateSlotWindow({
        date: "2026-12-11",
        startTime: "10:00",
        endTime: "13:00",
        nowEpochSeconds: nowUtc,
      })
    ).toThrow(/15 and 120/);
  });
});
