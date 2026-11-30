import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/config/load.js";
import { mergeRepoFile, parseRepoFile } from "../src/config/repo-file.js";
import { ProjectConfig, VisualCapture } from "../src/config/schema.js";
import { seedHomeConfig, upsertProject } from "../src/config/store.js";
import { captureFiles, captureVisual, visualSection, type CaptureDeps, type CaptureOptions, type ServerHandle, type VisualEvidence } from "../src/exec/visual.js";
import { fitPrBody } from "../src/delivery/handlers.js";
import { buildReport } from "../src/implement/handlers.js";
import { GITHUB_BODY_MAX } from "../src/github/client.js";
import { evidenceBranch, pushEvidenceBranch } from "../src/repo/evidence.js";
import { makeRepo, sh, tmp } from "./helpers/git-fixture.js";

const CFG = { start: "pnpm dev", url: "http://127.0.0.1:4173", routes: ["/", "/settings"], capture: "node capture.mjs" };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

describe("visualCapture config", () => {
  it("accepts a start command, a loopback URL with a port and relative routes", () => {
    expect(VisualCapture.parse(CFG)).toEqual(CFG);
    expect(VisualCapture.parse({ ...CFG, url: "http://localhost:3000/" }).url).toBe("http://localhost:3000/");
    expect(ProjectConfig.parse({ id: "p", name: "P", repository: "/x", visualCapture: CFG }).visualCapture).toEqual(CFG);
    expect(ProjectConfig.parse({ id: "p", name: "P", repository: "/x" }).visualCapture).toBeUndefined(); // opt-in
  });
  it.each([
    ["an external host", { url: "http://example.com:3000" }, /loopback only/],
    ["https", { url: "https://127.0.0.1:3000" }, /loopback only/],
    ["a URL without a port", { url: "http://localhost" }, /with a port/],
    ["a host that only starts like localhost", { url: "http://localhost.evil.com:3000" }, /loopback only/],
    ["a `..` route", { routes: ["/a/../../etc"] }, /without `\.\.`/],
    ["a route that is not relative", { routes: ["settings"] }, /starting with `\/`/],
    ["a protocol-relative route", { routes: ["//evil.com/x"] }, /starting with `\/`/],
    ["no routes", { routes: [] }, /too small|at least 1/i],
    ["too many routes", { routes: Array.from({ length: 11 }, (_, i) => `/r${i}`) }, /too big|at most 10/i],
    ["a duplicate route", { routes: ["/a", "/a"] }, /listed twice/],
    ["a start command over 500 characters", { start: "x".repeat(501) }, /too big|at most 500/i],
    ["a missing capture command", { capture: undefined }, /expected string|required/i],
  ])("rejects %s", (_n, over, msg) => {
    const r = VisualCapture.safeParse({ ...CFG, ...over });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toMatch(msg);
  });

  it(".software-factory.yml accepts it, rejects bad values with a path, and wins over projects.yaml for what it sets", () => {
    const text = `id: p\nvisualCapture:\n  start: pnpm dev\n  url: http://127.0.0.1:4173\n  routes: [/, /about]\n  capture: node cap.mjs\n`;
    const f = parseRepoFile(text, "p");
    expect(f.visualCapture?.routes).toEqual(["/", "/about"]);
    expect(() => parseRepoFile(text.replace("http://127.0.0.1:4173", "http://10.0.0.5:80"), "p")).toThrow(/visualCapture\.url/);
    expect(() => parseRepoFile(text.replace("[/, /about]", "[/../x]"), "p")).toThrow(ConfigError);
    expect(() => parseRepoFile(text + "  extra: 1\n", "p")).toThrow(/visualCapture/); // strict: a typo is an error
    const base = { name: "P", defaultBranch: "main", github: {}, commands: {}, allowLoopback: true, visualCapture: CFG };
    expect(mergeRepoFile(base, f).visualCapture?.routes).toEqual(["/", "/about"]);
    expect(mergeRepoFile(base, parseRepoFile("id: p\n", "p")).visualCapture).toEqual(CFG); // omitted: projects.yaml keeps it
    expect(mergeRepoFile({ ...base, visualCapture: undefined }, parseRepoFile("id: p\n", "p")).visualCapture).toBeUndefined();
  });

  it("is written to and read back from projects.yaml, and an edit that omits it keeps it", () => {
    const dir = seedHomeConfig(join(tmp(), "config"));
    const app = { id: "my-app", name: "My App", github: { repo: "me/my-app" }, linear: { teamKey: "ENG" }, commands: { test: "npm test" }, allowLoopback: true };
    const c1 = upsertProject({ ...app, visualCapture: CFG }, dir);
    expect(c1.projects.projects[0]!.visualCapture).toEqual(CFG);
    expect(upsertProject({ ...app, name: "Renamed" }, dir).projects.projects[0]!.visualCapture).toEqual(CFG);
    expect(() => upsertProject({ ...app, visualCapture: { ...CFG, url: "http://evil.example:80" } }, dir)).toThrow();
  });
});

// ---- the capture orchestration, with a spawn double and a git double: nothing real starts ----

interface Sig { cwd: string; args: string[]; env: NodeJS.ProcessEnv; signals: string[]; handle: ServerHandle }
function rig(o: { allowLoopback?: boolean; startExits?: boolean; ready?: (cwd: string) => boolean; captureExit?: (side: string) => number; skipFiles?: boolean; foreign?: boolean; installOk?: boolean; sandbox?: boolean } = {}) {
  const dir = tmp();
  const jobWorktree = join(dir, "job-wt");
  mkdirSync(jobWorktree);
  const gitCalls: { cwd: string; args: string[] }[] = [];
  const servers: Sig[] = [];
  const runs: { cwd: string; env: NodeJS.ProcessEnv; args: string[] }[] = [];
  const installs: string[] = [];
  let t = 0, live = false;
  const git: CaptureDeps["git"] = async (cwd, args) => {
    gitCalls.push({ cwd, args });
    if (args[0] === "worktree" && args[1] === "add") mkdirSync(args[3]!, { recursive: true });
    if (args[0] === "worktree" && args[1] === "remove") return "";
    if (args[0] === "rev-parse") return ".git";
    return "";
  };
  const deps: CaptureDeps = {
    git, available: () => o.sandbox ?? false, now: () => t, sleep: async (ms) => { t += ms; },
    spawn: ({ args, cwd, env }) => {
      const signals: string[] = [];
      live = true;
      const handle: ServerHandle = { exited: o.startExits ? Promise.resolve(1) : new Promise(() => {}), output: () => "boom: EADDRINUSE", killGroup: (s) => { signals.push(s); if (s === "SIGKILL") live = false; } };
      servers.push({ cwd, args, env, signals, handle });
      return handle;
    },
    // Nothing answers before our server is spawned (unless `foreign`), and not after its group was killed.
    probe: async () => (live ? (o.ready ? o.ready(servers.at(-1)!.cwd) : true) : (o.foreign ?? false)),
    run: async ({ cwd, env, args }) => {
      runs.push({ cwd, env, args });
      const side = env.SF_VISUAL_LABEL!;
      if (!o.skipFiles) for (const f of JSON.parse(env.SF_VISUAL_FILES!) as string[]) writeFileSync(join(env.SF_VISUAL_OUT!, f), PNG);
      const code = o.captureExit?.(side) ?? 0;
      return { exitCode: code, stdout: code ? "capture said no" : "", stderr: "", timedOut: false, cancelled: false, durationMs: 1 };
    },
    ...(o.installOk === undefined ? {} : { install: async (wt: string) => { installs.push(wt); return { kind: "install", command: "pnpm i", ok: o.installOk!, exitCode: o.installOk ? 0 : 1, timedOut: false, cancelled: false, durationMs: 1, tail: "ERR_PNPM_FETCH", sandboxed: true }; } }),
  };
  const opts: CaptureOptions = { config: CFG, allowLoopback: o.allowLoopback ?? true, repo: join(dir, "repo"), baseRef: "origin/main", jobWorktree, dir: join(dir, "visual"), profileDir: join(dir, "profiles"), sandbox: { required: false, home: dir }, timeoutMs: 1000 };
  return { dir, opts, deps, gitCalls, servers, runs, installs, jobWorktree };
}

describe("captureVisual", () => {
  it("does not run, starts nothing and says why when allowLoopback is false", async () => {
    const r = rig({ allowLoopback: false });
    const v = await captureVisual(r.opts, r.deps);
    expect(v.status).toBe("skipped");
    expect(v.reason).toMatch(/allowLoopback.*false/);
    expect(r.servers).toHaveLength(0); expect(r.runs).toHaveLength(0); expect(r.gitCalls).toHaveLength(0);
    const s = visualSection(v).join("\n");
    expect(s).toContain("**NOT RUN**"); expect(s).toMatch(/allowLoopback/); expect(s).not.toContain("PASS");
  });

  it("takes the before shots in a detached worktree at the base ref and the after shots in the job worktree, one after the other, then stops both process groups", async () => {
    const r = rig();
    const v = await captureVisual(r.opts, r.deps);
    const baseWt = join(r.opts.dir, "base");
    expect(r.gitCalls.find((c) => c.args[1] === "add")).toMatchObject({ cwd: r.opts.repo, args: ["worktree", "add", "--detach", baseWt, "origin/main"] });
    expect(r.servers.map((s) => s.cwd)).toEqual([baseWt, r.jobWorktree]);
    expect(r.runs.map((x) => [x.env.SF_VISUAL_LABEL, x.cwd])).toEqual([["before", baseWt], ["after", r.jobWorktree]]);
    expect(r.runs[0]!.env.SF_VISUAL_URL).toBe("http://127.0.0.1:4173");
    expect(JSON.parse(r.runs[0]!.env.SF_VISUAL_ROUTES!)).toEqual(["/", "/settings"]);
    expect(JSON.parse(r.runs[0]!.env.SF_VISUAL_FILES!)).toEqual(captureFiles(["/", "/settings"]));
    expect(r.servers.every((s) => s.signals.join() === "SIGTERM,SIGKILL")).toBe(true); // group killed, even though the app never exited
    expect(r.gitCalls.some((c) => c.args[0] === "worktree" && c.args[1] === "remove" && c.args[3] === baseWt)).toBe(true);
    expect(v.status).toBe("ok");
    expect(v.routes).toEqual([
      { route: "/", before: "before-01-root.png", after: "after-01-root.png" },
      { route: "/settings", before: "before-02-settings.png", after: "after-02-settings.png" },
    ]);
    expect(v.files.map((f) => f.name)).toEqual(["before-01-root.png", "before-02-settings.png", "after-01-root.png", "after-02-settings.png"]);
    expect(v.files.every((f) => existsSync(f.path))).toBe(true);
  });

  it("starts the app in the same sandbox machinery as project commands: network off, loopback on", async () => {
    const r = rig({ sandbox: true });
    await captureVisual(r.opts, r.deps);
    expect(r.servers[0]!.args.slice(0, 2)).toEqual(["-f", join(r.opts.profileDir, "sandbox-visual-before.sb")]);
    expect(r.servers[0]!.args.slice(-3)).toEqual(["/bin/sh", "-c", "pnpm dev"]);
    const profile = readFileSync(join(r.opts.profileDir, "sandbox-visual-before.sb"), "utf8");
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain('(allow network-bind (local ip "localhost:*"))');
    expect(profile).toContain(`(subpath ${JSON.stringify(join(r.opts.dir, "before"))})`); // the capture output dir is the one extra writable place
    expect(r.runs[0]!.args.slice(-3)).toEqual(["/bin/sh", "-c", "node capture.mjs"]);
  });

  it("installs in the base worktree first when the project has an install command", async () => {
    const r = rig({ installOk: true });
    await captureVisual(r.opts, r.deps);
    expect(r.installs).toEqual([join(r.opts.dir, "base")]); // the job worktree already has its dependencies
  });
  it("reports a failed install on the base branch as FAILED and still captures the after shots", async () => {
    const r = rig({ installOk: false });
    const v = await captureVisual(r.opts, r.deps);
    expect(v.status).toBe("failed");
    expect(v.failures[0]).toMatchObject({ side: "before", phase: "install" });
    expect(v.routes.every((x) => !x.before && x.after)).toBe(true);
    expect(r.servers).toHaveLength(1);
  });

  it("a start command that exits before the app answers is FAILED with the log tail, and its group is still killed", async () => {
    const r = rig({ startExits: true, ready: () => false });
    const v = await captureVisual(r.opts, r.deps);
    expect(v.status).toBe("failed");
    expect(v.failures.map((f) => [f.side, f.phase])).toEqual([["before", "start"], ["after", "start"]]);
    expect(v.failures[0]!.tail).toContain("EADDRINUSE");
    expect(r.servers.every((s) => s.signals.includes("SIGKILL"))).toBe(true);
    expect(r.runs).toHaveLength(0);
    const section = visualSection(v).join("\n");
    expect(section).toContain("**FAILED**"); expect(section).toContain("EADDRINUSE"); expect(section).not.toContain("PASS");
  });

  it("fails when something already answers at the URL before the start command runs, and captures nothing", async () => {
    const r = rig({ foreign: true });
    const v = await captureVisual(r.opts, r.deps);
    expect(v.status).toBe("failed");
    expect(v.failures.map((f) => f.phase)).toEqual(["start", "start"]);
    expect(v.failures[0]!.message).toMatch(/already answers.*port already in use/);
    expect(r.servers).toHaveLength(0); expect(r.runs).toHaveLength(0);
  });

  it("fails when the URL answers but the start process has exited (a foreign app answered), and captures nothing", async () => {
    const r = rig({ startExits: true, ready: () => true });
    const v = await captureVisual(r.opts, r.deps);
    expect(v.status).toBe("failed");
    expect(v.failures.map((f) => [f.side, f.phase])).toEqual([["before", "start"], ["after", "start"]]);
    expect(v.failures[0]!.message).toMatch(/exited, so the answer/);
    expect(r.runs).toHaveLength(0);
    expect(r.servers.every((s) => s.signals.includes("SIGKILL"))).toBe(true);
  });

  it("a URL that never answers times out as FAILED and the group is killed", async () => {
    const r = rig({ ready: () => false });
    const v = await captureVisual({ ...r.opts, readyTimeoutMs: 5000 }, r.deps);
    expect(v.failures.map((f) => f.phase)).toEqual(["ready", "ready"]);
    expect(v.failures[0]!.message).toMatch(/did not answer within 5s/);
    expect(r.servers.every((s) => s.signals.join() === "SIGTERM,SIGKILL")).toBe(true);
  });

  it("a failing capture command is FAILED with its output, and the group is killed", async () => {
    const r = rig({ captureExit: () => 3 });
    const v = await captureVisual(r.opts, r.deps);
    expect(v.status).toBe("failed");
    expect(v.failures[0]).toMatchObject({ phase: "capture", message: "the capture command exited with code 3" });
    expect(v.failures[0]!.tail).toContain("capture said no");
    expect(r.servers.every((s) => s.signals.includes("SIGKILL"))).toBe(true);
  });

  it("a capture that exits 0 without writing a picture per route is FAILED, not PASS", async () => {
    const r = rig({ skipFiles: true });
    const v = await captureVisual(r.opts, r.deps);
    expect(v.status).toBe("failed");
    expect(v.failures[0]!.message).toMatch(/did not produce a usable 01-root\.png.*missing/);
  });

  it("cancel while waiting for the app stops the process group and does not start the after run", async () => {
    const r = rig();
    const ac = new AbortController();
    const probe = async () => { ac.abort(); return false; };
    const v = await captureVisual({ ...r.opts, signal: ac.signal }, { ...r.deps, probe });
    expect(v.status).toBe("failed");
    expect(v.failures.map((f) => f.message).join()).toMatch(/cancelled/);
    expect(r.servers).toHaveLength(1);
    expect(r.servers[0]!.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(r.gitCalls.some((c) => c.args[1] === "remove")).toBe(true); // the base worktree is gone
  });

  it("removes the base worktree even when the capture throws", async () => {
    const r = rig();
    await expect(captureVisual(r.opts, { ...r.deps, run: async () => { throw new Error("kaboom"); } })).rejects.toThrow("kaboom");
    expect(r.servers[0]!.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(r.gitCalls.filter((c) => c.args[1] === "remove").length).toBeGreaterThanOrEqual(2);
  });
});

describe("the Visual evidence section and the PR body cap", () => {
  const input = (visual?: Parameters<typeof buildReport>[0]["visual"]) => ({
    key: "K-1", title: "T", url: "u", branch: "factory/K-1", base: "origin/main", stat: " 1 file changed", commits: "abc x", remediations: 0, rejected: [],
    results: [{ kind: "test" as const, command: "t", ok: true, exitCode: 0, timedOut: false, cancelled: false, durationMs: 1000, tail: "", sandboxed: true }], criteria: [{ id: "FR-1", met: true, evidence: "e" }], visual,
  });
  const ok: VisualEvidence = {
    status: "ok", failures: [], files: [],
    routes: [{ route: "/", before: "before-01-root.png", after: "after-01-root.png" }],
  };

  it("leaves the report exactly as before when the project has no visual capture", () => {
    const r = buildReport(input());
    expect(r).not.toMatch(/Visual evidence|raw=true/);
    expect(r).toBe(buildReport({ ...input(), visual: undefined }));
  });

  it("links each route's before and after (blob URLs, never embedded) and says who can see them", () => {
    const body = buildReport(input({ evidence: ok, branch: "factory/evidence/K-1", linkBase: "https://github.com/o/r/blob/factory/evidence/K-1" }));
    expect(body).toContain("Status: **PASS**");
    expect(body).toContain("[view](https://github.com/o/r/blob/factory/evidence/K-1/before-01-root.png?raw=true)");
    expect(body).toContain("[view](https://github.com/o/r/blob/factory/evidence/K-1/after-01-root.png?raw=true)");
    expect(body).toMatch(/render only for people with access to the repository/);
    expect(body).not.toMatch(/!\[|data:image|base64/);
    expect(body.indexOf("Visual evidence")).toBeLessThan(body.indexOf("## Changes")); // before what the cap cuts first
  });

  it("a route with a missing picture is FAILED even if the overall run reported ok", () => {
    const s = visualSection({ ...ok, routes: [{ route: "/", before: "before-01-root.png" }] }).join("\n");
    expect(s).toMatch(/\| FAILED \|/);
  });

  it("clips a huge section, keeps fences balanced, and the PR body stays under the cap with summary and footer intact", () => {
    const failures = Array.from({ length: 60 }, (_, i) => ({ side: "after" as const, phase: "capture" as const, message: `m${i}`, tail: `line\n\`\`\`\n${"x".repeat(5000)}` }));
    const big: VisualEvidence = { status: "failed", routes: Array.from({ length: 10 }, (_, i) => ({ route: `/r${i}` })), failures, files: [] };
    const section = visualSection(big).join("\n");
    expect(section.length).toBeLessThan(8300);
    expect((section.match(/```/g) ?? []).length % 2).toBe(0);
    expect(section).toMatch(/Visual evidence truncated/);
    const report = buildReport({ ...input({ evidence: big }), stat: "s".repeat(200_000) });
    const body = fitPrBody({ summary: "## Summary\nDid the thing.\n\n", report, human: "", footer: "\n\n---\nFOOTER-KEPT" });
    expect(body.length).toBeLessThanOrEqual(GITHUB_BODY_MAX);
    expect(body.startsWith("## Summary\nDid the thing.")).toBe(true);
    expect(body.endsWith("FOOTER-KEPT")).toBe(true);
    expect(body).toContain("Visual evidence");
  });
});

describe("the evidence branch", () => {
  it("is always factory/evidence/<KEY>, with unsafe characters replaced", () => {
    expect(evidenceBranch("Software-Factory-98")).toBe("factory/evidence/Software-Factory-98");
    expect(evidenceBranch("a b/../c")).toBe("factory/evidence/a-b-.-c");
    expect(evidenceBranch("..")).toBe("factory/evidence/job");
  });

  it("pushes only the PNGs to their own branch (never the change branch or main), and a retry is a fast-forward", async () => {
    const { repo } = makeRepo({ "a.txt": "1\n" });
    const origin = join(repo, "..", "origin.git");
    sh(repo, "checkout", "-q", "-b", "factory/K-1");
    const png = join(tmp(), "x.png");
    writeFileSync(png, PNG);
    const scratch = join(tmp(), "evidence-wt");
    const mainBefore = sh(origin, "rev-parse", "main");
    const o = { repo, scratch, branch: "factory/evidence/K-1", files: [{ name: "before-01-root.png", path: png }], defaultBranch: "main", env: {} };
    expect(await pushEvidenceBranch(o)).toEqual({ pushed: true });
    expect(sh(origin, "ls-tree", "--name-only", "factory/evidence/K-1")).toBe("before-01-root.png");
    expect(sh(origin, "rev-parse", "main")).toBe(mainBefore);
    expect(sh(origin, "branch", "--list", "factory/K-1")).toBe(""); // the change branch is not touched
    expect(existsSync(scratch)).toBe(false); // scratch worktree gone
    expect(sh(repo, "branch", "--list", "factory/evidence/*")).toBe(""); // and no leftover local branch
    // same files again: nothing new to push; changed files: a second commit on top (no force)
    expect(await pushEvidenceBranch(o)).toEqual({ pushed: false });
    writeFileSync(png, Buffer.concat([PNG, Buffer.from("more")]));
    expect(await pushEvidenceBranch(o)).toEqual({ pushed: true });
    expect(sh(origin, "rev-list", "--count", "factory/evidence/K-1")).toBe("2");
  });

  it("refuses anything that is not a safe PNG file name, and a branch outside factory/", async () => {
    const { repo } = makeRepo();
    const base = { repo, scratch: join(tmp(), "wt"), defaultBranch: "main", env: {} };
    await expect(pushEvidenceBranch({ ...base, branch: "factory/evidence/K", files: [{ name: "../x.png", path: "/x" }] })).rejects.toThrow(/unsafe file name/);
    const png = join(tmp(), "x.png"); writeFileSync(png, PNG);
    await expect(pushEvidenceBranch({ ...base, branch: "main", files: [{ name: "a.png", path: png }] })).rejects.toThrow(/only factory\/\* branches/);
  });
});

describe("agents gain no way to run the capture", () => {
  it("keeps CommandKind and factory-exec's allowed kinds exactly as they were", () => {
    expect(readFileSync("src/exec/commands.ts", "utf8")).toContain('export type CommandKind = "install" | "build" | "test" | "lint" | "typecheck" | "visual";');
    expect(readFileSync("src/exec/factory-exec.ts", "utf8")).toContain("allowed: test, lint, typecheck, build, install, visual");
    for (const f of ["src/exec/factory-exec.ts", "src/agents/permissions.ts", "src/implement/prompts.ts"]) expect(readFileSync(f, "utf8")).not.toMatch(/visualCapture|SF_VISUAL|exec\/visual/);
  });
});
