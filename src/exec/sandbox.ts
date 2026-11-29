import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Sandbox for running *project code* (tests, lint, installs), one backend per platform: macOS `sandbox-exec` (SBPL profile) and
 * Linux bubblewrap (`bwrap`). Windows has no backend. Properties, each verified in tests/exec.test.ts against the real sandbox:
 *  - no network unless explicitly allowed (installs only);
 *  - writes only inside the worktree, temp dirs and listed cache dirs;
 *  - macOS: file *contents* under $HOME are unreadable except the worktree and toolchain locations. Linux: $HOME is replaced by
 *    an empty tmpfs and only those locations are re-bound read-only. Either way ~/.ssh, ~/.aws, ~/.claude, ~/.software-factory
 *    (database, other projects) and other repositories cannot be read or exfiltrated.
 * (macOS metadata reads stay allowed because path resolution needs them. This is defence in depth, not a VM. See ADR 0019.)
 */
export interface SandboxOptions {
  worktree: string;
  network: boolean;
  loopback?: boolean; // allow TCP to and from this machine only (127.0.0.1 / ::1), nothing external. Ignored when `network` is already on.
  home?: string;
  readAllow?: string[]; // extra dirs under $HOME that tools need (toolchains, caches)
  writeDirs?: string[]; // extra writable ABSOLUTE dirs (build-tool caches the factory points tools at)
  writeAllow?: string[]; // extra writable dirs (package-manager caches for installs)
  gitCommonDir?: string; // a linked worktree's shared .git: readable so `git` works inside tests
}

/** Toolchain locations under $HOME that node/pnpm/git/python typically read. Overridable in config. */
export const DEFAULT_READ_ALLOW = [".nvm", ".npm", ".cache", ".pnpm-store", ".local", ".volta", ".fnm", ".asdf", ".cargo", ".rustup", ".bun", ".gitconfig", ".config/git", "Library/pnpm", "Library/Caches", ".yarn", ".nodenv"];
export const DEFAULT_WRITE_ALLOW = [".npm", ".cache", ".pnpm-store", ".local/share/pnpm", "Library/pnpm", "Library/Caches", ".yarn"];

const q = (p: string) => JSON.stringify(p); // SBPL string literals use the same escapes as JSON for ordinary paths
const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
/** Both spellings on macOS (/var and /private/var are the same place; sandbox rules match the resolved one). */
const spellings = (p: string): string[] => [...new Set([resolve(p), real(p)])];

export function buildProfile(o: SandboxOptions): string {
  const home = real(o.home ?? homedir());
  const wt = spellings(o.worktree);
  const sub = (paths: string[]) => paths.map((p) => `(subpath ${q(p)})`).join(" ");
  const underHome = (rels: string[]) => rels.flatMap((r) => spellings(join(home, r)));
  const readOk = [...wt, ...underHome(o.readAllow ?? DEFAULT_READ_ALLOW), ...(o.gitCommonDir ? spellings(o.gitCommonDir) : [])];
  const writeOk = [...wt, ...(o.writeAllow ? underHome(o.writeAllow) : []), ...(o.writeDirs ?? []).flatMap(spellings)];
  return [
    "(version 1)",
    "(allow default)",
    o.network ? "" : "(deny network*)",
    // Opt-in per project: tests that start a local server or database (PGlite, a mock API) need loopback TCP. Local services on this
    // machine become reachable from the test, but nothing outside it.
    ...(!o.network && o.loopback ? ['(allow network-bind (local ip "localhost:*"))', '(allow network-inbound (local ip "localhost:*"))', '(allow network-outbound (remote ip "localhost:*"))'] : []),
    // Local Unix-domain sockets inside temp dirs stay usable (tsx, vite and similar tools talk to themselves over one). This is
    // not network access: TCP, including loopback, remains denied (tests/exec.test.ts). SBPL's unix-socket filter takes ONE
    // path, so there is one rule per directory (found by iterating against the real sandbox-exec).
    ...(o.network ? [] : ["/private/var/folders", "/private/tmp"].map((d) => `(allow network-bind network-inbound network-outbound (local unix-socket (subpath ${q(d)})) (remote unix-socket (subpath ${q(d)})))`)),
    "(deny file-write*)",
    `(allow file-write* ${sub([...writeOk, "/private/tmp", "/private/var/folders", "/tmp"])} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/(fd|ttys[0-9]+)"))`,
    // Deny reading contents under $HOME, then re-allow the worktree and toolchain dirs (later rules win).
    `(deny file-read-data ${sub([home])})`,
    `(allow file-read-data ${sub(readOk)})`,
    // Credential stores stay unreadable even if a toolchain entry above would have covered them.
    `(deny file-read-data ${sub([".ssh", ".aws", ".gnupg", ".claude", ".config/gh", ".software-factory", "Library/Keychains"].flatMap((r) => spellings(join(home, r))))})`,
    `(allow file-read-data ${sub(wt)})`, // the worktree is always readable even if it lives under .software-factory
    // A linked worktree's repository (its shared .git) is readable even when it lives under ~/.software-factory, which the rule above
    // denies: without this `git show HEAD:file` fails inside tests with "not a git repository". Only that one .git directory, not its parent.
    ...(o.gitCommonDir || o.writeDirs?.length ? [`(allow file-read-data ${sub([...(o.gitCommonDir ? spellings(o.gitCommonDir) : []), ...(o.writeDirs ?? []).flatMap(spellings)])})`] : []), // and the tool cache dirs it may write, so it can read its own cache back
  ].filter(Boolean).join("\n");
}

/** One platform's way of confining a command. `prefix` returns the argv that runs a command inside it. */
export interface SandboxBackend {
  name: string;
  hint: string; // how to fix it when `available()` is false
  available(): boolean;
  /** `scratchDir` holds the factory's own sandbox files (profile, caches); the command must not be able to rewrite them. */
  prefix(opts: SandboxOptions, scratchDir: string, kind?: string): string[];
}

export const macosBackend: SandboxBackend = {
  name: "sandbox-exec",
  hint: "sandbox-exec ships with macOS (/usr/bin/sandbox-exec); it is missing, so reinstall or repair macOS",
  available: () => process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec"),
  /** Writes the profile (mode 0600) and returns the argv prefix that runs a command inside it. */
  prefix(o, scratchDir, kind = "test") {
    const profilePath = join(scratchDir, `sandbox-${kind}.sb`);
    mkdirSync(dirname(profilePath), { recursive: true });
    writeFileSync(profilePath, buildProfile(o), { mode: 0o600 });
    return ["/usr/bin/sandbox-exec", "-f", profilePath];
  },
};

/** Never readable on Linux, even when a toolchain entry would cover them. */
const LINUX_HIDDEN = [".ssh", ".aws", ".gnupg", ".claude", ".config/gh", ".software-factory", ".local/share/keyrings"];
const within = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);

/**
 * bwrap argv, read top to bottom (later mounts win): read-only root, private /dev /proc and temp dirs, $HOME replaced by an empty
 * tmpfs with only toolchain dirs, the shared .git and the worktree put back, then the writable cache dirs. Loopback: the new network
 * namespace has its own `lo` (bwrap brings it up), so with `network` off a command can talk to itself on 127.0.0.1 but never to
 * services on the host or anything external. So loopback is always available inside the sandbox on Linux (looser than the macOS
 * default) and `loopback` has no effect; host loopback is never reachable for non-install commands (ADR 0019).
 */
export function bwrapArgs(o: SandboxOptions, scratchDir: string, exists: (p: string) => boolean = existsSync): string[] {
  const home = real(o.home ?? homedir());
  const wt = real(o.worktree);
  const under = (rels: string[]) => rels.map((r) => join(home, r)).filter((p) => !LINUX_HIDDEN.some((h) => within(p, join(home, h))));
  const readOk = under(o.readAllow ?? DEFAULT_READ_ALLOW).map(real);
  // Only credential paths that exist: bwrap cannot create a missing mountpoint inside a read-only bind.
  const writeOk = under(o.writeAllow ?? []).map(real);
  // Blanked again AFTER all binds, whether a readable or a writable entry (e.g. writeAllow ".config") contains them.
  const hide = LINUX_HIDDEN.map((h) => join(home, h)).filter((h) => [...readOk, ...writeOk].some((r) => within(h, r)) && exists(h));
  const bind = (flag: string, p: string) => [flag, p, p];
  return [
    "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
    ...(o.network ? [] : ["--unshare-net"]),
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
    "--tmpfs", "/tmp", "--tmpfs", "/var/tmp",
    // Filesystem sockets (docker, ssh-agent, keyrings under /run) are not network: hide them. Installs keep /run for DNS (systemd-resolved
    // stub) so only the per-user dir is blanked and the docker socket is covered by /dev/null.
    // (Only paths that exist: bwrap cannot create a mountpoint in the read-only root.)
    ...(o.network ? [...(exists("/run/user") ? ["--tmpfs", "/run/user"] : []), ...(exists("/run/docker.sock") ? ["--ro-bind", "/dev/null", "/run/docker.sock"] : [])] : exists("/run") ? ["--tmpfs", "/run"] : []),
    "--tmpfs", home,
    ...readOk.flatMap((p) => bind("--ro-bind-try", p)),
    ...(o.gitCommonDir ? bind("--ro-bind-try", real(o.gitCommonDir)) : []),
    ...bind("--ro-bind-try", real(scratchDir)), // the factory's own files: readable, never writable
    ...writeOk.flatMap((p) => bind("--bind", p)),
    ...hide.flatMap((p) => ["--tmpfs", p]),
    ...(o.writeDirs ?? []).flatMap((d) => bind("--bind", real(d))),
    ...bind("--bind", wt),
    "--remount-ro", home, // last: the (empty) home itself takes no writes; the rw binds above are separate mounts and stay writable
    "--chdir", wt,
  ];
}

const BWRAP_PROBE = ["--die-with-parent", "--unshare-pid", "--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "true"];
/** Runs bwrap for real: a binary that is present but cannot create namespaces (Ubuntu 24.04 AppArmor, containers) is unavailable. */
export function probeBwrap(spawn: typeof spawnSync = spawnSync): boolean {
  try { return spawn("bwrap", BWRAP_PROBE, { stdio: "ignore", timeout: 10_000 }).status === 0; } catch { return false; }
}
let bwrapWorks: boolean | undefined;

export const linuxBackend: SandboxBackend = {
  name: "bubblewrap",
  hint: "install bubblewrap (Debian/Ubuntu: sudo apt install bubblewrap; Fedora: sudo dnf install bubblewrap; Arch: sudo pacman -S bubblewrap). If it is installed, your kernel or AppArmor blocks unprivileged user namespaces: on Ubuntu 24.04 run `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` or add an AppArmor profile for bwrap",
  available: () => (bwrapWorks ??= probeBwrap()),
  prefix(o, scratchDir) {
    // Writable cache dirs must exist to be bound (and $HOME is read-only), like a fresh account on macOS where writes just create them.
    const home = real(o.home ?? homedir());
    for (const r of o.writeAllow ?? []) { const p = join(home, r); if (!LINUX_HIDDEN.some((h) => within(p, join(home, h)))) mkdirSync(p, { recursive: true }); }
    return ["bwrap", ...bwrapArgs(o, scratchDir)];
  },
};

/** The backend for this platform (none on Windows). */
export const currentBackend = (platform: string = process.platform): SandboxBackend | undefined =>
  platform === "darwin" ? macosBackend : platform === "linux" ? linuxBackend : undefined;

export const sandboxAvailable = (): boolean => currentBackend()?.available() ?? false;
/** For messages and health output. */
export const sandboxBackendName = (): string => currentBackend()?.name ?? `no sandbox for ${process.platform}`;

export function sandboxPrefix(o: SandboxOptions, scratchDir: string, kind?: string): string[] {
  const b = currentBackend();
  if (!b) throw new Error(`no sandbox backend for ${process.platform}`);
  return b.prefix(o, scratchDir, kind);
}
