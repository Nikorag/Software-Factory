import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createGhClient, GitHubError, type GhExec } from "../src/github/client.js";
import { PushRejected, pushBranch } from "../src/repo/push.js";
import { GitError, type GitFn } from "../src/repo/git.js";

const pr = (o: Record<string, unknown> = {}) => ({ number: 5, url: "https://github.com/o/r/pull/5", title: "T", state: "OPEN", isDraft: false, headRefName: "factory/JAM-1", headRefOid: "abc", baseRefName: "main", mergedAt: null, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "", ...o });
const fake = (responses: Record<string, string | Error>) => {
  const calls: string[][] = [];
  const run: GhExec = async (args) => {
    calls.push(args);
    const key = Object.keys(responses).find((k) => args.join(" ").includes(k));
    const r = key ? responses[key]! : "";
    if (r instanceof Error) throw r;
    return r;
  };
  return { run, calls };
};

describe("createGhClient (argument building and parsing; verified field names from real gh 2.105 output)", () => {
  it("prComments reads conversation, inline and review comments (every page), with their author_association, oldest first", async () => {
    const { run, calls } = fake({
      "issues/5/comments": `{"id":11,"author":"jamie","association":"OWNER","body":"/factory tidy up","url":"u1","createdAt":"2026-11-27T10:00:02Z"}\n`,
      "pulls/5/comments": `{"id":22,"author":"sam","association":"COLLABORATOR","body":"/software-factory rename","url":"u2","createdAt":"2026-11-27T10:00:01Z","path":"src/a.ts","line":7}\n`,
      "pulls/5/reviews": `{"id":33,"author":"bot","association":"NONE","body":"","url":"u3","createdAt":"2026-11-27T10:00:03Z"}\n`,
    });
    const list = await createGhClient({ run }).prComments("o/r", 5);
    expect(list.map((c) => c.id)).toEqual(["rc:22", "ic:11", "rv:33"]);
    expect(list[0]).toMatchObject({ author: "sam", association: "COLLABORATOR", path: "src/a.ts", line: 7, body: "/software-factory rename" });
    expect(list[1]).toMatchObject({ path: null, line: null });
    for (const c of calls) expect(c.slice(0, 2)).toEqual(["api", "--paginate"]);
    expect(calls.map((c) => c[2])).toEqual(["repos/o/r/issues/5/comments", "repos/o/r/pulls/5/comments", "repos/o/r/pulls/5/reviews"]);
  });
  it("listPrCommits reads every page of the PR's commits with the commit author's email and name", async () => {
    const { run, calls } = fake({ "pulls/5/commits": `{"sha":"a1","email":"factory@localhost","name":"Software Factory"}\n{"sha":"b2","email":"jamie@example.com","name":"Jamie"}\n\n{"sha":"c3","email":"","name":""}\n` });
    const list = await createGhClient({ run }).listPrCommits("o/r", 5);
    expect(list).toEqual([{ sha: "a1", email: "factory@localhost", name: "Software Factory" }, { sha: "b2", email: "jamie@example.com", name: "Jamie" }, { sha: "c3", email: "", name: "" }]);
    expect(calls[0]!.slice(0, 3)).toEqual(["api", "--paginate", "repos/o/r/pulls/5/commits"]);
  });
  it("listPrCommits returns [] for no commits and raises a classified error when gh fails", async () => {
    expect(await createGhClient({ run: fake({}).run }).listPrCommits("o/r", 5)).toEqual([]);
    await expect(createGhClient({ run: fake({ "pulls/5/commits": new Error("HTTP 404") }).run }).listPrCommits("o/r", 5)).rejects.toBeInstanceOf(GitHubError);
  });
  it("prComments carries a thread reply's parent and a review summary's state; the jq asks GitHub for them", async () => {
    const { run, calls } = fake({
      "pulls/5/comments": `{"id":23,"author":"sam","association":"MEMBER","body":"and here too","url":"u","createdAt":"2026-11-27T10:00:01Z","path":"src/a.ts","line":9,"parent":22}\n`,
      "pulls/5/reviews": `{"id":34,"author":"sam","association":"MEMBER","body":"please change","url":"u","createdAt":"2026-11-27T10:00:02Z","state":"CHANGES_REQUESTED"}\n`,
    });
    const list = await createGhClient({ run }).prComments("o/r", 5);
    expect(list.find((c) => c.id === "rc:23")).toMatchObject({ parent: "rc:22", path: "src/a.ts", line: 9 });
    expect(list.find((c) => c.id === "rv:34")).toMatchObject({ state: "CHANGES_REQUESTED" });
    expect(list.find((c) => c.id === "rv:34")!.parent).toBeUndefined();
    expect(calls.find((c) => c[2] === "repos/o/r/pulls/5/comments")!.join(" ")).toContain("in_reply_to_id");
    expect(calls.find((c) => c[2] === "repos/o/r/pulls/5/reviews")!.join(" ")).toContain("state");
  });
  it("replyToThread posts to the replies endpoint of an inline comment, and nothing else", async () => {
    const { run, calls } = fake({});
    const c = createGhClient({ run });
    await c.replyToThread("o/r", 5, "rc:77", "Done in abc.");
    expect(calls).toEqual([["api", "--method", "POST", "repos/o/r/pulls/5/comments/77/replies", "-f", "body=Done in abc."]]);
    await expect(c.replyToThread("o/r", 5, "rv:9", "x")).rejects.toThrow(/only inline review comments/); // a review summary has no thread
    await expect(c.replyToThread("o/r", 5, "ic:9", "x")).rejects.toBeInstanceOf(GitHubError);
    expect(calls).toHaveLength(1);
    // Nothing on the client can resolve, dismiss, approve or merge.
    expect(Object.keys(c).filter((k) => /resolve|dismiss|approve|merge/i.test(k))).toEqual([]);
  });
  it("findPr asks for the head branch across all states, prefers the open PR, and ignores other branches", async () => {
    const { run, calls } = fake({ "pr list": JSON.stringify([pr({ number: 3, state: "CLOSED" }), pr({ number: 9 }), pr({ number: 4, headRefName: "other" })]) });
    const p = await createGhClient({ run }).findPr("o/r", "factory/JAM-1");
    expect(p).toMatchObject({ number: 9, state: "OPEN" });
    expect(calls[0]).toEqual(expect.arrayContaining(["--repo", "o/r", "--head", "factory/JAM-1", "--state", "all"]));
    expect(await createGhClient({ run: fake({ "pr list": "[]" }).run }).findPr("o/r", "x")).toBeNull();
  });
  it("createPr passes head/base/title and the body via a file (never on the command line), then returns the parsed PR", async () => {
    const seen: { args: string[]; body?: string }[] = [];
    const run: GhExec = async (args) => {
      if (args[1] === "create") { seen.push({ args, body: readFileSync(args[args.indexOf("--body-file") + 1]!, "utf8") }); return "https://github.com/o/r/pull/5\n"; }
      return JSON.stringify(pr());
    };
    const out = await createGhClient({ run }).createPr("o/r", { head: "factory/JAM-1", base: "main", title: "JAM-1: t", body: "SECRET-LOOKING BODY with `backticks` and $(subshell)" });
    expect(out.number).toBe(5);
    const create = seen[0]!;
    expect(create.args).toEqual(expect.arrayContaining(["--repo", "o/r", "--head", "factory/JAM-1", "--base", "main", "--title", "JAM-1: t"]));
    expect(create.args.join(" ")).not.toContain("SECRET-LOOKING BODY");
    expect(create.body).toContain("$(subshell)");
  });
  it("never sends GitHub a body over its 65,536-character cap: createPr and commentOnPr clamp it and say so", async () => {
    const sent: string[] = [];
    const run: GhExec = async (args) => {
      if (args[1] === "create") { sent.push(readFileSync(args[args.indexOf("--body-file") + 1]!, "utf8")); return "https://github.com/o/r/pull/5\n"; }
      if (args[1] === "comment") { sent.push(args[args.indexOf("--body") + 1]!); return ""; }
      return JSON.stringify(pr());
    };
    const huge = "line of the report\n".repeat(10_000); // 190,000 characters
    const c = createGhClient({ run });
    await c.createPr("o/r", { head: "h", base: "main", title: "t", body: huge });
    await c.commentOnPr("o/r", 5, huge);
    await c.commentOnPr("o/r", 5, "short comment");
    expect(sent).toHaveLength(3);
    for (const b of sent.slice(0, 2)) { expect(b.length).toBeLessThanOrEqual(60_000); expect(b).toContain("truncated by the Software Factory"); }
    expect(sent[2]).toBe("short comment");
  });
  it("createPr is idempotent: 'already exists' (GitHub created it despite an earlier error, seen live) returns that PR", async () => {
    const run: GhExec = async (args) => {
      if (args[1] === "create") throw Object.assign(new Error("exit 1"), { stderr: 'a pull request for branch "factory/x" into branch "main" already exists:\nhttps://github.com/o/r/pull/113' });
      return JSON.stringify(pr({ number: 113, url: "https://github.com/o/r/pull/113" }));
    };
    expect(await createGhClient({ run }).createPr("o/r", { head: "factory/x", base: "main", title: "t", body: "b" })).toMatchObject({ number: 113, state: "OPEN" });
    const other: GhExec = async (args) => { if (args[1] === "create") throw Object.assign(new Error("x"), { stderr: "HTTP 403 forbidden" }); return "{}"; };
    await expect(createGhClient({ run: other }).createPr("o/r", { head: "h", base: "m", title: "t", body: "b" })).rejects.toThrow(/403/); // other errors still surface
  });
  it("parses checks, and treats 'no checks reported' (a repo without CI) as an empty list, not an error", async () => {
    const c = await createGhClient({ run: fake({ "pr checks": JSON.stringify([{ name: "app", state: "SUCCESS", bucket: "pass", link: "https://github.com/o/r/actions/runs/1/job/2", workflow: "CI" }]) }).run }).checks("o/r", 5);
    expect(c).toEqual([{ name: "app", workflow: "CI", bucket: "pass", state: "SUCCESS", link: "https://github.com/o/r/actions/runs/1/job/2" }]);
    const none = Object.assign(new Error("exit 1"), { stderr: "no checks reported on the 'factory/JAM-1' branch" });
    expect(await createGhClient({ run: fake({ "pr checks": none }).run }).checks("o/r", 5)).toEqual([]);
  });
  it("classifies errors: network/rate-limit retryable, auth/not-found not, and tokens never appear in messages", async () => {
    const mk = (msg: string) => createGhClient({ run: fake({ "pr view": Object.assign(new Error(msg), { stderr: msg }) }).run }).getPr("o/r", 1).catch((e) => e as GitHubError) as Promise<GitHubError>;
    expect((await mk("HTTP 503: Service Unavailable"))).toMatchObject({ retryable: true });
    expect((await mk("API rate limit exceeded"))).toMatchObject({ retryable: true });
    expect((await mk("could not resolve host: api.github.com"))).toMatchObject({ retryable: true });
    expect((await mk("pull request create failed: GraphQL: Something went wrong while executing your query on 2026-11-25T15:56:21Z. Please include `C460:362C9C` when reporting this issue."))).toMatchObject({ retryable: true }); // seen live
    expect((await mk("HTTP 500 Internal Server Error"))).toMatchObject({ retryable: true });
    expect((await mk("HTTP 404: Not Found"))).toMatchObject({ retryable: false });
    expect((await mk("HTTP 401 bad credentials"))).toMatchObject({ retryable: false });
    const leak = await mk("failed with token ghp_" + "a".repeat(36));
    expect(leak.message).not.toContain("ghp_a");
  });
  it("extracts run and job ids from a check link to fetch the failed log, and bounds its size", async () => {
    const { run, calls } = fake({ "run view": "x".repeat(20_000) });
    const log = await createGhClient({ run }).failedLog("o/r", { name: "app", workflow: "CI", bucket: "fail", state: "FAILURE", link: "https://github.com/o/r/actions/runs/123/job/456" });
    expect(calls[0]).toEqual(expect.arrayContaining(["run", "view", "123", "--job", "456", "--log-failed"]));
    expect(log.length).toBeLessThan(6100);
    expect(await createGhClient({ run }).failedLog("o/r", { name: "n", workflow: "", bucket: "fail", state: "", link: "https://example.com/nothing" })).toBe("");
  });
  it("never issues a merge-related gh command, whatever is called", async () => {
    const { run, calls } = fake({ "pr list": "[]", "pr view": JSON.stringify(pr()), "pr checks": "[]", "pr create": "https://github.com/o/r/pull/5" });
    const c = createGhClient({ run });
    await c.findPr("o/r", "b"); await c.getPr("o/r", 1); await c.checks("o/r", 1); await c.createPr("o/r", { head: "h", base: "m", title: "t", body: "b" }); await c.commentOnPr("o/r", 1, "hi");
    expect(calls.flat()).not.toContain("merge");
    expect(Object.keys(c)).not.toContain("merge");
  });
});

describe("pushBranch (the only way anything reaches the remote)", () => {
  const rec = () => { const calls: { args: string[]; opts?: unknown }[] = []; const git: GitFn = async (_c, args, opts) => { calls.push({ args, opts }); return ""; }; return { git, calls }; };
  it("pushes exactly one explicit factory branch refspec, protecting the default branch", async () => {
    const { git, calls } = rec();
    await pushBranch("/wt", "factory/JAM-1", { defaultBranch: "main", git });
    expect(calls[0]!.args).toEqual(["push", "--set-upstream", "origin", "factory/JAM-1:factory/JAM-1"]);
    expect((calls[0]!.opts as { protectedBranches: string[] }).protectedBranches).toEqual(["main"]);
    expect(calls[0]!.args.join(" ")).not.toMatch(/--force|-f\b|\+/);
  });
  it("refuses the default branch and anything outside factory/*", async () => {
    const { git, calls } = rec();
    for (const b of ["main", "feature/x", "factory", "release"]) await expect(pushBranch("/wt", b, { defaultBranch: "main", git })).rejects.toBeInstanceOf(PushRejected);
    expect(calls).toHaveLength(0);
  });
  it("turns a non-fast-forward rejection into PushRejected (never retried, never forced) and passes other errors through", async () => {
    const reject: GitFn = async () => { throw new GitError("git push failed: ! [rejected] factory/JAM-1 (fetch first)", []); };
    await expect(pushBranch("/wt", "factory/JAM-1", { defaultBranch: "main", git: reject })).rejects.toThrow(/never force-pushes/);
    const net: GitFn = async () => { throw new GitError("git push failed: Could not resolve host", []); };
    await expect(pushBranch("/wt", "factory/JAM-1", { defaultBranch: "main", git: net })).rejects.toBeInstanceOf(GitError);
  });
});
