import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { JobUsagePanel, UsageReportView } from "@/components/UsagePanel";
import { statusOf } from "@/components/job/JobHero";
import type { Job, JobUsage, UsageGroup, UsageReport } from "@/lib/types";

afterEach(cleanup);
const tokens = (total: number) => ({ input: total, output: 0, cacheCreation: 0, cacheRead: 0, total });
const group = (key: string, runs: number, total: number, cost: number): UsageGroup => ({ key, runs, durationMs: runs * 60_000, tokens: tokens(total), estimatedListCostUsd: cost });

describe("UsageReportView", () => {
  it("renders totals, by-model and by-project rows, and says cost is an estimate", () => {
    const report: UsageReport = { from: 0, to: 1, totals: group("", 5, 257_000, 1.25), byJob: [], byModel: [group("opus", 3, 200_000, 1), group("haiku", 2, 57_000, 0.25)], byProject: [group("alpha", 4, 250_000, 1.2), group("beta", 1, 7000, 0.05)] };
    render(<UsageReportView report={report} />);
    expect(screen.getByTestId("usage-totals").textContent).toContain("257.0k tokens");
    expect(screen.getByTestId("usage-totals").textContent).toContain("5 agent runs");
    const model = within(screen.getByLabelText("By model"));
    expect(model.getByText("opus")).toBeTruthy();
    expect(model.getByText("200.0k")).toBeTruthy();
    expect(within(screen.getByLabelText("By project")).getByText("alpha")).toBeTruthy();
    expect(screen.getByText(/not a charge/)).toBeTruthy();
  });
  it("says so when a range has no runs", () => {
    render(<UsageReportView report={{ from: 0, to: 1, totals: group("", 0, 0, 0), byJob: [], byModel: [], byProject: [] }} />);
    expect(screen.getAllByText("No agent runs in this range.").length).toBe(2);
  });
});

describe("JobUsagePanel", () => {
  it("shows per-stage and per-run rows, a dash for a run with no usage, and the limits in force", () => {
    const usage: JobUsage = {
      totals: { ...group("", 2, 15_000, 0.5), wallMs: 120_000 },
      byStage: [{ ...group("", 2, 15_000, 0.5), stageExecutionId: 1, stage: "IMPLEMENTATION", attempt: 2, wallMs: 120_000 }],
      runs: [{ id: 1, stageExecutionId: 1, agent: "claude-code/implementer", model: "opus", durationMs: 5000, tokens: tokens(15_000), estimatedListCostUsd: 0.5, at: 0 }, { id: 2, stageExecutionId: 1, agent: "local/reviewer", model: null, durationMs: null, tokens: null, estimatedListCostUsd: 0, at: 0 }],
    };
    render(<JobUsagePanel usage={usage} budget={{ limits: { maxJobTokens: 100_000 }, used: { seconds: 60, tokens: 15_000 } }} />);
    expect(within(screen.getByLabelText("Usage by stage")).getByText(/attempt 2/)).toBeTruthy();
    const runs = within(screen.getByLabelText("Usage by agent run"));
    expect(runs.getByText("opus")).toBeTruthy();
    expect(runs.getByText("15.0k")).toBeTruthy();
    expect(runs.getAllByText("—").length).toBeGreaterThan(0);
    expect(screen.getByText(/tokens 15.0k of 100.0k/)).toBeTruthy();
  });
});

describe("pause label", () => {
  const job = { id: "1", status: "queued", stage: "IMPLEMENTATION" } as Job;
  it("reads as a plan-limit pause, not a failure", () => {
    const s = statusOf({ ...job, pause: { reason: "plan_limit", resetsAt: Date.UTC(2026, 0, 1, 12), window: "fiveHour" } });
    expect(s.word).toMatch(/^Paused: plan limit, resets at /);
    expect(s.tone).toBe("wait");
    expect(statusOf(job).word).toBe("Queued");
  });
});
