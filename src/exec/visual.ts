import { spawn as nodeSpawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { agentEnv } from "../agents/env.js";
import { trackChild } from "../agents/children.js";
import { runProcess, type RunResult } from "../agents/process.js";
import type { VisualCapture } from "../config/schema.js";
import { clipText } from "../github/client.js";
import type { GitFn } from "../repo/git.js";
import { type CommandResult, SandboxUnavailable, tailOf } from "./commands.js";
import { sandboxAvailable, sandboxPrefix, type SandboxOptions } from "./sandbox.js";

/**
 * Visual evidence (ADR 0019): for a project that opts in, start its app inside the sandbox (network off, loopback on), run the project's own
 * capture command against it, and stop the app again, once on the base branch ("before") and once on the change ("after").
 *
 * This is NOT a CommandKind and not something an agent can run: only the final-validation stage calls it, with commands from trusted config.
 * The factory has no browser; the project's capture command takes the pictures.
 */

const MAX_PNG_BYTES = 5 * 1024 * 1024;
const TAIL_CHARS = 1500;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type VisualSide = "before" | "after";
export interface VisualFailure { side: VisualSide; phase: "install" | "start" | "ready" | "capture"; message: string; tail: string }
export interface VisualShot { route: string; before?: string; after?: string } // file names as pushed (flat, safe characters)
export interface VisualEvidence {
  status: "ok" | "failed" | "skipped";
  reason?: string; // why it did not run (skipped)
  routes: VisualShot[];
  failures: VisualFailure[];
  files: { name: string; path: string }[]; // every verified PNG, to be pushed to the evidence branch
}

/** The server process as the orchestration sees it: injectable so tests start nothing. */
export interface ServerHandle { exited: Promise<number | null>; output(): string; killGroup(sig: NodeJS.Signals): void }
export type SpawnServer = (o: { cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }) => ServerHandle;

/** Long-lived child in its own process group, tracked like every other child (a shutdown or crash kills it). Output is kept as a bounded tail. */
export const spawnServer: SpawnServer = (o) => {
  let out = "";
  const add = (d: Buffer | string) => { out = (out + d.toString()).slice(-16_000); };
  let child: ReturnType<typeof nodeSpawn> | undefined;
  let untrack = () => {};
  const killGroup = (sig: NodeJS.Signals) => { try { if (child?.pid) process.kill(-child.pid, sig); } catch { /* already gone */ } };
  const exited = new Promise<number | null>((resolve) => {
    try {
      child = nodeSpawn(o.cmd, o.args, { cwd: o.cwd, env: o.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) { add(`could not start: ${(e as Error).message}`); return resolve(null); }
    if (child.pid) untrack = trackChild(child.pid, o.cmd);
    child.stdout!.on("data", add);
    child.stderr!.on("data", (d: Buffer) => add(`[stderr] ${d}`));
    child.on("error", (e) => { add(`could not start: ${e.message}`); untrack(); resolve(null); });
    child.on("close", (code) => { killGroup("SIGKILL"); untrack(); resolve(code); }); // nothing in the group outlives the leader
  });
  return { exited, output: () => out, killGroup };
};

const realProbe = async (url: string): Promise<boolean> => {
  try { await fetch(url, { signal: AbortSignal.timeout(2000), redirect: "manual" }); return true; } catch { return false; } // any HTTP answer means the server is up
};

export interface CaptureOptions {
  config: VisualCapture;
  allowLoopback: boolean;
  repo: string; // the project's checkout (the base worktree is added to it)
  baseRef: string; // the job's base ref
  jobWorktree: string;
  dir: string; // <jobs>/<id>/visual: base worktree, per-side output, log files
  profileDir: string;
  sandbox: { required?: boolean; readAllow?: string[]; writeAllow?: string[]; home?: string };
  timeoutMs: number; // the capture command
  readyTimeoutMs?: number; // the app answering at the URL (default 60 s)
  signal?: AbortSignal;
}
export interface CaptureDeps {
  git: GitFn;
  spawn?: SpawnServer;
  run?: typeof runProcess;
  probe?: (url: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
  available?: () => boolean;
  /** Installs dependencies in the base worktree (the project's install command, with network), when the project has one. */
  install?: (worktree: string) => Promise<CommandResult>;
  graceMs?: number; // SIGTERM -> SIGKILL
}

const slugOf = (route: string, i: number): string => `${String(i + 1).padStart(2, "0")}-${route.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "root"}.png`;
/** The file the capture command must write for each route, in route order. */
export const captureFiles = (routes: readonly string[]): string[] => routes.map(slugOf);

const isPng = (file: string): string | undefined => {
  try {
    const size = statSync(file).size;
    if (size > MAX_PNG_BYTES) return `larger than ${MAX_PNG_BYTES / 1024 / 1024} MB`;
    const fd = openSync(file, "r");
    try { const b = Buffer.alloc(8); readSync(fd, b, 0, 8, 0); return b.equals(PNG_MAGIC) ? undefined : "not a PNG"; } finally { closeSync(fd); }
  } catch { return "missing"; }
};

async function stopServer(h: ServerHandle, d: Required<Pick<CaptureDeps, "sleep">> & { graceMs: number }): Promise<void> {
  h.killGroup("SIGTERM");
  await Promise.race([h.exited, d.sleep(d.graceMs)]);
  h.killGroup("SIGKILL"); // never depends on the app exiting cleanly: whatever is left in the group goes now
}

type SideOutcome = { ok: true; shots: { route: string; file: string; path: string }[] } | { ok: false; failure: VisualFailure };

/** One side: (install), start the app, wait for the URL, capture, and ALWAYS stop the process group. */
async function runSide(side: VisualSide, worktree: string, o: CaptureOptions, d: CaptureDeps, gitCommonDir: string): Promise<SideOutcome> {
  const spawnIt = d.spawn ?? spawnServer, run = d.run ?? runProcess, probe = d.probe ?? realProbe;
  const sleep = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = d.now ?? Date.now;
  const fail = (phase: VisualFailure["phase"], message: string, tail = ""): SideOutcome => ({ ok: false, failure: { side, phase, message, tail: tailOf(tail, TAIL_CHARS) } });
  const out = join(o.dir, side);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  if (side === "before" && d.install) {
    const r = await d.install(worktree);
    if (!r.ok) return fail("install", `dependency install failed on the base branch (\`${r.command}\`)`, r.tail);
  }
  const useSandbox = (d.available ?? sandboxAvailable)();
  if (!useSandbox && (o.sandbox.required ?? true)) throw new SandboxUnavailable();
  const cacheDir = join(o.profileDir, "cache");
  if (useSandbox) mkdirSync(cacheDir, { recursive: true });
  const opts: SandboxOptions = { worktree, network: false, loopback: true, home: o.sandbox.home, readAllow: o.sandbox.readAllow, gitCommonDir, writeDirs: useSandbox ? [cacheDir, out] : undefined };
  const prefix = useSandbox ? sandboxPrefix(opts, join(o.profileDir, `sandbox-visual-${side}.sb`)) : [];
  const files = captureFiles(o.config.routes);
  const env = agentEnv(process.env, {
    NO_COLOR: "1", FORCE_COLOR: "0",
    ...(useSandbox ? { TURBO_CACHE_DIR: join(cacheDir, "turbo"), NX_CACHE_DIRECTORY: join(cacheDir, "nx") } : {}),
    SF_VISUAL_URL: o.config.url.replace(/\/$/, ""), SF_VISUAL_ROUTES: JSON.stringify(o.config.routes), SF_VISUAL_FILES: JSON.stringify(files), SF_VISUAL_OUT: out, SF_VISUAL_LABEL: side,
  });
  // Something already answering means the readiness check below could not tell our app from a foreign one: never capture that.
  if (await probe(o.config.url)) return fail("start", `${o.config.url} already answers before the start command ran (port already in use), so the screenshots could not be proven to come from this project's app`);
  const server = spawnIt({ cmd: (prefix[0] ?? "/bin/sh"), args: [...prefix.slice(1), ...(prefix.length ? ["/bin/sh"] : []), "-c", o.config.start], cwd: worktree, env });
  let exited = false;
  void server.exited.then(() => { exited = true; });
  try {
    const readyBy = now() + (o.readyTimeoutMs ?? 60_000);
    for (;;) {
      if (o.signal?.aborted) return fail("ready", "cancelled while waiting for the app", server.output());
      if (exited) return fail("start", "the start command exited before the app answered", server.output());
      if (await probe(o.config.url)) {
        await Promise.race([server.exited, Promise.resolve()]); // let an exit that raced the answer register
        if (exited) return fail("start", "the start command exited, so the answer at the URL is not from the app it started", server.output());
        break;
      }
      if (now() >= readyBy) return fail("ready", `${o.config.url} did not answer within ${Math.round((o.readyTimeoutMs ?? 60_000) / 1000)}s`, server.output());
      await sleep(500);
    }
    const r: RunResult = await run({
      cmd: prefix[0] ?? "/bin/sh", args: [...prefix.slice(1), ...(prefix.length ? ["/bin/sh"] : []), "-c", o.config.capture], cwd: worktree, env, stdin: "", timeoutMs: o.timeoutMs, signal: o.signal,
      logFile: join(o.dir, "logs", `${side}-capture.log`),
    });
    if (r.spawnError !== undefined || r.timedOut || r.cancelled || r.exitCode !== 0) {
      const why = r.spawnError !== undefined ? "could not start" : r.timedOut ? "timed out" : r.cancelled ? "was cancelled" : `exited with code ${r.exitCode}`;
      return fail("capture", `the capture command ${why}`, `${r.spawnError ?? ""}${r.stdout}${r.stderr ? `\n[stderr]\n${r.stderr}` : ""}`);
    }
    const shots: { route: string; file: string; path: string }[] = [];
    for (const [i, route] of o.config.routes.entries()) {
      const path = join(out, files[i]!);
      const bad = isPng(path);
      if (bad) return fail("capture", `the capture command did not produce a usable ${files[i]} for ${route} (${bad})`, "");
      shots.push({ route, file: files[i]!, path });
    }
    return { ok: true, shots };
  } finally {
    await stopServer(server, { sleep, graceMs: d.graceMs ?? 3000 });
  }
}

/**
 * Before shots from a detached worktree at the job's base ref, after shots from the job's worktree, one after the other (one port). The base
 * worktree is always removed. Never throws for a project problem: that is reported in the evidence. (A required sandbox that is missing does throw.)
 */
export async function captureVisual(o: CaptureOptions, d: CaptureDeps): Promise<VisualEvidence> {
  const skip = (reason: string): VisualEvidence => ({ status: "skipped", reason, routes: [], failures: [], files: [] });
  if (!o.allowLoopback) return skip("`allowLoopback` is false for this project: the app needs TCP on this machine (loopback), which the sandbox denies unless the project opts in. Nothing was started.");
  const failures: VisualFailure[] = [];
  const shots = new Map<VisualSide, { route: string; file: string; path: string }[]>();
  const baseWt = join(o.dir, "base");
  const common = async (wt: string) => { const g = await d.git(wt, ["rev-parse", "--git-common-dir"]); return g.startsWith("/") ? g : join(wt, g); };
  const record = (side: VisualSide, r: SideOutcome) => { if (r.ok) shots.set(side, r.shots); else failures.push(r.failure); };
  mkdirSync(o.dir, { recursive: true });
  try {
    try { await d.git(o.repo, ["worktree", "remove", "--force", baseWt]); } catch { rmSync(baseWt, { recursive: true, force: true }); }
    await d.git(o.repo, ["worktree", "prune"]).catch(() => undefined);
    let baseOk = true;
    try { await d.git(o.repo, ["worktree", "add", "--detach", baseWt, o.baseRef]); } catch (e) {
      baseOk = false;
      failures.push({ side: "before", phase: "start", message: `could not check out the base ref ${o.baseRef}`, tail: tailOf((e as Error).message, TAIL_CHARS) });
    }
    if (baseOk) record("before", await runSide("before", baseWt, o, d, await common(baseWt)));
    if (o.signal?.aborted) failures.push({ side: "after", phase: "start", message: "cancelled before the after screenshots", tail: "" });
    else record("after", await runSide("after", o.jobWorktree, o, d, await common(o.jobWorktree)));
  } finally {
    if (existsSync(baseWt)) {
      await d.git(o.repo, ["worktree", "remove", "--force", baseWt]).catch(() => rmSync(baseWt, { recursive: true, force: true }));
      await d.git(o.repo, ["worktree", "prune"]).catch(() => undefined);
    }
  }
  const routes: VisualShot[] = o.config.routes.map((route) => ({
    route,
    ...(shots.get("before")?.find((s) => s.route === route) ? { before: `before-${captureFiles(o.config.routes)[o.config.routes.indexOf(route)]}` } : {}),
    ...(shots.get("after")?.find((s) => s.route === route) ? { after: `after-${captureFiles(o.config.routes)[o.config.routes.indexOf(route)]}` } : {}),
  }));
  const files = (["before", "after"] as const).flatMap((side) => (shots.get(side) ?? []).map((s) => ({ name: `${side}-${s.file}`, path: s.path })));
  return { status: failures.length || routes.some((r) => !r.before || !r.after) ? "failed" : "ok", routes, failures, files };
}

const MAX_SECTION = 8000;
const fence = (s: string) => s.replace(/```/g, "ʼʼʼ");

/**
 * The "Visual evidence" part of the completion report: each route's before and after links and a status, or why nothing ran, or what failed
 * with a bounded log tail. A failure is always FAILED, never PASS. Images are linked (`?raw=true`), never embedded. `linkBase` is
 * `https://github.com/<repo>/blob/<evidence branch>`.
 */
export function visualSection(v: VisualEvidence, o: { linkBase?: string; branch?: string } = {}): string[] {
  const link = (name: string | undefined) => (name ? (o.linkBase ? `[view](${o.linkBase}/${name}?raw=true)` : name) : "missing");
  const lines: string[] = ["## Visual evidence"];
  if (v.status === "skipped") lines.push("Status: **NOT RUN**", `Visual capture did not run: ${v.reason ?? "not available"}`);
  else {
    lines.push(`Status: **${v.status === "ok" ? "PASS" : "FAILED"}**`);
    lines.push(`Before = the base branch, after = this change; the apps ran in the sandbox on this machine. Screenshots are linked, not embedded${o.branch ? ` (they live on the \`${o.branch}\` branch, not on this one)` : ""}, and the links render only for people with access to the repository.`, "");
    lines.push("| Route | Before | After | Status |", "| --- | --- | --- | --- |");
    for (const r of v.routes) lines.push(`| \`${r.route.replace(/[|`]/g, "")}\` | ${link(r.before)} | ${link(r.after)} | ${r.before && r.after ? "PASS" : "FAILED"} |`);
    for (const f of v.failures) {
      lines.push("", `- **FAILED** (${f.side}, ${f.phase}): ${f.message}`);
      if (f.tail.trim()) lines.push("  ```", ...fence(tailOf(f.tail, TAIL_CHARS)).split("\n").map((l) => `  ${l}`), "  ```");
    }
  }
  let text = clipText(lines.join("\n"), MAX_SECTION, (n) => `\n\n_…[Visual evidence truncated: ${n} more characters.]_`);
  if (((text.match(/```/g) ?? []).length) % 2 === 1) text += "\n```"; // a cut inside a log tail must not leave a code block open over the rest of the PR body
  return [text, ""];
}
