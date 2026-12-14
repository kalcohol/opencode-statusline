import { describe, expect, it } from "vitest";
import {
  formatLocalDateTime,
  formatQuantity,
  formatReset,
  formatTokenAmount,
  sanitizeDisplayText
} from "../src/lib/format.js";

describe("formatTokenAmount", () => {
  it("keeps values below 1024 in base units", () => {
    expect(formatTokenAmount(1023)).toBe("1023");
  });

  it("promotes by 1024", () => {
    expect(formatTokenAmount(1536)).toBe("1.5K");
    expect(formatTokenAmount(1024 * 1024)).toBe("1M");
  });
});

describe("formatQuantity", () => {
  it("caps long quota decimals", () => {
    expect(formatQuantity(1234.56789)).toBe("1,234.57");
    expect(formatQuantity(5000)).toBe("5,000");
    expect(formatQuantity(undefined)).toBeUndefined();
  });
});

describe("formatLocalDateTime", () => {
  it("uses fixed-width local date and time fields", () => {
    const date = new Date(2026, 0, 2, 3, 4, 5);

    expect(formatLocalDateTime(date.getTime())).toBe("2026-01-02 03:04:05");
    expect(formatLocalDateTime(9e15)).toBeUndefined();
  });
});

describe("sanitizeDisplayText", () => {
  it("normalizes carriage returns and strips terminal and bidi controls", () => {
    expect(sanitizeDisplayText("first\r\nsecond\rthird\u001b[31m\u009b\u202e")).toBe(
      "first\nsecond\nthird[31m"
    );
  });
});

describe("formatReset", () => {
  it("uses the same fixed-width format for absolute reset timestamps", () => {
    const date = new Date(2026, 0, 2, 3, 4, 5);

    expect(formatReset({ resetAtMs: date.getTime() })).toBe("2026-01-02 03:04:05");
    expect(formatReset({ resetAtMs: 9e15 })).toBeUndefined();
  });

  it("accounts for elapsed time when formatting cached relative resets", () => {
    expect(
      formatReset({ resetAfterMs: 60 * 60 * 1000 }, { generatedAtMs: 1_000, now: 1_000 + 5 * 60 * 1000 })
    ).toBe("in 55m");
    expect(
      formatReset({ resetAfterMs: 60_000 }, { generatedAtMs: 1_000, now: 1_000 + 120_000 })
    ).toBeUndefined();
  });
});
