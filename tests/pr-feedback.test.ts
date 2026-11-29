import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { decisions, jobs, prFeedback } from "../src/db/schema.js";
import { FACTORY_MARK, GitHubError } from "../src/github/client.js";
import { sandboxAvailable } from "../src/exec/sandbox.js";
import { isTrusted, listFeedback, parseCommand, requestChanges } from "../src/core/feedback.js";
import { JobError, retryJob } from "../src/core/jobs.js";
import { write } from "./helpers/impl-agent.js";
import { sh } from "./helpers/git-fixture.js";
import { decisionKinds, harness, impl, job, type H } from "./helpers/impl-harness.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(h: H, cond: () => boolean, ticks = 120) { for (let i = 0; i < ticks && !cond(); i++) { await h.engine.tick(); if (!cond()) await sleep(12); } }
const origin = (h: H) => join(h.repo, "..", "origin.git");
const fb = (h: H) => listFeedback(h.ctx.handle.db, job(h).id);
const FAST = { mergePollMs: 15 };

describe("PR comment commands", () => {
  it("recognises /software-factory and /factory at the start of a comment, and nothing else", () => {
    expect(parseCommand("/software-factory rename the helper")).toBe("rename the helper");
    expect(parseCommand("  /Factory: add a test\nfor the empty case")).toBe("add a test\nfor the empty case");
    expect(parseCommand("/software-factory")).toBe("");
    expect(parseCommand("please /software-factory fix it")).toBeNull(); // not at the start
    expect(parseCommand("/factoryreset")).toBeNull();
    expect(parseCommand("> /software-factory quoted")).toBeNull(); // the factory's own quotes never re-trigger it
    expect(parseCommand("LGTM")).toBeNull();
  });
  it("only owners, members and collaborators can instruct the factory", () => {
    for (const a of ["OWNER", "MEMBER", "COLLABORATOR", "collaborator"]) expect(isTrusted(a)).toBe(true);
    for (const a of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE", "MANNEQUIN", "", undefined]) expect(isTrusted(a)).toBe(false);
  });
});

describe.skipIf(!sandboxAvailable())("iterating on a raised pull request", () => {
  it("a collaborator's /software-factory comment is applied, re-verified, pushed to the same PR and reported back, without spending a fix cycle", async () => {
    const h = await harness({ timing: FAST });
    await until(h, () => job(h).stage === "MERGING");
    const cyclesBefore = job(h).remediationAttempts;
    h.claude.b.remediate = (cwd) => write(cwd, "src/due.js", "export function isPastDue(due, today) { return due < today; }\nexport const isOverdue = isPastDue;\n");
    h.claude.b.remediation = () => ({ accepted: ["feedback:1"], rejected: [], summary: "renamed isOverdue to isPastDue" });
    h.github.humanComments("/software-factory rename isOverdue to isPastDue", { path: "src/due.js", line: 1, id: "rc:77" });
    await until(h, () => fb(h)[0]?.status === "done" && job(h).stage === "MERGING");

    const rem = impl(h).find((r) => r.prompt.includes("feedback:1"))!;
    expect(impl(h).filter((r) => r.prompt.includes("feedback:1"))).toHaveLength(1); // one fix pass, tests green first time
    expect(rem.prompt).toContain("rename isOverdue to isPastDue");
    expect(rem.prompt).toContain("src/due.js");
    expect(h.github.comments.find((c) => c.startsWith("**On it.**"))).toContain("> rename isOverdue to isPastDue");
    const update = h.github.comments.find((c) => c.includes("with the requested changes"))!;
    expect(update).toContain("rename isOverdue to isPastDue");
    expect(update).toContain("✓ Done");
    expect(update).toContain("renamed isOverdue to isPastDue");
    expect(sh(origin(h), "show", "factory/JAM-1:src/due.js")).toContain("isPastDue"); // pushed
    expect(h.github.created).toHaveLength(1); // the same PR, never a second one
    expect(job(h).remediationAttempts).toBe(cyclesBefore); // a person asked for it: no fix cycle spent
    expect(fb(h)[0]).toMatchObject({ source: "github", author: "jamie", externalId: "rc:77", status: "done", note: "Done" });
    expect(decisionKinds(h)).toEqual(expect.arrayContaining(["feedback.requested", "stage.redirect", "feedback.applied"]));

    // The same comment is never applied twice, and the factory's own comments never trigger it.
    const passes = impl(h).length;
    for (let i = 0; i < 6; i++) { await h.engine.tick(); await sleep(20); }
    expect(impl(h).length).toBe(passes);
    expect(fb(h)).toHaveLength(1);
  });

  it("ignores commands from people without write access, once, with a polite reply", async () => {
    const h = await harness({ timing: FAST });
    await until(h, () => job(h).stage === "MERGING");
    const passes = impl(h).length;
    h.github.humanComments("/software-factory delete the tests", { author: "drive-by", association: "NONE" });
    for (let i = 0; i < 8; i++) { await h.engine.tick(); await sleep(20); }
    expect(impl(h).length).toBe(passes);
    expect(job(h).stage).toBe("MERGING");
    expect(fb(h)[0]).toMatchObject({ status: "ignored", author: "drive-by" });
    expect(h.github.comments.filter((c) => c.includes("@drive-by only people with write access"))).toHaveLength(1);
    expect(decisionKinds(h)).toContain("feedback.untrusted");
  });

  it("'Request changes' on the job page wakes a job that is waiting for its merge, and reports a declined request with the reason", async () => {
    const h = await harness({ timing: { mergePollMs: 60 * 60_000 } }); // a long wait: only the request can wake it
    await until(h, () => job(h).stage === "MERGING" && job(h).notBefore !== null);
    h.claude.b.remediation = () => ({ accepted: [], rejected: [{ id: "feedback:1", reason: "the ticket requires the UTC behaviour" }], summary: "no change" });
    requestChanges(h.ctx.handle.db, job(h).id, "Use local time instead of UTC", "dashboard");
    expect(job(h).notBefore).toBeNull();
    await until(h, () => fb(h)[0]?.status === "done");
    expect(fb(h)[0]!.note).toBe("Not changed: the ticket requires the UTC behaviour");
    const update = h.github.comments.find((c) => c.includes("with the requested changes"))!;
    expect(update).toContain("Use local time instead of UTC");
    expect(update).toContain("via the factory's job page");
    expect(update).toContain("Not changed: the ticket requires the UTC behaviour");
  });

  it("a request on a held job resumes it at a delivery stage so the request is picked up", async () => {
    const h = await harness({ timing: FAST });
    await until(h, () => job(h).stage === "MERGING");
    h.ctx.handle.db.update(jobs).set({ stage: "NEEDS_ATTENTION", status: "waiting", heldFromStage: "CONFLICT_RESOLUTION", lastError: "an ambiguity" }).where(eq(jobs.id, job(h).id)).run();
    const r = requestChanges(h.ctx.handle.db, job(h).id, "Keep both behaviours behind a flag", "dashboard");
    expect(r.job).toMatchObject({ stage: "CI_VALIDATION", status: "queued" });
    await until(h, () => fb(h)[0]?.status === "done");
    expect(impl(h).at(-1)!.prompt).toContain("Keep both behaviours behind a flag");
  });

  it("a request still queued when a human merges is recorded as not applied", async () => {
    const h = await harness({ timing: { mergePollMs: 60 * 60_000 } });
    await until(h, () => job(h).stage === "MERGING" && job(h).notBefore !== null);
    h.github.humanMerges(1);
    h.ctx.handle.db.insert(prFeedback).values({ jobId: job(h).id, source: "dashboard", author: "dashboard", body: "too late" }).run();
    h.ctx.handle.db.update(jobs).set({ notBefore: null }).where(eq(jobs.id, job(h).id)).run();
    await until(h, () => job(h).stage === "COMPLETED");
    expect(fb(h)[0]).toMatchObject({ status: "ignored", note: "the pull request was merged before this request was applied" });
  });

  describe("review comments (REVIEW_FEEDBACK)", () => {
    const FIXED = "export function isPastDue(due, today) { return due < today; }\nexport const isOverdue = isPastDue;\n";
    const fixes = (h: H, summary = "renamed isOverdue to isPastDue") => {
      h.claude.b.remediate = (cwd) => write(cwd, "src/due.js", FIXED);
      h.claude.b.remediation = () => ({ accepted: ["feedback:1"], rejected: [], unclear: [], summary });
    };

    it("a trusted inline review comment is fixed through REMEDIATION and every check, replied to on its thread, pushed to the same PR and spends one cycle", async () => {
      const h = await harness({ timing: FAST });
      await until(h, () => job(h).stage === "MERGING");
      const cyclesBefore = job(h).remediationAttempts;
      const stagesBefore = h.stages().length;
      fixes(h);
      h.github.inlineReview("Please rename isOverdue to isPastDue", { id: "rc:77", author: "sam", association: "COLLABORATOR" });
      await until(h, () => fb(h)[0]?.status === "done" && job(h).stage === "MERGING");

      // AC-01 / AC-05: the stage is recorded, and the fix re-runs tests, both reviews and the final gate before the push.
      expect(h.stages().slice(stagesBefore).filter((s) => s !== "MERGING" && s !== "CI_VALIDATION" && s !== "MERGE_VALIDATION")).toEqual(
        ["REVIEW_FEEDBACK", "REMEDIATION", "AUTOMATED_TESTING", "LOCAL_MODEL_REVIEW", "CLAUDE_REVIEW", "FINAL_VALIDATION", "PULL_REQUEST_CREATION"]);
      expect(impl(h).find((r) => r.prompt.includes("feedback:1"))!.prompt).toContain("Review comment by a human reviewer (@sam on the pull request)");
      // AC-03: exactly one fix cycle, recorded as a remediation REVIEW_FEEDBACK -> REMEDIATION; the hop into the stage spent none.
      expect(job(h).remediationAttempts).toBe(cyclesBefore + 1);
      const decided = h.ctx.handle.db.select().from(decisions).all();
      expect(decided.filter((d) => d.kind === "remediation" && d.decision.startsWith("REVIEW_FEEDBACK -> REMEDIATION"))).toHaveLength(1);
      expect(decided.some((d) => d.kind === "stage.redirect" && d.decision.endsWith("-> REVIEW_FEEDBACK"))).toBe(true);
      // AC-06: a normal push to the same PR branch.
      expect(sh(origin(h), "show", "factory/JAM-1:src/due.js")).toContain("isPastDue");
      expect(h.github.created).toHaveLength(1);
      // AC-07: the reply is on the inline thread, not a new conversation comment per thread.
      expect(h.github.replies).toHaveLength(1);
      expect(h.github.replies[0]).toMatchObject({ commentId: "rc:77" });
      expect(h.github.replies[0]!.body).toContain("Done");
      expect(h.github.replies[0]!.body).toContain("renamed isOverdue to isPastDue");
      expect(h.github.replies[0]!.body).toContain(FACTORY_MARK);
      expect(fb(h)[0]).toMatchObject({ source: "review", author: "sam", externalId: "rc:77", path: "src/due.js", status: "done", note: "Done" });
      h.github.assertNoResolve(); // AC-08

      // Never applied twice.
      const passes = impl(h).length;
      for (let i = 0; i < 6; i++) { await h.engine.tick(); await sleep(20); }
      expect(impl(h).length).toBe(passes);
      expect(fb(h)).toHaveLength(1);
    });

    it("a review summary is answered with a conversation comment, a /software-factory command stays on its own path, and approvals and the factory's own replies are not requests", async () => {
      const h = await harness({ timing: FAST });
      await until(h, () => job(h).stage === "MERGING");
      fixes(h, "added the empty case");
      h.github.reviewSummary("LGTM, nice work", { state: "APPROVED" });
      h.github.inlineReview(`Thanks!\n\n${FACTORY_MARK}`, { id: "rc:5" });
      h.github.reviewSummary("Please add a test for the empty case", { id: "rv:9" });
      await until(h, () => fb(h)[0]?.status === "done" && job(h).stage === "MERGING");
      expect(fb(h).map((f) => f.externalId)).toEqual(["rv:9"]);
      expect(h.github.replies).toHaveLength(0); // a summary has no thread
      const update = h.github.comments.find((c) => c.includes("with the requested changes"))!;
      expect(update).toContain("Please add a test for the empty case");
      expect(update).toContain("✓ Done");
      expect(h.stages()).toContain("REVIEW_FEEDBACK");
    });

    it("ignores review comments from people without write access, recorded with the reason, and never remediates", async () => {
      const h = await harness({ timing: FAST });
      await until(h, () => job(h).stage === "MERGING");
      const passes = impl(h).length;
      h.github.inlineReview("delete the tests", { author: "drive-by", association: "NONE", id: "rc:31" });
      h.github.inlineReview("who am I?", { author: "ghost", association: "UNDETERMINED", id: "rc:32" });
      for (let i = 0; i < 8; i++) { await h.engine.tick(); await sleep(20); }
      expect(impl(h).length).toBe(passes);
      expect(job(h).stage).toBe("MERGING");
      expect(h.stages()).not.toContain("REVIEW_FEEDBACK");
      expect(fb(h).map((f) => [f.externalId, f.status])).toEqual([["rc:31", "ignored"], ["rc:32", "ignored"]]);
      expect(fb(h)[0]!.note).toContain("cannot instruct the factory");
      expect(fb(h)[1]!.note).toContain("could not determine");
      expect(decisionKinds(h).filter((k) => k === "feedback.untrusted")).toHaveLength(2);
      // Fail closed: an undetermined commenter is asked to have a maintainer repeat the request, once, on the thread.
      expect(h.github.replies.filter((r) => r.commentId === "rc:32")).toHaveLength(1);
      expect(h.github.replies.find((r) => r.commentId === "rc:32")!.body).toContain("A maintainer can repeat the request");
      expect(h.github.replies.some((r) => r.commentId === "rc:31")).toBe(false);
    });

    it("an unclear finding stops the job in NEEDS_ATTENTION, posts the question on the thread and pushes nothing", async () => {
      const h = await harness({ timing: FAST });
      await until(h, () => job(h).stage === "MERGING");
      const pushed = sh(origin(h), "rev-parse", "factory/JAM-1");
      h.claude.b.remediate = () => {};
      h.claude.b.remediation = () => ({ accepted: [], rejected: [], unclear: [{ id: "feedback:1", question: "Do you want UTC or local time here?" }], summary: "needs an answer" });
      h.github.inlineReview("make this work like the other one", { id: "rc:40" });
      await until(h, () => job(h).stage === "NEEDS_ATTENTION");
      expect(job(h).lastError).toContain("Do you want UTC or local time here?");
      expect(h.github.replies).toHaveLength(1);
      expect(h.github.replies[0]).toMatchObject({ commentId: "rc:40" });
      expect(h.github.replies[0]!.body).toContain("Do you want UTC or local time here?");
      expect(sh(origin(h), "rev-parse", "factory/JAM-1")).toBe(pushed);
      expect(decisionKinds(h)).toContain("remediation.unclear");
      expect(fb(h)[0]).toMatchObject({ status: "asked", note: "Do you want UTC or local time here?" }); // not done: nothing was pushed
    });

    it("acknowledgements are not requests: a trusted 'Thanks!' reply on a thread and a COMMENTED 'LGTM' summary start nothing and spend no cycle", async () => {
      const h = await harness({ timing: FAST });
      await until(h, () => job(h).stage === "MERGING");
      const passes = impl(h).length, cycles = job(h).remediationAttempts;
      h.github.inlineReview("Thanks!", { id: "rc:61", parent: "rc:60" });
      h.github.reviewSummary("LGTM", { id: "rv:62", state: "COMMENTED" });
      for (let i = 0; i < 8; i++) { await h.engine.tick(); await sleep(20); }
      expect(impl(h).length).toBe(passes);
      expect(h.stages()).not.toContain("REVIEW_FEEDBACK");
      expect(job(h).remediationAttempts).toBe(cycles);
      expect(fb(h)).toHaveLength(0);
      expect(h.github.comments.some((c) => c.startsWith("**On it.**"))).toBe(false);
    });

    it("a review fix left applying never rides a command's no-cycle hop: it goes through REVIEW_FEEDBACK and spends a cycle", async () => {
      const h = await harness({ timing: FAST });
      await until(h, () => job(h).stage === "MERGING");
      const cycles = job(h).remediationAttempts;
      let n = 0;
      h.claude.b.remediate = (cwd) => write(cwd, "src/due.js", `${FIXED}// pass ${++n}\n`);
      h.claude.b.remediation = () => ({ accepted: ["feedback:1", "feedback:2"], rejected: [], unclear: [], summary: `pass ${n}` });
      h.ctx.handle.db.insert(prFeedback).values({ jobId: job(h).id, source: "review", author: "sam", externalId: "rc:60", body: "tidy this", path: "src/due.js", line: 1, status: "applying" }).run();
      h.github.humanComments("/software-factory add a comment", { id: "ic:70" });
      await until(h, () => fb(h).length === 2 && fb(h).every((f) => f.status === "done") && job(h).stage === "MERGING", 300);
      expect(fb(h).map((f) => f.status)).toEqual(["done", "done"]);
      expect(h.stages()).toContain("REVIEW_FEEDBACK");
      expect(job(h).remediationAttempts).toBe(cycles + 1); // only the review fix spent one
      const first = impl(h).find((r) => r.prompt.includes("feedback:2"))!;
      expect(first.prompt).not.toContain("feedback:1"); // the command's directed hop carried the command alone
    }, 120_000);

    it("a question stays with its request: not re-sent by a job-page request, and a reviewer's reply on the thread is linked to it and queues it again", async () => {
      const h = await harness({ timing: FAST });
      await until(h, () => job(h).stage === "MERGING");
      const cycles = job(h).remediationAttempts;
      let asked = false, n = 0;
      h.claude.b.remediate = (cwd) => write(cwd, "src/due.js", `${FIXED}// pass ${++n}\n`);
      h.claude.b.remediation = () => asked
        ? { accepted: n ? [`feedback:${n === 1 ? 2 : 1}`] : [], rejected: [], unclear: [], summary: "done" }
        : (asked = true, { accepted: [], rejected: [], unclear: [{ id: "feedback:1", question: "Do you want UTC or local time here?" }], summary: "needs an answer" });
      h.github.inlineReview("make this work like the other one", { id: "rc:40" });
      await until(h, () => job(h).stage === "NEEDS_ATTENTION");
      expect(fb(h)[0]).toMatchObject({ status: "asked", note: "Do you want UTC or local time here?" });

      requestChanges(h.ctx.handle.db, job(h).id, "Also add a docstring", "dashboard");
      await until(h, () => fb(h)[1]?.status === "done" && job(h).stage === "MERGING", 300);
      expect(impl(h).at(-1)!.prompt).toContain("feedback:2");
      expect(impl(h).at(-1)!.prompt).not.toContain('"id": "feedback:1"'); // not among the findings (the earlier stop is still quoted as a past failure)
      expect(fb(h)[0]!.status).toBe("asked"); // still waiting: nothing re-asked

      h.github.humanComments("Use UTC", { id: "ic:900", parent: "rc:40", author: "sam", association: "COLLABORATOR" });
      await until(h, () => fb(h)[0]?.status === "done" && job(h).stage === "MERGING", 300);
      expect(impl(h).at(-1)!.prompt).toContain("Answer from @sam: Use UTC");
      expect(impl(h).at(-1)!.prompt).toContain("Do you want UTC or local time here?");
      expect(fb(h).find((f) => f.externalId === "ic:900")).toMatchObject({ status: "ignored", note: "answer to request #1" });
      expect(job(h).remediationAttempts).toBe(cycles + 1);
      expect(decisionKinds(h)).toContain("feedback.answered");
    }, 120_000);

    it("an answer given on the thread reaches the agent when the held job is resumed the generic way (retry, no resume stage), and the fix spends one cycle", async () => {
      const h = await harness({ timing: FAST });
      await until(h, () => job(h).stage === "MERGING");
      const cyclesBefore = job(h).remediationAttempts;
      let asked = false, n = 0;
      h.claude.b.remediate = (cwd) => write(cwd, "src/due.js", `${FIXED}// pass ${++n}\n`);
      h.claude.b.remediation = () => asked
        ? { accepted: ["feedback:1"], rejected: [], unclear: [], summary: "done" }
        : (asked = true, { accepted: [], rejected: [], unclear: [{ id: "feedback:1", question: "UTC or local time?" }], summary: "needs an answer" });
      h.github.inlineReview("make this work like the other one", { id: "rc:40" });
      await until(h, () => job(h).stage === "NEEDS_ATTENTION");
      h.github.humanComments("Use UTC", { id: "ic:901", parent: "rc:40", author: "sam", association: "COLLABORATOR" });
      retryJob(h.ctx.handle.db, job(h).id, "dashboard"); // what the dashboard's Retry does: no resumeAt
      expect(job(h).stage).toBe("CI_VALIDATION");
      await until(h, () => fb(h)[0]?.status === "done" && job(h).stage === "MERGING", 300);
      expect(fb(h)[0]!.status).toBe("done");
      const prompts = impl(h).filter((r) => r.prompt.includes("feedback:1"));
      expect(prompts).toHaveLength(2); // the question, then one fix: never a second pass for the same request
      expect(prompts.at(-1)!.prompt).toContain("Answer from @sam: Use UTC");
      expect(job(h).remediationAttempts).toBe(cyclesBefore + 2); // the cycle spent on the question stays counted, plus the fix: not reset
    }, 120_000);

    it("a question on a review summary (no thread) cannot be answered there: it is closed with the question recorded and the user is told to repeat the request", async () => {
      const h = await harness({ timing: FAST });
      await until(h, () => job(h).stage === "MERGING");
      let asked = false, n = 0;
      h.claude.b.remediate = (cwd) => write(cwd, "src/due.js", `${FIXED}// pass ${++n}\n`);
      h.claude.b.remediation = () => asked
        ? { accepted: ["feedback:2"], rejected: [], unclear: [], summary: "done" }
        : (asked = true, { accepted: [], rejected: [], unclear: [{ id: "feedback:1", question: "Which module do you mean?" }], summary: "needs an answer" });
      h.github.reviewSummary("make it consistent", { id: "rv:80" });
      await until(h, () => job(h).stage === "NEEDS_ATTENTION");
      expect(fb(h)[0]!.status).toBe("ignored");
      expect(fb(h)[0]!.note).toContain("Which module do you mean?");
      expect(job(h).lastError).toContain("no thread to answer on");
      expect(h.github.comments.some((c) => c.includes("Which module do you mean?") && c.includes("repeating the request"))).toBe(true);
      requestChanges(h.ctx.handle.db, job(h).id, "Make it consistent with src/todos.js", "dashboard");
      await until(h, () => fb(h)[1]?.status === "done" && job(h).stage === "MERGING", 300);
      expect(fb(h)[1]!.status).toBe("done");
      expect(impl(h).at(-1)!.prompt).not.toContain('"id": "feedback:1"'); // not among the findings (the earlier stop is still quoted as a past failure)
    }, 120_000);

    it("a review comment the implementer never handled is not reported as done: no 'Done' reply, and the row is closed as not applied", async () => {
      const h = await harness({ timing: FAST });
      await until(h, () => job(h).stage === "MERGING");
      h.claude.b.remediate = (cwd) => write(cwd, "src/due.js", `${FIXED}// something else\n`);
      h.claude.b.remediation = () => ({ accepted: [], rejected: [], unclear: [], summary: "changed something" });
      h.github.inlineReview("rename isOverdue to isPastDue", { id: "rc:90" });
      await until(h, () => fb(h)[0]?.status === "ignored" && job(h).stage === "MERGING", 300);
      expect(fb(h)[0]!.note).toContain("No change recorded for this request");
      expect(h.github.replies).toHaveLength(1);
      expect(h.github.replies[0]!.body).toContain("No change recorded");
      expect(h.github.replies[0]!.body).not.toContain("Done");
      expect(h.github.comments.find((c) => c.includes("with the requested changes"))).not.toContain("✓ Done");
    }, 120_000);

    it("review-feedback fixes share the fix-cycle cap: the fix after the cap stops the job with the usual exhaustion message", async () => {
      const h = await harness({ timing: FAST });
      await until(h, () => job(h).stage === "MERGING");
      const start = job(h).remediationAttempts;
      const cap = 3;
      let n = 0;
      h.claude.b.remediate = (cwd) => write(cwd, "src/due.js", `${FIXED}// round ${++n}\n`);
      h.claude.b.remediation = () => ({ accepted: [`feedback:${n}`], rejected: [], unclear: [], summary: `round ${n}` });
      for (let i = 1; i <= cap - start; i++) {
        h.github.inlineReview(`round ${i}`, { id: `rc:${50 + i}` });
        await until(h, () => fb(h).length === i && fb(h)[i - 1]!.status === "done" && job(h).stage === "MERGING", 300);
        expect(fb(h)[i - 1]!.status).toBe("done");
      }
      expect(job(h).remediationAttempts).toBe(cap);
      h.github.inlineReview("one more", { id: "rc:99" });
      await until(h, () => job(h).stage === "NEEDS_ATTENTION", 300);
      expect(job(h).lastError).toMatch(/remediation attempts exhausted \(3\)/);
      expect(job(h).remediationAttempts).toBe(cap);
    }, 180_000);

    it("trouble listing or replying to comments never stops delivery", async () => {
      const h = await harness({ timing: FAST });
      await until(h, () => job(h).stage === "MERGING");
      fixes(h);
      h.github.failures.push({ method: "prComments", times: 2, error: new GitHubError("rate limited", true) }, { method: "replyToThread", times: 5, error: new GitHubError("boom", true) });
      h.github.inlineReview("Please rename isOverdue to isPastDue", { id: "rc:77" });
      await until(h, () => fb(h)[0]?.status === "done" && job(h).stage === "MERGING");
      expect(fb(h)[0]!.status).toBe("done");
      expect(h.github.replies).toHaveLength(0); // the reply failed, the change was still pushed
      expect(sh(origin(h), "show", "factory/JAM-1:src/due.js")).toContain("isPastDue");
    });
  });

  it("refuses requests before the PR exists and after the job finished", async () => {
    const h = await harness({ timing: FAST });
    const id = job(h).id;
    expect(() => requestChanges(h.ctx.handle.db, id, "anything", "dashboard")).toThrow(JobError); // no PR yet
    await until(h, () => job(h).stage === "MERGING");
    expect(() => requestChanges(h.ctx.handle.db, id, "   ", "dashboard")).toThrow(/describe the change/);
    h.github.humanMerges(1);
    await until(h, () => job(h).stage === "COMPLETED");
    expect(() => requestChanges(h.ctx.handle.db, id, "one more thing", "dashboard")).toThrow(/finished/);
  });
});
