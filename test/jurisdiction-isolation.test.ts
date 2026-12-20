import { describe, expect, it } from "vitest";
import {
  buildJurisdiction451Response,
  isWarrantCanaryValid,
  sanitizeRequestLog,
} from "../server/middleware/jurisdictionIsolation";

describe("jurisdiction isolation (#874)", () => {
  it("suppresses IP logging for halted tenants", () => {
    const halted = sanitizeRequestLog(
      { tenantId: "t-1", ip: "203.0.113.42", method: "GET", path: "/api/help" },
      { halted: true },
    );
    expect(halted.ip).toBeNull();

    const active = sanitizeRequestLog(
      { tenantId: "t-2", ip: "203.0.113.42", method: "GET", path: "/api/help" },
      { halted: false },
    );
    expect(active.ip).toBe("203.0.113.42");
  });

  it("builds a non-cacheable HTTP 451 response and detects missing warrant canary", () => {
    const res = buildJurisdiction451Response({ halted: true, reason: "Legal hold" });
    expect(res.status).toBe(451);
    expect(res.headers["Cache-Control"]).toContain("no-store");
    expect(res.body.reason).toBe("Legal hold");

    expect(isWarrantCanaryValid("canary-2026", "canary-2026")).toBe(true);
    expect(isWarrantCanaryValid(undefined, "canary-2026")).toBe(false);
  });
});
