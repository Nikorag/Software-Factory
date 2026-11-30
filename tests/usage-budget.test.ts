import { mkdirSync } from "node:fs";
import { join } from "node:path";
import pino from "pino";
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { FactoryConfig, ProjectOverrides, WorkflowsConfig } from "../src/config/schema.js";
import { openDb, type DbHandle } from "../src/db/client.js";
import { AgentRunner } from "../src/agents/runner.js";
import { ModelRouter } from "../src/agents/router.js";
import type { Agent, AgentResult } from "../src/agents/types.js";
import { ModelsConfig } from "../src/config/schema.js";
import { agentInvocations, decisions, jobs, projects, stageExecutions } from "../src/db/schema.js";
import { Engine, type HandlerRegistry } from "../src/core/engine.js";
import { continueJob, enqueue, getJob, JobError } from "../src/core/jobs.js";
import { simulatedHandlers } from "../src/core/simulation.js";
import { usageFile, writeLimits, type ClaudeLimits } from "../src/agents/usage.js";
import { buildServer } from "../src/server/app.js";
import { HealthChecker } from "../src/service/metrics.js";
import { budgetBreach, jobUsage, resolveLimits, tokensOf, usageReport } from "../src/service/usage.js";
import { fixtureConfig } from "./helpers/config.js";
import { tmp } from "./helpers/git-fixture.js";

const NOW = new Date("2026-03-10T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
const usage = (u: Record<string, number>, extra: Record<string, unknown> = {}) => JSON.stringify({ usage: u, estimatedListCostUsd: 0.5, ...extra });

let h: DbHandle;
beforeEach(() => {
  h = openDb(":memory:");
  h.db.insert(projects).values([{ id: "p", configJson: "{}" }, { id: "q", configJson: "{}" }]).run();
});
const addJob = (ext = "e1", project = "p") => {
  const job = enqueue(h.db, { projectId: project, externalId: ext, externalKey: ext.toUpperCase() }).job;
  h.db.update(jobs).set({ createdAt: new Date(Date.now() - 3 * 3_600_000) }).where(eq(jobs.id, job.id)).run(); // created long ago, so every run below counts
  return getJob(h.db, job.id)!;
};
const addRun = (jobId: string, o: { model?: string | null; raw?: string | null; at?: Date; durationMs?: number | null; execId?: number | null } = {}) =>
  h.db.insert(agentInvocations).values({ jobId, agent: "claude-code/implementer", model: o.model === undefined ? "opus" : o.model, usageJson: o.raw === undefined ? null : o.raw, startedAt: o.at ?? new Date(), durationMs: o.durationMs ?? null, stageExecutionId: o.execId ?? null }).run();

describe("usage aggregation", () => {
  it("sums tokens defensively: missing, malformed and odd shapes count as no tokens", () => {
    expect(tokensOf(usage({ input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 3, cache_read_input_tokens: 2 }))).toEqual({ input: 10, output: 5, cacheCreation: 3, cacheRead: 2, total: 20 });
    for (const raw of [null, "", "not json", "[]", "{}", JSON.stringify({ usage: "x" }), JSON.stringify({ usage: { input_tokens: "7", output_tokens: -1 } })]) expect(tokensOf(raw)).toBeNull();
  });

  it("groups by job, project and model over [from, to), ignoring rows outside the range and rows without usage", () => {
    const a = addJob("a", "p"), b = addJob("b", "q");
    addRun(a.id, { raw: usage({ input_tokens: 100, output_tokens: 50 }), at: hoursAgo(2), durationMs: 4000 });
    addRun(a.id, { raw: usage({ input_tokens: 10, cache_read_input_tokens: 90 }), at: hoursAgo(1), durationMs: 1000, model: "haiku" });
    addRun(b.id, { raw: usage({ output_tokens: 7 }), at: hoursAgo(1), model: "haiku" });
    addRun(b.id, { raw: "not json", at: hoursAgo(1) });
    addRun(b.id, { raw: null, at: hoursAgo(1), model: null });
    addRun(a.id, { raw: usage({ input_tokens: 9999 }), at: hoursAgo(30) }); // before the range
    addRun(a.id, { raw: usage({ input_tokens: 9999 }), at: hoursAgo(-5) }); // after it
    const r = usageReport(h.db, hoursAgo(24), NOW);
    expect(r.totals).toMatchObject({ runs: 5, durationMs: 5000 });
    expect(r.totals.tokens.total).toBe(257);
    expect(r.byProject.map((g) => [g.key, g.runs, g.tokens.total])).toEqual([["p", 2, 250], ["q", 3, 7]]);
    expect(r.byModel.map((g) => [g.key, g.runs, g.tokens.total])).toEqual([["opus", 2, 150], ["haiku", 2, 107], ["unknown", 1, 0]]);
    expect(r.byJob.find((g) => g.key === a.id)).toMatchObject({ project: "p", jobKey: "A", runs: 2 });
    expect(r.byJob).toHaveLength(2);
  });

  it("reports per stage execution and per run for one job, linked by stage execution", () => {
    const j = addJob();
    const e1 = h.db.insert(stageExecutions).values({ jobId: j.id, stage: "IMPLEMENTATION", attempt: 1, outcome: "succeeded", idempotencyKey: "k1", startedAt: hoursAgo(2), finishedAt: new Date(hoursAgo(2).getTime() + 600_000) }).returning({ id: stageExecutions.id }).get().id;
    addRun(j.id, { raw: usage({ input_tokens: 40, output_tokens: 10 }), execId: e1, at: hoursAgo(2), durationMs: 3000 });
    addRun(j.id, { raw: null, execId: e1, at: hoursAgo(2) });
    const u = jobUsage(h.db, j.id, NOW);
    expect(u.byStage).toHaveLength(1);
    expect(u.byStage[0]).toMatchObject({ stage: "IMPLEMENTATION", wallMs: 600_000, runs: 2, durationMs: 3000 });
    expect(u.byStage[0]!.tokens.total).toBe(50);
    expect(u.runs.map((r) => [r.stageExecutionId, r.tokens?.total ?? null])).toEqual([[e1, 50], [e1, null]]);
    expect(u.totals.wallMs).toBe(600_000);
  });
});

describe("limit configuration", () => {
  it("accepts optional per-job limits globally and per project, and rejects nonsense", () => {
    expect(FactoryConfig.parse({}).maxJobSeconds).toBeUndefined();
    expect(FactoryConfig.parse({ maxJobSeconds: 1800, maxJobTokens: 2_000_000 })).toMatchObject({ maxJobSeconds: 1800, maxJobTokens: 2_000_000 });
    expect(ProjectOverrides.parse({ maxJobSeconds: 600, maxJobTokens: 5000 })).toEqual({ maxJobSeconds: 600, maxJobTokens: 5000 });
    for (const bad of [{ maxJobSeconds: 0 }, { maxJobSeconds: 1.5 }, { maxJobSeconds: -1 }, { maxJobTokens: 0 }, { maxJobTokens: "lots" }]) {
      expect(() => FactoryConfig.parse(bad)).toThrow();
      expect(() => ProjectOverrides.parse(bad)).toThrow();
    }
  });
  it("project values beat global ones per field; unset means no limit", () => {
    expect(resolveLimits({})).toEqual({});
    expect(resolveLimits({ maxJobSeconds: 100, maxJobTokens: 1000 }, undefined)).toEqual({ maxJobSeconds: 100, maxJobTokens: 1000 });
    expect(resolveLimits({ maxJobSeconds: 100, maxJobTokens: 1000 }, { maxJobSeconds: 50 })).toEqual({ maxJobSeconds: 50, maxJobTokens: 1000 });
    expect(resolveLimits({}, { maxJobTokens: 9 })).toEqual({ maxJobTokens: 9 });
  });
  it("budgetBreach names the limit and the value reached", () => {
    expect(budgetBreach({}, { seconds: 1e9, tokens: 1e9 })).toBeNull();
    expect(budgetBreach({ maxJobSeconds: 1800 }, { seconds: 1800, tokens: 0 })).toBeNull();
    expect(budgetBreach({ maxJobSeconds: 1800 }, { seconds: 2520, tokens: 0 })?.message).toBe("Job exceeded its time limit: 42m of 30m allowed");
    expect(budgetBreach({ maxJobTokens: 1000 }, { seconds: 0, tokens: 1500 })).toMatchObject({ limit: "tokens", allowed: 1000, reached: 1500 });
  });
});

const cfg = (over: Record<string, unknown> = {}, projectOverrides?: Record<string, unknown>) => ({
  factory: FactoryConfig.parse({ workflow: { planning_mode: "speckit" }, ...over }),
  workflows: WorkflowsConfig.parse({ defaults: { timeoutSeconds: 5, maxRetries: 2 } }),
  ...(projectOverrides ? { projects: { projects: [{ id: "p", overrides: projectOverrides }] } as never } : {}),
});
const engine = (handlers: HandlerRegistry, config = cfg(), extra = {}) =>
  new Engine({ db: h.db, logger: pino({ level: "silent" }), config, handlers, backoffBaseMs: 0, heartbeatMs: 10, abortSettleMs: 50, ...extra });
const decisionsOf = (id: string) => h.db.select().from(decisions).where(eq(decisions.jobId, id)).all();

describe("engine enforcement", () => {
  it("holds a job that exceeded its token limit as NEEDS_ATTENTION, and starts no further run", async () => {
    const job = addJob();
    const ran: string[] = [];
    const handlers: HandlerRegistry = { ...simulatedHandlers(), DISCOVERED: async (ctx) => { ran.push("DISCOVERED"); addRun(ctx.job.id, { raw: usage({ input_tokens: 4000, output_tokens: 1000 }), execId: ctx.executionId }); return { kind: "ok" }; }, ELIGIBILITY_CHECK: async () => { ran.push("ELIGIBILITY_CHECK"); return { kind: "ok" }; } };
    await engine(handlers, cfg({ maxJobTokens: 3000 })).tick();
    const j = getJob(h.db, job.id)!;
    expect(ran).toEqual(["DISCOVERED"]);
    expect(j).toMatchObject({ stage: "NEEDS_ATTENTION", status: "waiting", heldFromStage: "ELIGIBILITY_CHECK" });
    expect(j.lastError).toContain("Job exceeded its token limit: 5,000 of 3,000 allowed");
    expect(decisionsOf(job.id).find((d) => d.kind === "budget.exceeded")).toMatchObject({ decision: "tokens limit 3000 tokens, reached 5000 tokens", actor: "factory" });
  });

  it("holds a job that exceeded its time limit before running its next stage; a project limit beats the global one", async () => {
    const job = addJob();
    h.db.insert(stageExecutions).values({ jobId: job.id, stage: "DISCOVERED", attempt: 1, outcome: "succeeded", idempotencyKey: "seed", startedAt: new Date(Date.now() - 2 * 3_600_000), finishedAt: new Date(Date.now() - 30 * 60_000) }).run(); // 90 minutes
    let ran = 0;
    const handlers: HandlerRegistry = { ...simulatedHandlers(), DISCOVERED: async () => { ran++; return { kind: "ok" }; } };
    await engine(handlers, cfg({ maxJobSeconds: 86_400 }, { maxJobSeconds: 3600 })).tick(); // global is a day, the project allows an hour
    expect(ran).toBe(0);
    expect(getJob(h.db, job.id)).toMatchObject({ stage: "NEEDS_ATTENTION", heldFromStage: "DISCOVERED" });
    expect(getJob(h.db, job.id)!.lastError).toContain("Job exceeded its time limit: 1.5h of 1h allowed");
    expect(decisionsOf(job.id).map((d) => d.kind)).toContain("budget.exceeded");
  });

  it("does nothing when no limit is set", async () => {
    const job = addJob();
    addRun(job.id, { raw: usage({ input_tokens: 9e9 }) });
    await engine(simulatedHandlers()).tick();
    expect(getJob(h.db, job.id)!.stage).toBe("COMPLETED");
  });
});

describe("enforcement inside a stage", () => {
  it("a stage that makes two agent runs starts no second run once the first pushed usage over the limit, and the job is held for the budget", async () => {
    const job = addJob();
    const route = { provider: "anthropic" as const, model: "default" };
    const started: string[] = [];
    const agent: Agent = { provider: "anthropic", async run(): Promise<AgentResult> { started.push("run"); return { ok: true, text: "x", denials: [], exitCode: 0, durationMs: 1, usage: { input_tokens: 5000 } }; } };
    const router = new ModelRouter(ModelsConfig.parse({ routes: { classification: route, specification: route, implementation: route, independent_review: route, final_review: route } }), { anthropic: agent, local: agent });
    const ref: { e?: Engine } = {};
    const runner = new AgentRunner({ db: h.db, router, logDir: tmp(), protectedPaths: [], budgetStop: (id) => ref.e?.budgetStop(id) ?? null });
    const handlers: HandlerRegistry = { ...simulatedHandlers(), DISCOVERED: async (ctx) => {
      const step = { jobId: ctx.job.id, executionId: ctx.executionId, task: "classification" as const, role: "classifier" as const, prompt: "p", cwd: tmp(), timeoutMs: 1000 };
      await runner.run(step);
      const second = await runner.run(step);
      return second.ok ? { kind: "ok" } : { kind: "retry", reason: second.error ?? "failed" };
    } };
    ref.e = engine(handlers, cfg({ maxJobTokens: 3000 }));
    await ref.e.tick();
    expect(started).toHaveLength(1);
    expect(getJob(h.db, job.id)).toMatchObject({ stage: "NEEDS_ATTENTION", heldFromStage: "DISCOVERED", stageAttempts: 0 });
    expect(getJob(h.db, job.id)!.lastError).toContain("Job exceeded its token limit");
    expect(decisionsOf(job.id).map((d) => d.kind)).toContain("budget.exceeded");
    expect(h.db.select().from(agentInvocations).all()).toHaveLength(1);
  });
});

describe("continue", () => {
  it("resumes at the held stage, records budget.continue, and counts only later usage so it does not re-trip at once", async () => {
    const job = addJob();
    const ran: string[] = [];
    const handlers: HandlerRegistry = { ...simulatedHandlers(), DISCOVERED: async (ctx) => { addRun(ctx.job.id, { raw: usage({ input_tokens: 5000 }), execId: ctx.executionId }); return { kind: "ok" }; },
      ELIGIBILITY_CHECK: async () => { ran.push("ELIGIBILITY_CHECK"); return { kind: "ok" }; } };
    const e = engine(handlers, cfg({ maxJobTokens: 3000 }));
    await e.tick();
    expect(getJob(h.db, job.id)).toMatchObject({ stage: "NEEDS_ATTENTION", heldFromStage: "ELIGIBILITY_CHECK" });

    const c = continueJob(h.db, job.id, "tester");
    expect(c).toMatchObject({ stage: "ELIGIBILITY_CHECK", status: "queued", heldFromStage: null, lastError: null });
    expect(decisionsOf(job.id).find((d) => d.kind === "budget.continue")).toMatchObject({ actor: "tester", decision: "resume at ELIGIBILITY_CHECK" });
    await e.tick(); // the 5000 tokens from before the continue no longer count
    expect(ran).toEqual(["ELIGIBILITY_CHECK"]);
    expect(getJob(h.db, job.id)!.stage).toBe("COMPLETED");
  });

  it("still trips again on usage recorded after the continue", async () => {
    const job = addJob();
    const handlers: HandlerRegistry = { ...simulatedHandlers(), DISCOVERED: async (ctx) => { addRun(ctx.job.id, { raw: usage({ input_tokens: 5000 }) }); return { kind: "ok" }; },
      ELIGIBILITY_CHECK: async (ctx) => { addRun(ctx.job.id, { raw: usage({ input_tokens: 4000 }), at: new Date(Date.now() + 50) }); return { kind: "ok" }; } };
    const e = engine(handlers, cfg({ maxJobTokens: 3000 }));
    await e.tick();
    continueJob(h.db, job.id, "tester");
    await e.tick();
    expect(getJob(h.db, job.id)).toMatchObject({ stage: "NEEDS_ATTENTION", heldFromStage: "REQUIREMENTS_ANALYSIS" });
    expect(decisionsOf(job.id).filter((d) => d.kind === "budget.exceeded")).toHaveLength(2);
  });

  it("refuses a job that is not held for a usage limit", () => {
    const job = addJob();
    expect(() => continueJob(h.db, job.id, "t")).toThrow(JobError);
    h.db.update(jobs).set({ stage: "NEEDS_ATTENTION", status: "waiting", heldFromStage: "IMPLEMENTATION", lastError: "Waiting for your approval: x" }).where(eq(jobs.id, job.id)).run();
    expect(() => continueJob(h.db, job.id, "t")).toThrow(/not held for a usage limit/);
  });
});

const exhausted = (resetsAt: number): ClaudeLimits => ({ fiveHour: { utilization: 1, resetsAt, status: "rejected" }, sevenDay: null, status: "rejected", capturedAt: Date.now() });

describe("rate-limit pause", () => {
  it("a rate_limited run is recorded as a pause with its reset time, with retry accounting unchanged", async () => {
    const job = addJob();
    const reset = Date.now() + 3_600_000;
    let limits: ClaudeLimits | null = null;
    const handlers: HandlerRegistry = { ...simulatedHandlers(), DISCOVERED: async (ctx) => { addRun(ctx.job.id, { raw: JSON.stringify({ failure: "rate_limited" }), execId: ctx.executionId }); limits = exhausted(reset); return { kind: "retry", reason: "rate limited" }; } };
    await engine(handlers, cfg(), { claudeLimits: () => limits }).tick();
    const j = getJob(h.db, job.id)!;
    expect(j).toMatchObject({ status: "queued", stage: "DISCOVERED", stageAttempts: 1 }); // the ordinary retry path
    const p = decisionsOf(job.id).find((d) => d.kind === "rate_limit.pause")!;
    expect(JSON.parse(p.rationale!)).toMatchObject({ resetsAt: reset, window: "fiveHour" });
  });

  it("does not label a timeout, or a job that ends FAILED, as a plan-limit pause because of an earlier rate-limited run", async () => {
    const job = addJob();
    addRun(job.id, { raw: JSON.stringify({ failure: "rate_limited" }) }); // an old run of this job
    const hang: HandlerRegistry = { ...simulatedHandlers(), DISCOVERED: () => new Promise(() => {}) };
    await engine(hang, { ...cfg(), workflows: WorkflowsConfig.parse({ defaults: { timeoutSeconds: 1, maxRetries: 0 } }) }).tick();
    expect(getJob(h.db, job.id)!.stage).toBe("FAILED");
    expect(decisionsOf(job.id).map((d) => d.kind)).not.toContain("rate_limit.pause");
    const other = addJob("b");
    const failing: HandlerRegistry = { ...simulatedHandlers(), DISCOVERED: async (ctx) => { addRun(ctx.job.id, { raw: JSON.stringify({ failure: "rate_limited" }), execId: ctx.executionId }); return { kind: "retry", reason: "rl" }; } };
    await engine(failing, { ...cfg(), workflows: WorkflowsConfig.parse({ defaults: { timeoutSeconds: 5, maxRetries: 0 } }) }).tick();
    expect(getJob(h.db, other.id)!.stage).toBe("FAILED");
    expect(decisionsOf(other.id).map((d) => d.kind)).not.toContain("rate_limit.pause"); // failed, not paused
  });

  it("a retry from a stage that ran no agent is not labelled a pause because of an earlier rate-limited run of the job", async () => {
    const job = addJob();
    const earlierExec = h.db.insert(stageExecutions).values({ jobId: job.id, stage: "DISCOVERED", attempt: 1, outcome: "failed", idempotencyKey: "earlier" }).returning({ id: stageExecutions.id }).get().id;
    addRun(job.id, { raw: JSON.stringify({ failure: "rate_limited" }), execId: earlierExec });
    addRun(job.id, { raw: JSON.stringify({ failure: "rate_limited" }) }); // and one linked to no stage at all
    const handlers: HandlerRegistry = { ...simulatedHandlers(), DISCOVERED: async () => ({ kind: "retry", reason: "flaky git" }) };
    await engine(handlers).tick(); // plan gate open, so the job runs; the only rate-limited runs are older ones
    expect(getJob(h.db, job.id)).toMatchObject({ status: "queued", stage: "DISCOVERED", stageAttempts: 1 });
    expect(decisionsOf(job.id).map((d) => d.kind)).not.toContain("rate_limit.pause");
  });

  it("while the plan gate is closed nothing starts and nothing is written: the job API reports the pause", () => {
    const job = addJob();
    const e = engine(simulatedHandlers(), cfg(), { claudeLimits: () => exhausted(Date.now() + 3_600_000) });
    expect(e.start()).toBe(0);
    expect(decisionsOf(job.id)).toEqual([]);
    expect(getJob(h.db, job.id)!.stage).toBe("DISCOVERED");
  });
});

const TOKEN = "t".repeat(64);
const HOST = { host: "127.0.0.1:4780" };
function api() {
  const dataDir = tmp();
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  const app = buildServer({ db: h.db, logger: pino({ level: "silent" }), config: fixtureConfig(), dataDir, port: 4780, controlToken: TOKEN, health: new HealthChecker({ sandboxAvailable: () => true }) });
  const get = (url: string) => app.inject({ method: "GET", url, headers: HOST, remoteAddress: "127.0.0.1" });
  const post = (url: string, auth = true) => app.inject({ method: "POST", url, headers: auth ? { ...HOST, authorization: `Bearer ${TOKEN}` } : HOST, remoteAddress: "127.0.0.1", payload: {} });
  return { app, dataDir, get, post };
}

describe("usage API", () => {
  it("GET /api/usage defaults to the last 7 days, filters by from/to, and rejects bad dates", async () => {
    const { get } = api();
    const j = addJob("a");
    addRun(j.id, { raw: usage({ input_tokens: 10 }), at: new Date(Date.now() - 86_400_000) });
    addRun(j.id, { raw: usage({ input_tokens: 99 }), at: new Date(Date.now() - 10 * 86_400_000) });
    addRun(j.id, { raw: "garbage" });
    const r = (await get("/api/usage")).json();
    expect(r.totals).toMatchObject({ runs: 2 });
    expect(r.byModel[0]).toMatchObject({ key: "opus", runs: 2 });
    expect(r.byProject[0]).toMatchObject({ key: "p" });
    const wide = (await get(`/api/usage?from=${new Date(Date.now() - 30 * 86_400_000).toISOString()}`)).json();
    expect(wide.totals.runs).toBe(3);
    expect((await get("/api/usage?from=nope")).statusCode).toBe(400);
    expect((await get(`/api/usage?from=${Date.now()}&to=${Date.now() - 1000}`)).statusCode).toBe(400);
  });

  it("GET /api/jobs/:id includes per-stage and per-run usage and the budget in force", async () => {
    const { get } = api();
    const j = addJob("a");
    addRun(j.id, { raw: usage({ input_tokens: 10, output_tokens: 5 }) });
    const d = (await get(`/api/jobs/${j.id}`)).json();
    expect(d.usage.totals.tokens.total).toBe(15);
    expect(d.usage.runs).toHaveLength(1);
    expect(d.budget).toMatchObject({ limits: {}, used: { tokens: 15 } });
    expect(d.job.pause).toBeNull();
  });
});

describe("continue route", () => {
  it("needs the token, resumes a budget hold, and 409s otherwise", async () => {
    const { post, get } = api();
    const j = addJob("a");
    h.db.update(jobs).set({ stage: "NEEDS_ATTENTION", status: "waiting", heldFromStage: "IMPLEMENTATION", lastError: "Job exceeded its time limit: 42m of 30m allowed. Continue to let it run on." }).where(eq(jobs.id, j.id)).run();
    expect(((await get(`/api/jobs/${j.id}`)).json()).job.budgetHold).toBe(true);
    expect((await post(`/api/jobs/${j.id}/continue`, false)).statusCode).toBe(401);
    expect(getJob(h.db, j.id)!.stage).toBe("NEEDS_ATTENTION");
    const r = await post(`/api/jobs/${j.id}/continue`);
    expect(r.statusCode).toBe(200);
    expect(r.json().job).toMatchObject({ stage: "IMPLEMENTATION", status: "queued", budgetHold: false });
    expect(decisionsOf(j.id).map((d) => d.kind)).toContain("budget.continue");
    expect((await post(`/api/jobs/${j.id}/continue`)).statusCode).toBe(409); // no longer held
  });
});

describe("rate-limit pause in the job API", () => {
  it("shows a queued job as paused on the plan limit (with reset time) while the gate is closed, and as an ordinary queued job after", async () => {
    const { get, dataDir } = api();
    const j = addJob("a");
    expect((await get(`/api/jobs/${j.id}`)).json().job.pause).toBeNull();
    const reset = Date.now() + 3_600_000;
    writeLimits(usageFile(dataDir), exhausted(reset));
    const paused = (await get(`/api/jobs/${j.id}`)).json().job;
    expect(paused).toMatchObject({ status: "queued", pause: { reason: "plan_limit", resetsAt: reset, window: "fiveHour" } });
    expect((await get("/api/jobs")).json().jobs[0].pause).toMatchObject({ reason: "plan_limit" });
    writeLimits(usageFile(dataDir), exhausted(Date.now() - 1000)); // the reset has passed
    expect((await get(`/api/jobs/${j.id}`)).json().job.pause).toBeNull();
  });

  it("a recorded pause shows until its reset, is not a failure, and leaves recentAgentFailures unchanged", async () => {
    const { get } = api();
    const j = addJob("a");
    addRun(j.id, { raw: JSON.stringify({ failure: "rate_limited" }) });
    const before = (await get("/api/overview")).json().counts.recentAgentFailures;
    const reset = Date.now() + 600_000;
    h.db.insert(decisions).values({ jobId: j.id, kind: "rate_limit.pause", decision: "paused", rationale: JSON.stringify({ resetsAt: reset, window: "fiveHour" }), actor: "factory" }).run();
    const job = (await get(`/api/jobs/${j.id}`)).json().job;
    expect(job.pause).toMatchObject({ reason: "plan_limit", resetsAt: reset });
    expect(job.status).not.toBe("failed");
    expect((await get("/api/overview")).json().counts.recentAgentFailures).toEqual(before);
    expect(before).toMatchObject({ rateLimited: 1, total: 1 });
  });
});
