import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { enqueue } from "../src/core/jobs.js";
import { openDb } from "../src/db/client.js";
import { agentInvocations, decisions, jobs, projects } from "../src/db/schema.js";
import { countCommits, csvCell, modelConfigs, normaliseError, outcomeReport, outcomesCsv, parseOutcomeFilters, recordPrCreated, recordPrOutcome } from "../src/service/outcomes.js";
import { GitHubError } from "../src/github/client.js";
import { FakeGitHub } from "./helpers/fake-github.js";

const T0 = Date.UTC(2026, 10, 10, 12, 0, 0);

function setup() {
  const { db } = openDb(":memory:");
  for (const id of ["p1", "p2"]) db.insert(projects).values({ id, configJson: "{}" }).run();
  let n = 0;
  const job = (o: { project?: string; at?: number; status?: typeof jobs.$inferSelect["status"]; stage?: string; error?: string | null } = {}) => {
    const j = enqueue(db, { projectId: o.project ?? "p1", externalId: `e${++n}`, externalKey: `JAM-${n}` }).job;
    db.update(jobs).set({ createdAt: new Date(o.at ?? T0), status: o.status ?? "done", stage: o.stage ?? "MERGING", lastError: o.error ?? null }).where(eq(jobs.id, j.id)).run();
    return j;
  };
  const decide = (jobId: string, kind: string, decision = "x", at = T0) => db.insert(decisions).values({ jobId, kind, decision, actor: "factory", createdAt: new Date(at) }).run();
  const invoke = (jobId: string, agent: string, model: string | null, usage?: object) => db.insert(agentInvocations).values({ jobId, agent, model, usageJson: usage ? JSON.stringify(usage) : null, startedAt: new Date(T0) }).run();
  return { db, job, decide, invoke };
}
const row = (rows: { key: string }[], key: string) => rows.find((r) => r.key === key)!;

describe("merge outcome, recorded from the host's PR state", () => {
  async function closedPr(state: "merged" | "closed", commits: { email?: string; name?: string }[] = []) {
    const s = setup(), gh = new FakeGitHub(), j = s.job();
    const pr = await gh.createPr("o/r", { head: "factory/JAM-1", base: "main", title: "t", body: "b" });
    commits.forEach((c) => gh.addCommit(pr.number, c));
    return { ...s, gh, j, pr, close: async () => { if (state === "merged") gh.humanMerges(pr.number); else gh.humanCloses(pr.number); return recordPrOutcome(s.db, gh, "o/r", j.id, await gh.getPr("o/r", pr.number)); } };
  }
  const kinds = (c: Awaited<ReturnType<typeof closedPr>>) => c.db.select().from(decisions).all().map((d) => d.kind);

  it("records pr.merged when the host says MERGED", async () => {
    const c = await closedPr("merged");
    expect(await c.close()).toBe(true);
    expect(kinds(c)).toContain("pr.merged");
    expect(kinds(c)).not.toContain("pr.closed");
  });
  it("records pr.closed (not pr.merged) when the host says CLOSED, without touching the error text", async () => {
    const c = await closedPr("closed");
    expect(await c.close()).toBe(true);
    expect(kinds(c)).toContain("pr.closed");
    expect(kinds(c)).not.toContain("pr.merged");
    expect(c.db.select().from(jobs).get()!.lastError).toBeNull();
  });
  it("records nothing while the PR is still open", async () => {
    const c = await closedPr("merged");
    expect(await recordPrOutcome(c.db, c.gh, "o/r", c.j.id, await c.gh.getPr("o/r", c.pr.number))).toBe(false);
    expect(c.db.select().from(decisions).all()).toHaveLength(0);
    expect(c.gh.calls).not.toContain("listPrCommits");
  });
  it("counts only non-factory authors as human commits; the commit counts are recorded with the outcome", async () => {
    const c = await closedPr("merged", [{}, {}, { email: "jamie@example.com", name: "Jamie" }, { email: "FACTORY@localhost" }]);
    await c.close();
    const rec = c.db.select().from(decisions).where(eq(decisions.kind, "pr.commits")).get()!;
    expect(JSON.parse(rec.decision)).toEqual({ total: 4, human: 1 }); // the factory email matches case-insensitively
    const t = outcomeReport(c.db).totals;
    expect(t).toMatchObject({ jobsWithCommitData: 1, jobsWithHumanCommits: 1, humanEditRate: 1, humanCommits: 1, totalCommits: 4 });
  });
  it("a factory-only PR has a human-edit rate of 0; a host error leaves it unknown (null) rather than failing", async () => {
    const c = await closedPr("merged", [{}, {}]);
    await c.close();
    expect(outcomeReport(c.db).totals).toMatchObject({ humanEditRate: 0, humanCommits: 0, totalCommits: 2 });
    const d = await closedPr("merged");
    d.gh.failures.push({ method: "listPrCommits", times: 1, error: new GitHubError("boom", true) });
    await d.close();
    expect(d.db.select().from(decisions).all().map((x) => x.kind)).toEqual(["pr.merged"]);
    expect(outcomeReport(d.db).totals).toMatchObject({ merged: 1, jobsWithCommitData: 0, humanEditRate: null });
  });
  it("countCommits", () => {
    expect(countCommits([{ sha: "a", email: "factory@localhost", name: "Software Factory" }, { sha: "b", email: "", name: "x" }])).toEqual({ total: 2, human: 1 });
  });
});

describe("outcomeReport", () => {
  it("merge rate = merged / (merged + closed); open PRs count as neither", () => {
    const s = setup();
    const a = s.job(), b = s.job(), c = s.job(), d = s.job();
    s.decide(a.id, "pr.merged"); s.decide(b.id, "pr.merged"); s.decide(c.id, "pr.closed");
    s.decide(d.id, "pr.created");
    const t = outcomeReport(s.db).totals;
    expect(t).toMatchObject({ jobs: 4, withPr: 1, merged: 2, closedUnmerged: 1 });
    expect(t.mergeRate).toBeCloseTo(2 / 3);
    expect(outcomeReport(setup().db).totals.mergeRate).toBeNull();
  });
  it("the latest outcome wins when a PR was recorded twice", () => {
    const s = setup(), a = s.job();
    s.decide(a.id, "pr.closed"); s.decide(a.id, "pr.merged");
    expect(outcomeReport(s.db).totals).toMatchObject({ merged: 1, closedUnmerged: 0 });
  });
  it("time-to-PR runs from job creation to the first pr.created decision", () => {
    const s = setup(), a = s.job(), b = s.job({ at: T0 + 1000 }), none = s.job();
    s.decide(a.id, "pr.created", "u", T0 + 90_000);
    s.decide(a.id, "pr.created", "u", T0 + 500_000); // a later reuse/re-record does not move it
    s.decide(b.id, "pr.created", "u", T0 + 1000 + 30_000);
    const t = outcomeReport(s.db).totals;
    expect(t.timeToPrSamples).toBe(2);
    expect(t.avgTimeToPrMs).toBe(60_000);
    expect(none.id).toBeTruthy();
  });
  it("recordPrCreated writes the pr.created decision", () => {
    const s = setup(), a = s.job();
    recordPrCreated(s.db, a.id, { url: "https://github.com/o/r/pull/3", number: 3 });
    const r = outcomeReport(s.db).totals;
    expect(r).toMatchObject({ withPr: 1, timeToPrSamples: 1 });
  });
  it("fix cycles come from lifetime remediation decisions, per project and per model config", () => {
    const s = setup();
    const a = s.job({ project: "p1" }), b = s.job({ project: "p1" }), c = s.job({ project: "p2" });
    for (let i = 0; i < 3; i++) s.decide(a.id, "remediation", "CI_VALIDATION -> IMPLEMENTATION");
    s.decide(a.id, "job.retry"); // a retry does not count as a fix cycle, and does not reset the lifetime count
    s.decide(b.id, "remediation");
    s.invoke(a.id, "claude-code", "opus"); s.invoke(b.id, "claude-code", "opus"); s.invoke(c.id, "local-qwen", "qwen3");
    s.invoke(a.id, "claude-code", "opus"); // two invocations in one job count the job once
    const r = outcomeReport(s.db);
    expect(row(r.byProject, "p1")).toMatchObject({ jobs: 2, fixCyclesTotal: 4, avgFixCycles: 2 });
    expect(row(r.byProject, "p2")).toMatchObject({ jobs: 1, fixCyclesTotal: 0, avgFixCycles: 0 });
    expect(row(r.byModelConfig, "claude-code / opus")).toMatchObject({ jobs: 2, fixCyclesTotal: 4, avgFixCycles: 2 });
    expect(row(r.byModelConfig, "local-qwen / qwen3")).toMatchObject({ jobs: 1, fixCyclesTotal: 0 });
    expect(r.totals).toMatchObject({ fixCyclesTotal: 4 });
  });
  it("a model config without a model is keyed by the agent alone, and a job using two configs appears under both", () => {
    const s = setup(), a = s.job();
    s.invoke(a.id, "local-qwen", null); s.invoke(a.id, "claude-code", "sonnet");
    const r = outcomeReport(s.db);
    expect(r.byModelConfig.map((x) => x.key)).toEqual(["claude-code / sonnet", "local-qwen"]);
    expect(modelConfigs(s.db)).toEqual(["claude-code / sonnet", "local-qwen"]);
  });
  it("failure reasons group failed jobs by stage + normalised last error, with counts; other jobs are ignored", () => {
    const s = setup();
    s.job({ status: "failed", stage: "MERGING", error: "The pull request was closed without merging (https://github.com/o/r/pull/1).\nmore detail" });
    s.job({ status: "failed", stage: "MERGING", error: "The pull request was closed without merging (https://github.com/o/r/pull/2)." });
    s.job({ status: "failed", stage: "IMPLEMENTATION", error: "tests failed" });
    s.job({ status: "failed", stage: "IMPLEMENTATION", error: null });
    s.job({ status: "waiting", stage: "IMPLEMENTATION", error: "tests failed" });
    const r = outcomeReport(s.db);
    expect(r.failureReasons).toEqual([
      { stage: "MERGING", reason: "The pull request was closed without merging (<url>).", count: 2 },
      expect.objectContaining({ stage: "IMPLEMENTATION", count: 1 }),
      expect.objectContaining({ stage: "IMPLEMENTATION", count: 1 }),
    ]);
    expect(r.failureReasons.map((x) => x.reason)).toEqual(expect.arrayContaining(["tests failed", "(no error recorded)"]));
    expect(r.totals.failed).toBe(4);
  });
  it("agent failure kinds come from usage_json.failure, per model config; malformed usage is ignored", () => {
    const s = setup(), a = s.job();
    s.invoke(a.id, "claude-code", "opus", { failure: "rate_limited" }); s.invoke(a.id, "claude-code", "opus", { failure: "rate_limited" });
    s.invoke(a.id, "claude-code", "opus", { failure: "auth" }); s.invoke(a.id, "claude-code", "opus", { tokens: 5 });
    s.db.insert(agentInvocations).values({ jobId: a.id, agent: "claude-code", model: "opus", usageJson: "not json" }).run();
    expect(outcomeReport(s.db).agentFailures).toEqual([{ kind: "rate_limited", modelConfig: "claude-code / opus", count: 2 }, { kind: "auth", modelConfig: "claude-code / opus", count: 1 }]);
  });
  it("normaliseError takes the first line, collapses URLs and truncates", () => {
    expect(normaliseError("  \nfirst   line https://x.y/z?q=1 end\nsecond")).toBe("first line <url> end");
    expect(normaliseError("x".repeat(300))).toHaveLength(120);
    expect(normaliseError(null)).toBe("(no error recorded)");
  });
});

describe("filters", () => {
  function data() {
    const s = setup();
    const day = 86_400_000;
    const a = s.job({ project: "p1", at: T0 }), b = s.job({ project: "p1", at: T0 + 5 * day }), c = s.job({ project: "p2", at: T0 + 5 * day });
    s.invoke(a.id, "claude-code", "opus"); s.invoke(b.id, "local-qwen", "qwen3"); s.invoke(c.id, "claude-code", "opus", { failure: "timeout" });
    s.decide(a.id, "pr.merged"); s.decide(b.id, "pr.closed"); s.decide(c.id, "pr.merged");
    return { ...s, a, b, c, day };
  }
  it("filters by project, by model config and by date range, and combines them", () => {
    const s = data();
    expect(outcomeReport(s.db, { project: "p1" }).totals.jobs).toBe(2);
    expect(outcomeReport(s.db, { modelConfig: "claude-code / opus" }).totals.jobs).toBe(2);
    expect(outcomeReport(s.db, { modelConfig: "claude-code / opus" }).agentFailures).toHaveLength(1);
    expect(outcomeReport(s.db, { modelConfig: "local-qwen / qwen3" }).agentFailures).toHaveLength(0);
    expect(outcomeReport(s.db, { project: "p1", modelConfig: "claude-code / opus" }).totals).toMatchObject({ jobs: 1, merged: 1, closedUnmerged: 0 });
    expect(outcomeReport(s.db, { project: "p2", modelConfig: "local-qwen / qwen3" }).totals.jobs).toBe(0);
    expect(outcomeReport(s.db, { project: "p1", from: new Date(T0 + s.day) }).totals).toMatchObject({ jobs: 1, closedUnmerged: 1 });
    expect(outcomeReport(s.db, { project: "p1", modelConfig: "claude-code / opus", from: new Date(T0 + s.day) }).totals.jobs).toBe(0);
  });
  it("date bounds are inclusive on both ends", () => {
    const s = data();
    const at = (n: number) => new Date(T0 + n * s.day);
    expect(outcomeReport(s.db, { from: at(0), to: at(5) }).totals.jobs).toBe(3);
    expect(outcomeReport(s.db, { from: at(5), to: at(5) }).totals.jobs).toBe(2);
    expect(outcomeReport(s.db, { to: at(0) }).totals.jobs).toBe(1);
    expect(outcomeReport(s.db, { from: new Date(T0 + 1) , to: new Date(T0 + 5 * s.day - 1) }).totals.jobs).toBe(0);
  });
  it("parseOutcomeFilters: date-only `to` covers the whole UTC day; malformed or inverted dates are rejected", () => {
    const ok = parseOutcomeFilters({ project: "p1", from: "2026-11-10", to: "2026-11-10" });
    expect(ok).toMatchObject({ ok: true });
    if (ok.ok) { expect(ok.filters.from!.toISOString()).toBe("2026-11-10T00:00:00.000Z"); expect(ok.filters.to!.toISOString()).toBe("2026-11-10T23:59:59.999Z"); }
    expect(parseOutcomeFilters({ from: "2026-11-10T08:30:00Z" })).toMatchObject({ ok: true });
    for (const bad of [{ from: "yesterday" }, { to: "2026-13-01" }, { from: "2026-02-31" }, { to: "11/10/2026" }, { from: "2026-11-11", to: "2026-11-10" }]) expect(parseOutcomeFilters(bad)).toMatchObject({ ok: false });
  });
});

describe("CSV", () => {
  it("quotes commas, quotes and newlines, and neutralises spreadsheet formulas", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(csvCell("a\r\nb")).toBe('"a\r\nb"');
    expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvCell(null)).toBe("");
    expect(csvCell(-3)).toBe("-3");
  });
  it("has a header row and one row per breakdown entry, with failure reasons escaped", () => {
    const s = setup(), a = s.job({ status: "failed", stage: "IMPLEMENTATION", error: 'bad "thing", again' });
    s.invoke(a.id, "claude-code", "opus", { failure: "auth" });
    s.decide(a.id, "pr.merged");
    const lines = outcomesCsv(outcomeReport(s.db)).split("\r\n");
    expect(lines[0]).toMatch(/^section,key,detail,count,jobs,/);
    expect(lines.filter((l) => l.startsWith("total,"))).toHaveLength(1);
    expect(lines.some((l) => l.startsWith("project,p1,"))).toBe(true);
    expect(lines.some((l) => l.startsWith("model_config,claude-code / opus,"))).toBe(true);
    const empty = ",".repeat(15); // 19 columns: the 4 filled ones, then 15 empty
    expect(lines).toContain(`failure_reason,IMPLEMENTATION,"bad ""thing"", again",1${empty}`);
    expect(lines).toContain(`agent_failure,auth,claude-code / opus,1${empty}`);
    expect(lines.at(-1)).toBe("");
  });
});
