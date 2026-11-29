import { describe, expect, it } from "vitest";
import { addDays, dateInZone, LocalTimeError, zonedToUtc } from "@/lib/time";

describe("time zone conversion (Europe/Berlin)", () => {
  it("converts winter and summer wall-clock times", () => {
    expect(zonedToUtc("2026-01-15", "09:00", "Europe/Berlin").toISOString()).toBe("2026-01-15T08:00:00.000Z");
    expect(zonedToUtc("2026-07-15", "09:00", "Europe/Berlin").toISOString()).toBe("2026-07-15T07:00:00.000Z");
  });
  it("rejects a non-existent time in the spring-forward gap", () => {
    expect(() => zonedToUtc("2026-03-29", "02:30", "Europe/Berlin")).toThrow(LocalTimeError);
  });
  it("resolves an ambiguous fall-back time to the earlier instant", () => {
    expect(zonedToUtc("2026-10-25", "02:30", "Europe/Berlin").toISOString()).toBe("2026-10-25T00:30:00.000Z");
  });
  it("derives local calendar dates around midnight", () => {
    expect(dateInZone(new Date("2026-06-30T22:30:00Z"), "Europe/Berlin")).toBe("2026-07-01");
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
  });
  it("rejects malformed input", () => {
    expect(() => zonedToUtc("2026-13-01", "10:00", "Europe/Berlin")).toThrow();
    expect(() => zonedToUtc("2026-01-01", "25:00", "Europe/Berlin")).toThrow();
  });
});
