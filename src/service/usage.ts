import { and, asc, desc, eq, gt, gte, lt } from "drizzle-orm";
import type { FactoryDb } from "../db/client.js";
import { agentInvocations, decisions, jobs, stageExecutions } from "../db/schema.js";

/**
 * Usage per agent run, stage and job, derived from what is already stored (`agent_invocations` and `stage_executions`).
 * Tokens come from the provider's raw usage object inside `usageJson`, whose shape is provider-defined: every field is read defensively,
 * and a row without (valid) usage counts as a run with no tokens, never as an error. Cost is a LIST-PRICE ESTIMATE, not a charge.
 */
export interface Tokens { input: number; output: number; cacheCreation: number; cacheRead: number; total: number }
export const noTokens = (): Tokens => ({ input: 0, output: 0, cacheCreation: 0, cacheRead: 0, total: 0 });
export interface Usage { runs: number; durationMs: number; tokens: Tokens; estimatedListCostUsd: number }
export const noUsage = (): Usage => ({ runs: 0, durationMs: 0, tokens: noTokens(), estimatedListCostUsd: 0 });

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

function parse(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try { const v = JSON.parse(raw) as unknown; return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
}

/** Token totals of one invocation's usageJson, or null when it carries none (missing, malformed, or a provider that reports no tokens). */
export function tokensOf(usageJson: string | null): Tokens | null {
  const u = parse(usageJson)?.usage;
  if (!u || typeof u !== "object") return null;
  const r = u as Record<string, unknown>;
  const t = { input: num(r.input_tokens), output: num(r.output_tokens), cacheCreation: num(r.cache_creation_input_tokens), cacheRead: num(r.cache_read_input_tokens), total: 0 };
  t.total = t.input + t.output + t.cacheCreation + t.cacheRead;
  return t.total > 0 ? t : null;
}
export const costOf = (usageJson: string | null): number => num(parse(usageJson)?.estimatedListCostUsd);

export function addTokens(a: Tokens, b: Tokens | null): void {
  if (!b) return;
  a.input += b.input; a.output += b.output; a.cacheCreation += b.cacheCreation; a.cacheRead += b.cacheRead; a.total += b.total;
}
export function addRun(a: Usage, run: { durationMs: number | null; usageJson: string | null }): void {
  a.runs++; a.durationMs += run.durationMs ?? 0; addTokens(a.tokens, tokensOf(run.usageJson)); a.estimatedListCostUsd += costOf(run.usageJson);
}
const round = <T extends Usage>(u: T): T => ({ ...u, estimatedListCostUsd: Math.round(u.estimatedListCostUsd * 10_000) / 10_000 });

export interface UsageGroup extends Usage { key: string }
export interface UsageReport { from: number; to: number; totals: Usage; byJob: (UsageGroup & { project: string; jobKey: string })[]; byProject: UsageGroup[]; byModel: UsageGroup[] }

/** Totals of every agent run that started in [from, to), grouped by job, project and model. */
export function usageReport(db: FactoryDb, from: Date, to: Date): UsageReport {
  const rows = db.select({ jobId: agentInvocations.jobId, model: agentInvocations.model, durationMs: agentInvocations.durationMs, usageJson: agentInvocations.usageJson, project: jobs.projectId, jobKey: jobs.externalKey })
    .from(agentInvocations).innerJoin(jobs, eq(jobs.id, agentInvocations.jobId))
    .where(and(gte(agentInvocations.startedAt, from), lt(agentInvocations.startedAt, to))).all();
  const totals = noUsage();
  const byJob = new Map<string, UsageGroup & { project: string; jobKey: string }>(), byProject = new Map<string, UsageGroup>(), byModel = new Map<string, UsageGroup>();
  const bucket = <T extends UsageGroup>(m: Map<string, T>, key: string, make: () => T): T => { let g = m.get(key); if (!g) { g = make(); m.set(key, g); } return g; };
  for (const r of rows) {
    addRun(totals, r);
    addRun(bucket(byJob, r.jobId, () => ({ key: r.jobId, project: r.project, jobKey: r.jobKey, ...noUsage() })), r);
    addRun(bucket(byProject, r.project, () => ({ key: r.project, ...noUsage() })), r);
    addRun(bucket(byModel, r.model ?? "unknown", () => ({ key: r.model ?? "unknown", ...noUsage() })), r);
  }
  const sorted = <T extends UsageGroup>(m: Map<string, T>): T[] => [...m.values()].map(round).sort((a, b) => b.tokens.total - a.tokens.total || b.runs - a.runs || a.key.localeCompare(b.key));
  return { from: from.getTime(), to: to.getTime(), totals: round(totals), byJob: sorted(byJob), byProject: sorted(byProject), byModel: sorted(byModel) };
}

export interface RunUsage { id: number; stageExecutionId: number | null; agent: string; model: string | null; durationMs: number | null; tokens: Tokens | null; estimatedListCostUsd: number; at: number }
export interface StageUsage extends Usage { stageExecutionId: number; stage: string; attempt: number; wallMs: number }
export interface JobUsage { totals: Usage & { wallMs: number }; byStage: StageUsage[]; runs: RunUsage[] }

/** Per stage execution and per agent run for one job. Wall-clock is the stage execution's own start to finish (a still-running one counts to `now`). */
export function jobUsage(db: FactoryDb, jobId: string, now = new Date()): JobUsage {
  const execs = db.select().from(stageExecutions).where(eq(stageExecutions.jobId, jobId)).orderBy(asc(stageExecutions.id)).all();
  const invs = db.select().from(agentInvocations).where(eq(agentInvocations.jobId, jobId)).orderBy(asc(agentInvocations.id)).all();
  const byStage = new Map<number, StageUsage>(execs.map((e) => [e.id, { stageExecutionId: e.id, stage: e.stage, attempt: e.attempt, wallMs: Math.max(0, (e.finishedAt ?? now).getTime() - e.startedAt.getTime()), ...noUsage() }]));
  const totals = { ...noUsage(), wallMs: 0 };
  const runs: RunUsage[] = [];
  for (const i of invs) {
    addRun(totals, i);
    const s = i.stageExecutionId === null ? undefined : byStage.get(i.stageExecutionId);
    if (s) addRun(s, i);
    runs.push({ id: i.id, stageExecutionId: i.stageExecutionId, agent: i.agent, model: i.model, durationMs: i.durationMs, tokens: tokensOf(i.usageJson), estimatedListCostUsd: costOf(i.usageJson), at: i.startedAt.getTime() });
  }
  totals.wallMs = [...byStage.values()].reduce((n, s) => n + s.wallMs, 0);
  return { totals: round(totals), byStage: [...byStage.values()].map(round), runs };
}

/** When a job's limits start counting: its latest `budget.continue`, else its creation. */
export function budgetBaseline(db: FactoryDb, job: { id: string; createdAt: Date }): Date {
  const c = db.select({ at: decisions.createdAt }).from(decisions).where(and(eq(decisions.jobId, job.id), eq(decisions.kind, "budget.continue"))).orderBy(desc(decisions.id)).get();
  return c ? c.at : job.createdAt;
}

/** Usage recorded after `since`: wall-clock seconds (stage executions that started after it) and tokens (agent runs that started after it). */
export function usageSince(db: FactoryDb, jobId: string, since: Date, now = new Date()): { seconds: number; tokens: number } {
  let ms = 0;
  for (const e of db.select({ s: stageExecutions.startedAt, f: stageExecutions.finishedAt }).from(stageExecutions).where(and(eq(stageExecutions.jobId, jobId), gt(stageExecutions.startedAt, since))).all()) ms += Math.max(0, (e.f ?? now).getTime() - e.s.getTime());
  let tokens = 0;
  for (const i of db.select({ u: agentInvocations.usageJson }).from(agentInvocations).where(and(eq(agentInvocations.jobId, jobId), gt(agentInvocations.startedAt, since))).all()) tokens += tokensOf(i.u)?.total ?? 0;
  return { seconds: Math.round(ms / 1000), tokens };
}

export interface JobLimits { maxJobSeconds?: number; maxJobTokens?: number }
export interface BudgetBreach { limit: "time" | "tokens"; allowed: number; reached: number; message: string }
const dur = (s: number) => (s >= 3600 ? `${Math.round((s / 3600) * 10) / 10}h` : s >= 60 ? `${Math.round(s / 60)}m` : `${s}s`);

/** Pure: the first limit the usage has exceeded, or null. Unset limits never trip. */
export function budgetBreach(limits: JobLimits, used: { seconds: number; tokens: number }): BudgetBreach | null {
  if (limits.maxJobSeconds !== undefined && used.seconds > limits.maxJobSeconds) {
    return { limit: "time", allowed: limits.maxJobSeconds, reached: used.seconds, message: `Job exceeded its time limit: ${dur(used.seconds)} of ${dur(limits.maxJobSeconds)} allowed` };
  }
  if (limits.maxJobTokens !== undefined && used.tokens > limits.maxJobTokens) {
    return { limit: "tokens", allowed: limits.maxJobTokens, reached: used.tokens, message: `Job exceeded its token limit: ${used.tokens.toLocaleString("en-US")} of ${limits.maxJobTokens.toLocaleString("en-US")} allowed` };
  }
  return null;
}

/** Project's limit beats the global one per field; unset means none. */
export function resolveLimits(global: JobLimits, project?: JobLimits | null): JobLimits {
  const out: JobLimits = {};
  const s = project?.maxJobSeconds ?? global.maxJobSeconds, t = project?.maxJobTokens ?? global.maxJobTokens;
  if (s !== undefined) out.maxJobSeconds = s;
  if (t !== undefined) out.maxJobTokens = t;
  return out;
}
