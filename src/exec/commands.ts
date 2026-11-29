import { join } from "node:path";
import { agentEnv } from "../agents/env.js";
import { runProcess, type RunResult } from "../agents/process.js";
import { mkdirSync } from "node:fs";
import { DEFAULT_WRITE_ALLOW, sandboxAvailable, sandboxBackendName, sandboxPrefix, type SandboxOptions } from "./sandbox.js";

export type CommandKind = "install" | "build" | "test" | "lint" | "typecheck" | "visual";

export interface CommandResult {
  kind: CommandKind;
  command: string;
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  /** Last part of combined output: what a reviewer or the agent needs, bounded for prompts. */
  tail: string;
  sandboxed: boolean;
  logFile?: string;
}

export class SandboxUnavailable extends Error {
  constructor() {
    super(`the ${sandboxBackendName()} sandbox is not available, and sandboxing is required (set factory.sandbox.required: false to run project commands unconfined, which is NOT recommended)`);
    this.name = "SandboxUnavailable";
  }
}

export interface RunCommandOptions {
  kind: CommandKind;
  command: string; // from trusted config (never from an agent or a ticket)
  worktree: string;
  timeoutMs: number;
  signal?: AbortSignal;
  logFile?: string;
  profileDir: string; // where the sandbox profile file is written (outside the worktree)
  sandbox?: { required?: boolean; readAllow?: string[]; writeAllow?: string[]; gitCommonDir?: string; home?: string; loopback?: boolean };
  tailChars?: number;
}

const TAIL = 8000;
export const tailOf = (s: string, n = TAIL) => (s.length > n ? `…[${s.length - n} earlier chars omitted]\n${s.slice(-n)}` : s);

/**
 * Runs a configured project command with a scrubbed environment (no tokens), in its own process group, inside the
 * sandbox. Installs get network and package-cache writes; everything else gets neither.
 */
export async function runProjectCommand(o: RunCommandOptions, deps: { run?: typeof runProcess; available?: () => boolean } = {}): Promise<CommandResult> {
  const run = deps.run ?? runProcess;
  const required = o.sandbox?.required ?? true;
  const useSandbox = (deps.available ?? sandboxAvailable)();
  if (!useSandbox && required) throw new SandboxUnavailable();
  const isInstall = o.kind === "install";
  // Build tools default to a cache next to the repository (turbo in a linked worktree picks the MAIN clone's .turbo), which is not writable.
  // Point them at one dedicated directory the sandbox allows instead. It sits beside, not inside, the sandbox profile files.
  const cacheDir = join(o.profileDir, "cache");
  if (useSandbox) mkdirSync(cacheDir, { recursive: true });
  const toolEnv = { TURBO_CACHE_DIR: join(cacheDir, "turbo"), NX_CACHE_DIRECTORY: join(cacheDir, "nx") };
  const opts: SandboxOptions = {
    writeDirs: useSandbox ? [cacheDir] : undefined,
    worktree: o.worktree, network: isInstall, loopback: o.sandbox?.loopback, home: o.sandbox?.home, readAllow: o.sandbox?.readAllow, gitCommonDir: o.sandbox?.gitCommonDir,
    writeAllow: isInstall ? (o.sandbox?.writeAllow ?? DEFAULT_WRITE_ALLOW) : undefined, // only installs may touch package-manager caches
  };
  const prefix = useSandbox ? sandboxPrefix(opts, o.profileDir, o.kind) : [];
  const argv = [...prefix, "/bin/sh", "-c", o.command];
  const r: RunResult = await run({
    cmd: argv[0]!, args: argv.slice(1), cwd: o.worktree, env: agentEnv(process.env, { NO_COLOR: "1", FORCE_COLOR: "0", ...(useSandbox ? toolEnv : {}) }),
    stdin: "", timeoutMs: o.timeoutMs, signal: o.signal, logFile: o.logFile,
  });
  const out = `${r.stdout}${r.stderr ? `\n[stderr]\n${r.stderr}` : ""}`;
  const failedToStart = r.spawnError !== undefined;
  return {
    kind: o.kind, command: o.command, ok: !failedToStart && !r.timedOut && !r.cancelled && r.exitCode === 0, exitCode: r.exitCode,
    timedOut: r.timedOut, cancelled: r.cancelled, durationMs: r.durationMs, sandboxed: useSandbox, logFile: o.logFile,
    tail: tailOf(failedToStart ? `could not start: ${r.spawnError}` : out, o.tailChars),
  };
}
