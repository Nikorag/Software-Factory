import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, lte, lt, or } from "drizzle-orm";
import type { FactoryDb } from "../db/client.js";
import { agentInvocations, artifacts, decisions, jobs, lessons, linearOutbox, permissionRequests, prFeedback, stageExecutions, worktrees } from "../db/schema.js";
import type { StageName } from "../config/schema.js";
import { fixCycleHistory } from "./fix-cycles.js";

export type JobRow = typeof jobs.$inferSelect;
const ACTIVE = ["queued", "running", "waiting"] as const;

export class JobError extends Error {}

export function getJob(db: FactoryDb, id: string): JobRow | undefined {
  return db.select().from(jobs).where(eq(jobs.id, id)).get();
}

export function listJobs(db: FactoryDb, status?: JobRow["status"]): JobRow[] {
  const q = db.select().from(jobs);
  return (status ? q.where(eq(jobs.status, status)) : q).orderBy(asc(jobs.createdAt)).all();
}

/**
 * Idempotent: if the issue already has an active job, returns it instead of creating another.
 * (The partial unique index backs this up against races between processes.)
 */
export function enqueue(
  db: FactoryDb,
  input: { projectId: string; externalId: string; externalKey: string; title?: string; workflow?: string; autonomous?: boolean; dryRun?: boolean; manual?: boolean },
): { job: JobRow; created: boolean } {
  const existing = db.select().from(jobs)
    .where(and(eq(jobs.projectId, input.projectId), eq(jobs.externalId, input.externalId), inArray(jobs.status, [...ACTIVE]))).get();
  if (existing) return { job: existing, created: false };
  const id = randomUUID();
  db.insert(jobs).values({ id, ...input, autonomous: input.autonomous ?? false, dryRun: input.dryRun ?? false, manual: input.manual ?? false }).run();
  return { job: getJob(db, id)!, created: true };
}

/**
 * Atomically claim the oldest runnable job that `accept` allows (e.g. its project has a free slot). Returns undefined if none, or if
 * every candidate was taken by another process first.
 */
export function claimNext(db: FactoryDb, owner: string, now: Date, leaseMs: number, accept?: (job: JobRow) => boolean): JobRow | undefined {
  const candidates = db.select().from(jobs)
    .where(and(eq(jobs.status, "queued"), or(isNull(jobs.notBefore), lte(jobs.notBefore, now))))
    .orderBy(asc(jobs.createdAt)).limit(100).all();
  for (const candidate of candidates) {
    if (accept && !accept(candidate)) continue;
    const res = db.update(jobs)
      .set({ status: "running", leaseOwner: owner, leaseExpiresAt: new Date(now.getTime() + leaseMs), updatedAt: now })
      .where(and(eq(jobs.id, candidate.id), eq(jobs.status, "queued"))).run();
    if (res.changes === 1) return getJob(db, candidate.id);
  }
  return undefined;
}

/** How many jobs of a project are executing right now. */
export function runningCount(db: FactoryDb, projectId: string): number {
  return db.select().from(jobs).where(and(eq(jobs.projectId, projectId), eq(jobs.status, "running"))).all().length;
}

/** Renew a lease. Returns false if this owner no longer holds it. */
export function renewLease(db: FactoryDb, id: string, owner: string, now: Date, leaseMs: number): boolean {
  return db.update(jobs).set({ leaseExpiresAt: new Date(now.getTime() + leaseMs) })
    .where(and(eq(jobs.id, id), eq(jobs.leaseOwner, owner), eq(jobs.status, "running"))).run().changes === 1;
}

/**
 * Crash recovery: running jobs whose lease expired are re-queued at their current stage, and their
 * dangling "started" executions are closed as interrupted. Handlers must be idempotent on replay.
 * `exclude`: jobs the caller is executing right now. Never recover those: after a sleep the wall clock jumps past
 * their lease before the heartbeat had a chance to renew it, but they are alive, not crashed.
 */
export function recoverExpired(db: FactoryDb, now: Date, exclude: Iterable<string> = []): string[] {
  const skip = new Set(exclude);
  return db.transaction((tx) => {
    const stale = tx.select().from(jobs).where(and(eq(jobs.status, "running"), lt(jobs.leaseExpiresAt, now))).all().filter((j) => !skip.has(j.id));
    for (const j of stale) {
      tx.update(stageExecutions).set({ outcome: "failed", error: "interrupted (process crash or lease expiry)", finishedAt: now })
        .where(and(eq(stageExecutions.jobId, j.id), eq(stageExecutions.outcome, "started"))).run();
      tx.update(jobs).set({ status: "queued", leaseOwner: null, leaseExpiresAt: null, updatedAt: now }).where(eq(jobs.id, j.id)).run();
      tx.insert(decisions).values({ jobId: j.id, kind: "recovery", decision: `requeued at ${j.stage}`, rationale: "lease expired", actor: "factory" }).run();
    }
    return stale.map((j) => j.id);
  });
}

const HELD = ["BLOCKED", "FAILED", "NEEDS_ATTENTION", "AWAITING_CONFIRMATION", "PAUSED", "CANCELLED"];

/** The PR is open and only a human merge is left: the stored status stays queued/waiting (the engine re-polls it), but it is reported as Done. */
export const isAwaitingMerge = (j: { stage: string; status: string }): boolean => j.stage === "MERGING" && (j.status === "queued" || j.status === "waiting") && !HELD.includes(j.stage);

/** Request cancellation. Queued/waiting jobs cancel immediately; running jobs are signalled and stop at the next check. */
export function cancelJob(db: FactoryDb, id: string, actor: string): JobRow {
  return db.transaction((tx) => {
    const job = tx.select().from(jobs).where(eq(jobs.id, id)).get();
    if (!job) throw new JobError(`no such job ${id}`);
    if (["done", "failed", "cancelled"].includes(job.status)) throw new JobError(`job already ${job.status}`);
    if (job.status === "running") tx.update(jobs).set({ cancelRequested: true }).where(eq(jobs.id, id)).run();
    // An already-held job keeps the stage it was really at, so a later retry resumes the work, not the hold.
    else tx.update(jobs).set({ status: "cancelled", stage: "CANCELLED", heldFromStage: HELD.includes(job.stage) ? job.heldFromStage : job.stage, updatedAt: new Date() }).where(eq(jobs.id, id)).run();
    tx.insert(decisions).values({ jobId: id, kind: "job.cancel", decision: "cancel requested", actor }).run();
    return tx.select().from(jobs).where(eq(jobs.id, id)).get()!;
  });
}

/**
 * Manually retry a failed/held job from the stage it stopped at, with fresh attempt counters. The error being cleared and the job's
 * lifetime fix cycles are recorded with the retry, so what went wrong (and how often) stays visible. A retried archived job is unarchived.
 */
export function retryJob(db: FactoryDb, id: string, actor: string, resumeAt?: StageName): JobRow {
  return db.transaction((tx) => {
    const job = tx.select().from(jobs).where(eq(jobs.id, id)).get();
    if (!job) throw new JobError(`no such job ${id}`);
    const held = HELD.includes(job.stage);
    if (!held) throw new JobError(`job is not retryable (stage ${job.stage}, status ${job.status})`);
    // A job stopped to ask a reviewer a question resumes at the delivery poll, which is what reads the reviewer's answer from the thread.
    // Its review-feedback cycle is already spent and stays counted (the shared cap is not reset by an answer).
    const asking = !resumeAt && job.heldFromStage === "REMEDIATION" && (job.lastError ?? "").startsWith("The implementer cannot act on")
      && tx.select({ id: prFeedback.id }).from(prFeedback).where(and(eq(prFeedback.jobId, id), eq(prFeedback.status, "asked"))).get() !== undefined;
    const resume = resumeAt ?? (asking ? "CI_VALIDATION" : ((job.heldFromStage ?? "DISCOVERED") as StageName));
    const before = fixCycleHistory(tx, id);
    try {
      tx.update(jobs).set({ stage: resume, status: "queued", heldFromStage: null, stageAttempts: 0, ...(asking ? {} : { remediationAttempts: 0 }), cancelRequested: false, lastError: null, notBefore: null, archivedAt: null, updatedAt: new Date() })
        .where(eq(jobs.id, id)).run();
    } catch (e) {
      throw new JobError(`cannot retry: another active job exists for this issue (${(e as Error).message})`);
    }
    const rationale = [
      `${job.stage}${job.heldFromStage ? ` at ${job.heldFromStage}` : ""}: ${job.lastError ?? "(no error recorded)"}`,
      `Fix cycles: ${job.remediationAttempts} in the phase being retried, ${before.total} in total; manual retries: ${before.retries + 1}.`,
    ].join("\n");
    tx.insert(decisions).values({ jobId: id, kind: "job.retry", decision: `resume at ${resume} (retry ${before.retries + 1})`, rationale, actor }).run();
    return tx.select().from(jobs).where(eq(jobs.id, id)).get()!;
  });
}

/**
 * Continue a job that was held for exceeding its time or token limit. It resumes at the stage it stopped at, and its limits count only
 * usage recorded after this moment (the `budget.continue` decision is the baseline), so one continue cannot re-trip the same limit at once.
 */
export function continueJob(db: FactoryDb, id: string, actor: string): JobRow {
  return db.transaction((tx) => {
    const job = tx.select().from(jobs).where(eq(jobs.id, id)).get();
    if (!job) throw new JobError(`no such job ${id}`);
    if (!isBudgetHold(job)) throw new JobError(`job is not held for a usage limit (stage ${job.stage}, status ${job.status})`);
    const resume = (job.heldFromStage ?? "DISCOVERED") as StageName;
    const at = new Date();
    try {
      tx.update(jobs).set({ stage: resume, status: "queued", heldFromStage: null, stageAttempts: 0, cancelRequested: false, lastError: null, notBefore: null, updatedAt: at }).where(eq(jobs.id, id)).run();
    } catch (e) {
      throw new JobError(`cannot continue: another active job exists for this issue (${(e as Error).message})`);
    }
    tx.insert(decisions).values({ jobId: id, kind: "budget.continue", decision: `resume at ${resume}`, rationale: `${job.lastError ?? "usage limit reached"}\nLimits now count only usage after this point.`, actor, createdAt: at }).run();
    return tx.select().from(jobs).where(eq(jobs.id, id)).get()!;
  });
}

/** Held by the engine for a usage limit: NEEDS_ATTENTION whose reason starts "Job exceeded its". */
export const isBudgetHold = (j: { stage: string; lastError: string | null }): boolean => j.stage === "NEEDS_ATTENTION" && (j.lastError ?? "").startsWith("Job exceeded its ");

/**
 * A human's answer to a held job. Recorded durably, together with what was asked (the held job's reason), then the job
 * resumes. Answers to the specification's own open questions resume at remediation (so the spec-writer actually applies
 * them); re-validating the same spec would just block on the same questions again.
 */
export function answerJob(db: FactoryDb, id: string, text: string, actor: string): JobRow {
  const answer = text.trim();
  if (!answer) throw new JobError("an answer cannot be empty");
  if (answer.length > 8000) throw new JobError("answer too long (max 8000 characters)");
  const job = getJob(db, id);
  if (!job) throw new JobError(`no such job ${id}`);
  if (job.stage === "AWAITING_CONFIRMATION" && (job.lastError ?? "").startsWith("Waiting for your confirmation:")) throw new JobError("this job is waiting at a gate: use Confirm or Ask for changes (/gate/confirm, /gate/return)");
  const heldAt = job.heldFromStage ?? job.stage;
  const resumeAt = job.heldFromStage === "SPECIFICATION_VALIDATION" ? "SPECIFICATION_REMEDIATION" as StageName : undefined;
  const questions = askedQuestions(job.lastError); // read before retryJob clears lastError
  const retried = retryJob(db, id, actor, resumeAt);
  db.insert(decisions).values({ jobId: id, kind: "human.answer", decision: `${ANSWERED_AT}${heldAt}${questions ? `\n\n${questions}` : ""}`, rationale: answer, actor }).run();
  return retried;
}

const ANSWERED_AT = "answered while held at ";

/** The question part of a held job's reason: drops the trailing "Answer in the ticket, then retry" advice. */
function askedQuestions(lastError: string | null): string {
  return (lastError ?? "").replace(/\n\n+Answer\b[^\n]*$/, "").trim().slice(0, 4000);
}

/** A human answer with the stage that asked and the question(s) it answers (empty for answers recorded before questions were kept). */
export interface HumanAnswer { stage: string; questions: string; answer: string }

export function humanQAs(db: FactoryDb, jobId: string): HumanAnswer[] {
  return db.select().from(decisions).where(and(eq(decisions.jobId, jobId), eq(decisions.kind, "human.answer"))).orderBy(asc(decisions.id)).all().map((r) => {
    const [head = "", ...rest] = r.decision.split("\n");
    return { stage: head.startsWith(ANSWERED_AT) ? head.slice(ANSWERED_AT.length).trim() : "", questions: rest.join("\n").trim(), answer: r.rationale ?? "" };
  });
}

export function humanAnswers(db: FactoryDb, jobId: string): string[] {
  return humanQAs(db, jobId).map((a) => a.answer);
}

const FINISHED = ["done", "failed", "cancelled"];

/** Hide a finished job from the lists (it stays in the database and can be restored). A job still in flight cannot be archived: cancel it first. */
export function archiveJob(db: FactoryDb, id: string, actor: string, archived = true): JobRow {
  return db.transaction((tx) => {
    const job = tx.select().from(jobs).where(eq(jobs.id, id)).get();
    if (!job) throw new JobError(`no such job ${id}`);
    if (archived && !FINISHED.includes(job.status)) throw new JobError(`job is ${job.status}: cancel it before archiving`);
    tx.update(jobs).set({ archivedAt: archived ? new Date() : null }).where(eq(jobs.id, id)).run();
    tx.insert(decisions).values({ jobId: id, kind: archived ? "job.archive" : "job.unarchive", decision: archived ? "archived" : "restored from archive", actor }).run();
    return tx.select().from(jobs).where(eq(jobs.id, id)).get()!;
  });
}

/**
 * Permanently delete a finished job and its history. Refused while the job is in flight, and while its worktree is still on disk
 * (deleting the record would orphan the directory: archive it, and let cleanup remove the worktree first).
 * Returns the agent log paths so the caller can remove those files.
 */
export function deleteJob(db: FactoryDb, id: string): { logPaths: string[] } {
  return db.transaction((tx) => {
    const job = tx.select().from(jobs).where(eq(jobs.id, id)).get();
    if (!job) throw new JobError(`no such job ${id}`);
    if (!FINISHED.includes(job.status)) throw new JobError(`job is ${job.status}: cancel it before deleting`);
    const wt = tx.select().from(worktrees).where(eq(worktrees.jobId, id)).get();
    if (wt && wt.state !== "removed") throw new JobError(`its worktree (${wt.path}) still exists: archive the job instead, or remove the worktree first`);
    const logPaths = tx.select({ p: agentInvocations.logPath }).from(agentInvocations).where(eq(agentInvocations.jobId, id)).all().flatMap((r) => (r.p ? [r.p] : []));
    tx.delete(worktrees).where(eq(worktrees.jobId, id)).run();
    tx.delete(artifacts).where(eq(artifacts.jobId, id)).run();
    tx.delete(linearOutbox).where(eq(linearOutbox.jobId, id)).run();
    tx.delete(decisions).where(eq(decisions.jobId, id)).run();
    tx.delete(prFeedback).where(eq(prFeedback.jobId, id)).run();
    tx.delete(permissionRequests).where(eq(permissionRequests.jobId, id)).run();
    tx.delete(agentInvocations).where(eq(agentInvocations.jobId, id)).run();
    tx.delete(stageExecutions).where(eq(stageExecutions.jobId, id)).run();
    tx.update(lessons).set({ sourceJobId: null }).where(eq(lessons.sourceJobId, id)).run(); // a lesson outlives the job it was learned on
    tx.delete(jobs).where(eq(jobs.id, id)).run();
    return { logPaths };
  });
}
