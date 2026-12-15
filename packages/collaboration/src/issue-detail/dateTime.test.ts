// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";

import {
  dueDateTimeLocalFromSource,
  dueDateTimeLocalToSource,
  isScheduleRangeInvalid,
} from "./dateTime";
import {
  applyIsoToInputValue,
  buildMonthGrid,
  computeSchedulePreset,
  isValidIsoDate,
} from "./ScheduleDateRangePicker";

describe("collaboration due date conversion", () => {
  it("keeps date-only values editable without changing their calendar day", () => {
    expect(dueDateTimeLocalFromSource("2026-09-12")).toBe("2026-09-12T00:00");
  });

  it("preserves an unchanged date-only source value", () => {
    expect(
      dueDateTimeLocalToSource("2026-09-12T00:00", {
        sourceValue: "2026-09-12",
        sourceInputValue: "2026-09-12T00:00",
      }),
    ).toBe("2026-09-12");
  });

  it("converts UTC values to and from the browser local time", () => {
    vi.stubEnv("TZ", "Asia/Shanghai");

    expect(dueDateTimeLocalFromSource("2026-09-12T02:30:00Z")).toBe(
      "2026-09-12T10:30",
    );
    expect(dueDateTimeLocalToSource("2026-09-12T10:30")).toBe(
      "2026-09-12T02:30:00.000Z",
    );

    vi.unstubAllEnvs();
  });

  it("converts an edited local value even when the source was date-only", () => {
    vi.stubEnv("TZ", "Asia/Shanghai");

    expect(
      dueDateTimeLocalToSource("2026-09-12T10:30", {
        sourceValue: "2026-09-12",
        sourceInputValue: "2026-09-12T00:00",
      }),
    ).toBe("2026-09-12T02:30:00.000Z");

    vi.unstubAllEnvs();
  });

  it("compares mixed date-only and datetime-local ranges by timestamp", () => {
    expect(isScheduleRangeInvalid("2026-09-12T00:00", "2026-09-12")).toBe(
      false,
    );
    expect(isScheduleRangeInvalid("2026-09-12T00:01", "2026-09-12")).toBe(true);
    expect(isScheduleRangeInvalid("", "2026-09-12")).toBe(false);
  });

  it("validates ISO calendar dates including leap-year boundaries", () => {
    expect(isValidIsoDate("2024-02-29")).toBe(true);
    expect(isValidIsoDate("2026-02-29")).toBe(false);
    expect(isValidIsoDate("2026-04-31")).toBe(false);
    expect(isValidIsoDate("2026-12-09")).toBe(true);
  });

  it("computes Monday-to-Sunday presets even when today is Sunday", () => {
    const sunday = new Date(2026, 11, 13, 12, 0, 0);
    expect(computeSchedulePreset("this-week", true, "", sunday)).toEqual({
      start: "2026-12-07",
      due: "2026-12-13",
    });
    expect(computeSchedulePreset("next-week", true, "", sunday)).toEqual({
      start: "2026-12-14",
      due: "2026-12-20",
    });
    expect(computeSchedulePreset("today", true, "2026-12-20", sunday)).toEqual({
      start: "",
      due: "2026-12-13",
    });
    expect(applyIsoToInputValue("2026-12-14", "2026-12-10T09:30", "datetime-local")).toBe(
      "2026-12-14T09:30",
    );
  });

  it("builds a fixed 42-cell Monday-first calendar grid", () => {
    const cells = buildMonthGrid(2026, 11);
    expect(cells).toHaveLength(42);
    expect(cells[0]).toEqual({ iso: "2026-11-30", day: 30, inMonth: false });
    expect(cells[1]).toEqual({ iso: "2026-12-01", day: 1, inMonth: true });
    expect(cells[31]).toEqual({ iso: "2026-12-31", day: 31, inMonth: true });
  });
});
