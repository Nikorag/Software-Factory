import pino from "pino";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { enqueue } from "../src/core/jobs.js";
import type { StageContext } from "../src/core/engine.js";
import { openDb } from "../src/db/client.js";
import { decisions, jobs, projects } from "../src/db/schema.js";
import { createDeliveryHandlers } from "../src/delivery/handlers.js";
import { createConflictHandler } from "../src/implement/conflicts.js";
import { outcomeReport } from "../src/service/outcomes.js";
import { FakeGitHub } from "./helpers/fake-github.js";
import { tmp } from "./helpers/git-fixture.js";

/** Drives the real delivery handlers (PULL_REQUEST_CREATION, MERGING) with stubbed worktree, tracker, git and push, against FakeGitHub. */
function setup() {
  const { db } = openDb(":memory:");
  db.insert(projects).values({ id: "p", configJson: "{}" }).run();
  const job = enqueue(db, { projectId: "p", externalId: "e1", externalKey: "JAM-1" }).job;
  const cwd = tmp(), gh = new FakeGitHub();
  const project = { id: "p", host: "github", defaultBranch: "main", repository: cwd, github: { repo: "o/r", account: undefined } };
  const handlers = createDeliveryHandlers({
    db, dataDir: cwd, fallback: "block", logger: pino({ level: "silent" }),
    project: () => project, github: () => gh,
    worktrees: { create: async () => ({ jobId: job.id, path: cwd, branch: "factory/JAM-1", base: "main", resumed: false }) },
    linear: () => ({ getIssue: async () => ({ id: "e1", identifier: "JAM-1", title: "T", url: "u", description: "", labels: [] }) }),
    git: async () => "", push: async () => undefined, timing: { mergePollMs: 1 },
  } as never);
  const ctx = (): StageContext => ({ job: db.select().from(jobs).where(eq(jobs.id, job.id)).get()!, attempt: 1, executionId: 1, signal: new AbortController().signal, dryRun: false, logger: pino({ level: "silent" }) });
  const kinds = () => db.select().from(decisions).all().map((d) => d.kind);
  return { db, job, gh, handlers, ctx, kinds };
}

describe("delivery handlers record outcome data", () => {
  it("PULL_REQUEST_CREATION records pr.created once, and time-to-PR is measured to it", async () => {
    const s = setup();
    expect(await s.handlers.PULL_REQUEST_CREATION(s.ctx())).toMatchObject({ kind: "ok" });
    expect(s.kinds()).toContain("pr.created");
    expect(outcomeReport(s.db).totals).toMatchObject({ withPr: 1, timeToPrSamples: 1 });
    await s.handlers.PULL_REQUEST_CREATION(s.ctx()); // a re-run reuses the PR and does not record a second creation
    expect(s.kinds().filter((k) => k === "pr.created")).toHaveLength(1);
  });

  it("MERGING records pr.merged and the commit authorship when the host reports MERGED", async () => {
    const s = setup();
    await s.handlers.PULL_REQUEST_CREATION(s.ctx());
    s.gh.addCommit(1); s.gh.addCommit(1, { email: "jamie@example.com", name: "Jamie" });
    expect(await s.handlers.MERGING(s.ctx())).toMatchObject({ kind: "wait" });
    expect(s.kinds()).not.toContain("pr.merged");
    s.gh.humanMerges(1);
    expect(await s.handlers.MERGING(s.ctx())).toMatchObject({ kind: "ok" });
    expect(s.kinds()).toEqual(expect.arrayContaining(["pr.merged", "pr.commits"]));
    expect(outcomeReport(s.db).totals).toMatchObject({ merged: 1, mergeRate: 1, jobsWithHumanCommits: 1, humanCommits: 1, totalCommits: 2 });
  });

  it("MERGING records pr.closed (not pr.merged) when the host reports CLOSED, and still fails the job", async () => {
    const s = setup();
    await s.handlers.PULL_REQUEST_CREATION(s.ctx());
    s.gh.humanCloses(1);
    expect(await s.handlers.MERGING(s.ctx())).toMatchObject({ kind: "fail" });
    expect(s.kinds()).toContain("pr.closed");
    expect(s.kinds()).not.toContain("pr.merged");
    expect(outcomeReport(s.db).totals).toMatchObject({ merged: 0, closedUnmerged: 1, mergeRate: 0 });
  });

  it("CONFLICT_RESOLUTION records pr.closed when the PR was closed during conflict resolution, and still fails the job", async () => {
    const s = setup();
    await s.handlers.PULL_REQUEST_CREATION(s.ctx());
    s.gh.humanCloses(1);
    const project = { id: "p", host: "github", defaultBranch: "main", repository: "/x", github: { repo: "o/r" } };
    const handler = createConflictHandler(
      { db: s.db, git: async () => "", project: () => project, github: () => s.gh, maxResolutions: () => 3 } as never,
      { prepare: async () => ({ ok: true, cwd: "/x", info: { branch: "factory/JAM-1" } }), record: () => undefined } as never,
    );
    expect(await handler(s.ctx())).toMatchObject({ kind: "fail" });
    expect(s.kinds()).toContain("pr.closed");
    expect(s.kinds()).not.toContain("pr.merged");
    expect(outcomeReport(s.db).totals).toMatchObject({ closedUnmerged: 1 });
  });

  it("MERGE_VALIDATION records pr.closed when the PR was closed before the merge check", async () => {
    const s = setup();
    await s.handlers.PULL_REQUEST_CREATION(s.ctx());
    s.gh.humanCloses(1);
    expect(await s.handlers.MERGE_VALIDATION(s.ctx())).toMatchObject({ kind: "fail" });
    expect(s.kinds()).toContain("pr.closed");
  });
});
