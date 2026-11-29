import { describe, expect, it } from "vitest";
import { metricsCsvUrl, metricsQuery, NO_FILTER, pct } from "@/lib/metrics";

const none = { project: NO_FILTER, modelConfig: NO_FILTER, from: "", to: "" };

describe("metrics filter wiring", () => {
  it("sends only the filters that are set", () => {
    expect(metricsQuery(none)).toBe("");
    expect(metricsQuery({ project: "p1", modelConfig: NO_FILTER, from: "2026-11-01", to: "" })).toBe("?project=p1&from=2026-11-01");
  });
  it("encodes the model config (agent / model) and keeps every filter in the CSV link", () => {
    const url = metricsCsvUrl({ project: "p 1", modelConfig: "claude-code / opus", from: "2026-11-01", to: "2026-11-30" });
    expect(url).toBe("/api/metrics.csv?project=p+1&modelConfig=claude-code+%2F+opus&from=2026-11-01&to=2026-11-30");
    expect(metricsCsvUrl(none)).toBe("/api/metrics.csv");
  });
  it("formats rates, with n/a when there is nothing to divide", () => {
    expect(pct(0.666)).toBe("67%");
    expect(pct(0)).toBe("0%");
    expect(pct(null)).toBe("n/a");
  });
});
