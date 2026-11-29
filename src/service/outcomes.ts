import { and, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { fixCycleHistory } from "../core/fix-cycles.js";
import { FACTORY_AUTHOR } from "../core/identity.js";
import type { FactoryDb } from "../db/client.js";
import { agentInvocations, decisions, jobs } from "../db/schema.js";
import type { GitHubClient, PrCommit, PrInfo } from "../github/client.js";

/*
 * Outcome metrics. Everything is derived from durable records, never from error text or live host calls:
 *   pr.created  decision, recorded when the factory raises the PR           -> time-to-PR (job.createdAt -> decision time)
 *   pr.merged / pr.closed decisions, recorded from the host's PR state       -> merge rate
 *   pr.commits  decision {"total","human"}, recorded when the PR closes      -> human-edit rate
 *   remediation decisions (fixCycleHistory)                                  -> fix cycles
 *   failed jobs (stage + lastError) and agent_invocations.usage_json.failure -> failure reasons
 * A job with no record for a metric is left out of that metric (never counted as zero).
 */

/** Records that the factory raised the PR. Time-to-PR is measured to this decision. */
export function recordPrCreated(db: Pick<FactoryDb, "insert">, jobId: string, pr: Pick<PrInfo, "url" | "number">): void {
  db.insert(decisions).values({ jobId, kind: "pr.created", decision: pr.url, rationale: `pull request #${pr.number} raised`, actor: "factory" }).run();
}

/** Commits on the branch not authored by the factory identity (matched on author email, case-insensitively). */
export function countCommits(commits: PrCommit[]): { total: number; human: number } {
  return { total: commits.length, human: commits.filter((c) => c.email.trim().toLowerCase() !== FACTORY_AUTHOR.email).length };
}

/**
 * Persists a closed PR's outcome from the state the host reported: `pr.merged` for MERGED, `pr.closed` (closed without merging) for CLOSED.
 * For a closed PR it also records the commit authorship counts; if the host cannot list commits that is skipped (the job then counts as "unknown").
 * Returns false when the PR is still open. It never merges anything.
 */
export async function recordPrOutcome(db: Pick<FactoryDb, "insert">, gh: Pick<GitHubClient, "listPrCommits">, repo: string, jobId: string, pr: PrInfo): Promise<boolean> {
  if (pr.state === "OPEN") return false;
  if (pr.state === "MERGED") db.insert(decisions).values({ jobId, kind: "pr.merged", decision: pr.url, rationale: `merged by a human at ${pr.mergedAt}`, actor: "factory" }).run();
  else db.insert(decisions).values({ jobId, kind: "pr.closed", decision: pr.url, rationale: "closed without merging", actor: "factory" }).run();
  try {
    db.insert(decisions).values({ jobId, kind: "pr.commits", decision: JSON.stringify(countCommits(await gh.listPrCommits(repo, pr.number))), rationale: "commits on the PR branch; human = author is not the factory identity", actor: "factory" }).run();
  } catch { /* host error: authorship stays unknown for this job */ }
  return true;
}

export interface OutcomeFilters { project?: string; modelConfig?: string; from?: Date; to?: Date }

/** "agent / model" (just "agent" when the route recorded no model): the model the route actually used. */
export const modelConfigKey = (agent: string, model: string | null): string => (model ? `${agent} / ${model}` : agent);

const DAY = 86_400_000;
function parseDate(s: string, endOfDay: boolean): Date | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(`${s}T00:00:00.000Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null; // e.g. 2026-02-31
    return new Date(d.getTime() + (endOfDay ? DAY - 1 : 0));
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Validates the query string shared by the JSON and CSV endpoints. A date-only `to` includes that whole UTC day. */
export function parseOutcomeFilters(q: { project?: string; modelConfig?: string; from?: string; to?: string }): { ok: true; filters: OutcomeFilters } | { ok: false; error: string } {
  const f: OutcomeFilters = {};
  if (q.project) f.project = q.project;
  if (q.modelConfig) f.modelConfig = q.modelConfig;
  if (q.from) { const d = parseDate(q.from, false); if (!d) return { ok: false, error: "from must be a date (YYYY-MM-DD) or an ISO timestamp" }; f.from = d; }
  if (q.to) { const d = parseDate(q.to, true); if (!d) return { ok: false, error: "to must be a date (YYYY-MM-DD) or an ISO timestamp" }; f.to = d; }
  if (f.from && f.to && f.from > f.to) return { ok: false, error: "from must not be after to" };
  return { ok: true, filters: f };
}

/** One row of the breakdown. Rates are null when there is nothing to divide (no finished PRs, no commit data). */
export interface OutcomeRow {
  key: string;
  jobs: number;
  failed: number;
  /** Jobs that raised a PR (have a pr.created decision or a PR url). */
  withPr: number;
  merged: number;
  closedUnmerged: number;
  /** merged / (merged + closedUnmerged). Jobs whose PR is still open count as neither. */
  mergeRate: number | null;
  /** Mean ms from job creation to PR creation, over jobs with a pr.created decision. */
  avgTimeToPrMs: number | null;
  timeToPrSamples: number;
  fixCyclesTotal: number;
  /** Lifetime remediation decisions per job. */
  avgFixCycles: number | null;
  /** Finished PRs whose commit authorship was recorded. */
  jobsWithCommitData: number;
  jobsWithHumanCommits: number;
  /** jobsWithHumanCommits / jobsWithCommitData: the share of finished PRs a person added commits to. */
  humanEditRate: number | null;
  humanCommits: number;
  totalCommits: number;
}
export interface FailureReason { stage: string; reason: string; count: number }
export interface AgentFailure { kind: string; modelConfig: string; count: number }
export interface OutcomeReport {
  filters: { project: string | null; modelConfig: string | null; from: string | null; to: string | null };
  totals: OutcomeRow;
  byProject: OutcomeRow[];
  /** A job that used several model configs appears under each of them, so these rows do not sum to the total. */
  byModelConfig: OutcomeRow[];
  failureReasons: FailureReason[];
  agentFailures: AgentFailure[];
}

/** First line of an error, URLs collapsed so the same failure on different PRs groups together, cut to 120 characters. */
export function normaliseError(e: string | null): string {
  const line = (e ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "(no error recorded)";
  const s = line.replace(/https?:\/\/[^\s)]+/g, "<url>").replace(/\s+/g, " ");
  return s.length > 120 ? `${s.slice(0, 119)}…` : s;
}

interface Facts { id: string; project: string; failed: boolean; stage: string; lastError: string | null; hasPr: boolean; timeToPrMs: number | null; outcome: "merged" | "closed" | null; commits: { total: number; human: number } | null; fixCycles: number; configs: Set<string> }

function summarise(key: string, rows: Facts[]): OutcomeRow {
  const merged = rows.filter((r) => r.outcome === "merged").length, closedUnmerged = rows.filter((r) => r.outcome === "closed").length;
  const ttp = rows.map((r) => r.timeToPrMs).filter((n): n is number => n !== null);
  const withCommits = rows.filter((r) => r.commits);
  const fix = rows.reduce((n, r) => n + r.fixCycles, 0);
  return {
    key, jobs: rows.length, failed: rows.filter((r) => r.failed).length, withPr: rows.filter((r) => r.hasPr).length, merged, closedUnmerged,
    mergeRate: merged + closedUnmerged ? merged / (merged + closedUnmerged) : null,
    avgTimeToPrMs: ttp.length ? Math.round(ttp.reduce((a, b) => a + b, 0) / ttp.length) : null, timeToPrSamples: ttp.length,
    fixCyclesTotal: fix, avgFixCycles: rows.length ? fix / rows.length : null,
    jobsWithCommitData: withCommits.length, jobsWithHumanCommits: withCommits.filter((r) => r.commits!.human > 0).length,
    humanEditRate: withCommits.length ? withCommits.filter((r) => r.commits!.human > 0).length / withCommits.length : null,
    humanCommits: withCommits.reduce((n, r) => n + r.commits!.human, 0), totalCommits: withCommits.reduce((n, r) => n + r.commits!.total, 0),
  };
}

const KINDS = ["pr.created", "pr.merged", "pr.closed", "pr.commits"];

export function outcomeReport(db: FactoryDb, f: OutcomeFilters = {}): OutcomeReport {
  const jobConds = [f.project ? eq(jobs.projectId, f.project) : undefined, f.from ? gte(jobs.createdAt, f.from) : undefined, f.to ? lte(jobs.createdAt, f.to) : undefined].filter((c) => c !== undefined);
  const where = jobConds.length ? and(...jobConds) : undefined;
  let jobRows = db.select().from(jobs).where(where).all();

  const failure = sql<string | null>`case when json_valid(${agentInvocations.usageJson}) then json_extract(${agentInvocations.usageJson}, '$.failure') end`;
  const invs = db.select({ jobId: agentInvocations.jobId, agent: agentInvocations.agent, model: agentInvocations.model, failure })
    .from(agentInvocations).innerJoin(jobs, eq(agentInvocations.jobId, jobs.id)).where(where).all()
    .map((r) => ({ ...r, config: modelConfigKey(r.agent, r.model) }))
    .filter((r) => !f.modelConfig || r.config === f.modelConfig);
  const configsOf = new Map<string, Set<string>>();
  for (const i of invs) (configsOf.get(i.jobId) ?? configsOf.set(i.jobId, new Set()).get(i.jobId)!).add(i.config);
  if (f.modelConfig) jobRows = jobRows.filter((j) => configsOf.has(j.id));
  const ids = new Set(jobRows.map((j) => j.id));

  const decs = db.select({ id: decisions.id, jobId: decisions.jobId, kind: decisions.kind, decision: decisions.decision, at: decisions.createdAt })
    .from(decisions).innerJoin(jobs, eq(decisions.jobId, jobs.id)).where(and(inArray(decisions.kind, KINDS), isNotNull(decisions.jobId), ...jobConds)).orderBy(decisions.id).all();
  const created = new Map<string, number>(), outcome = new Map<string, "merged" | "closed">(), commits = new Map<string, { total: number; human: number }>();
  for (const d of decs) {
    if (!d.jobId || !ids.has(d.jobId)) continue;
    if (d.kind === "pr.created" && !created.has(d.jobId)) created.set(d.jobId, d.at.getTime()); // the first PR creation
    else if (d.kind === "pr.merged") outcome.set(d.jobId, "merged"); // the latest outcome wins
    else if (d.kind === "pr.closed") outcome.set(d.jobId, "closed");
    else if (d.kind === "pr.commits") {
      try { const c = JSON.parse(d.decision) as { total?: unknown; human?: unknown }; if (typeof c.total === "number" && typeof c.human === "number") commits.set(d.jobId, { total: c.total, human: c.human }); } catch { /* unreadable: unknown */ }
    }
  }

  const facts: Facts[] = jobRows.map((j) => ({
    id: j.id, project: j.projectId, failed: j.status === "failed", stage: j.stage, lastError: j.lastError,
    hasPr: created.has(j.id) || Boolean(j.prUrl),
    timeToPrMs: created.has(j.id) ? Math.max(0, created.get(j.id)! - j.createdAt.getTime()) : null,
    outcome: outcome.get(j.id) ?? null, commits: commits.get(j.id) ?? null,
    fixCycles: fixCycleHistory(db, j.id).total, configs: configsOf.get(j.id) ?? new Set(),
  }));

  const group = (keyOf: (x: Facts) => Iterable<string>) => {
    const m = new Map<string, Facts[]>();
    for (const x of facts) for (const k of keyOf(x)) (m.get(k) ?? m.set(k, []).get(k)!).push(x);
    return [...m].sort(([a], [b]) => a.localeCompare(b)).map(([k, rows]) => summarise(k, rows));
  };

  const reasons = new Map<string, FailureReason>();
  for (const x of facts) {
    if (!x.failed) continue;
    const reason = normaliseError(x.lastError), k = `${x.stage}\u0000${reason}`;
    const r = reasons.get(k) ?? { stage: x.stage, reason, count: 0 };
    r.count++;
    reasons.set(k, r);
  }
  const kinds = new Map<string, AgentFailure>();
  for (const i of invs) {
    if (!i.failure || !ids.has(i.jobId)) continue;
    const k = `${i.failure}\u0000${i.config}`;
    const r = kinds.get(k) ?? { kind: String(i.failure), modelConfig: i.config, count: 0 };
    r.count++;
    kinds.set(k, r);
  }
  const byCount = <T extends { count: number }>(a: T, b: T) => b.count - a.count;
  return {
    filters: { project: f.project ?? null, modelConfig: f.modelConfig ?? null, from: f.from?.toISOString() ?? null, to: f.to?.toISOString() ?? null },
    totals: summarise("all", facts),
    byProject: group((x) => [x.project]),
    byModelConfig: group((x) => x.configs),
    failureReasons: [...reasons.values()].sort(byCount), agentFailures: [...kinds.values()].sort(byCount),
  };
}

/** Every model config seen in agent invocations, for the filter dropdown. */
export function modelConfigs(db: FactoryDb): string[] {
  return db.selectDistinct({ agent: agentInvocations.agent, model: agentInvocations.model }).from(agentInvocations).all().map((r) => modelConfigKey(r.agent, r.model)).sort();
}

/** RFC 4180 quoting. Text cells starting with = + - @ are prefixed with ' so a spreadsheet does not run them as a formula. */
export function csvCell(v: string | number | null): string {
  if (v === null) return "";
  let s = String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const HEADER = ["section", "key", "detail", "count", "jobs", "failed_jobs", "jobs_with_pr", "merged", "closed_unmerged", "merge_rate", "avg_time_to_pr_seconds", "time_to_pr_samples", "fix_cycles_total", "avg_fix_cycles", "jobs_with_commit_data", "jobs_with_human_commits", "human_edit_rate", "human_commits", "total_commits"];

/** One flat CSV: totals, per-project and per-model-config rows, then failure-reason and agent-failure rows (which fill key/detail/count). */
export function outcomesCsv(r: OutcomeReport): string {
  const row = (section: string, o: OutcomeRow): (string | number | null)[] => [section, o.key, null, null, o.jobs, o.failed, o.withPr, o.merged, o.closedUnmerged, o.mergeRate === null ? null : +o.mergeRate.toFixed(4),
    o.avgTimeToPrMs === null ? null : Math.round(o.avgTimeToPrMs / 1000), o.timeToPrSamples, o.fixCyclesTotal, o.avgFixCycles === null ? null : +o.avgFixCycles.toFixed(2), o.jobsWithCommitData, o.jobsWithHumanCommits,
    o.humanEditRate === null ? null : +o.humanEditRate.toFixed(4), o.humanCommits, o.totalCommits];
  const pad = (a: (string | number | null)[]) => [...a, ...Array<null>(HEADER.length - a.length).fill(null)];
  const lines: (string | number | null)[][] = [HEADER, row("total", r.totals), ...r.byProject.map((o) => row("project", o)), ...r.byModelConfig.map((o) => row("model_config", o)),
    ...r.failureReasons.map((x) => pad(["failure_reason", x.stage, x.reason, x.count])), ...r.agentFailures.map((x) => pad(["agent_failure", x.kind, x.modelConfig, x.count]))];
  return `${lines.map((l) => l.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
