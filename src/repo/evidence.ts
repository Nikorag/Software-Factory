import { copyFileSync, existsSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { git as realGit, type GitFn } from "./git.js";
import { gitAuthEnv } from "./gh.js";
import { pushBranch, PushRejected } from "./push.js";

const IDENT_ENV = { GIT_AUTHOR_NAME: "Software Factory", GIT_AUTHOR_EMAIL: "factory@localhost", GIT_COMMITTER_NAME: "Software Factory", GIT_COMMITTER_EMAIL: "factory@localhost" };

/** The branch a job's screenshots go to: always under factory/ (the push rules allow nothing else) and apart from the change branch. */
export const evidenceBranch = (key: string): string => `factory/evidence/${key.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, ".").replace(/^[-.]+|[-.]+$/g, "").replace(/\.lock$/, "") || "job"}`;

/** What FINAL_VALIDATION leaves for delivery: where the screenshots are and which branch to push them to. */
export interface EvidenceManifest { branch: string; files: { name: string; path: string }[] }
export const manifestPath = (jobDir: string): string => join(jobDir, "visual", "manifest.json");

/**
 * Pushes screenshots to their own branch, never the change branch: a scratch worktree with no checkout, a commit holding only the PNGs
 * (on top of the branch's earlier commit when origin has one, so a retry is a fast-forward and never needs a force), then the same
 * safe push as every job branch (explicit refspec, never forced, factory/* only, never the default branch). The scratch worktree and
 * the local branch are removed afterwards. Returns whether anything was pushed (false: origin already had these exact files).
 */
export async function pushEvidenceBranch(o: {
  repo: string; scratch: string; branch: string; files: { name: string; path: string }[]; defaultBranch: string; account?: string; env?: NodeJS.ProcessEnv; git?: GitFn; push?: typeof pushBranch;
}): Promise<{ pushed: boolean }> {
  const git = o.git ?? realGit, push = o.push ?? pushBranch;
  if (o.branch === o.defaultBranch || !o.branch.startsWith("factory/")) throw new PushRejected(`refusing to push "${o.branch}": only factory/* branches may be pushed`); // before anything is created
  if (o.files.length === 0) return { pushed: false };
  if (o.files.some((f) => !/^[A-Za-z0-9._-]+\.png$/.test(f.name) || basename(f.name) !== f.name)) throw new Error("refusing to push evidence: unsafe file name");
  const env = o.env ?? await gitAuthEnv(o.account);
  const cleanup = async () => {
    await git(o.repo, ["worktree", "remove", "--force", o.scratch]).catch(() => rmSync(o.scratch, { recursive: true, force: true }));
    await git(o.repo, ["worktree", "prune"]).catch(() => undefined);
    await git(o.repo, ["branch", "-D", o.branch]).catch(() => undefined);
  };
  if (existsSync(o.scratch)) await cleanup();
  await git(o.repo, ["worktree", "add", "--no-checkout", "--detach", o.scratch, "HEAD"]);
  try {
    const fetched = await git(o.scratch, ["fetch", "--quiet", "origin", o.branch], { env, timeoutMs: 120_000 }).then(() => true, () => false);
    if (fetched) await git(o.scratch, ["checkout", "-q", "-B", o.branch, "FETCH_HEAD"]);
    else await git(o.scratch, ["checkout", "-q", "--orphan", o.branch]);
    await git(o.scratch, ["rm", "-rf", "-q", "--ignore-unmatch", "--", "."]);
    for (const f of o.files) copyFileSync(f.path, join(o.scratch, f.name));
    await git(o.scratch, ["add", "--", ...o.files.map((f) => f.name)]);
    if (fetched && !(await git(o.scratch, ["diff", "--cached", "--name-only"]))) return { pushed: false };
    await git(o.scratch, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "Visual evidence from the Software Factory"], { env: IDENT_ENV });
    await push(o.scratch, o.branch, { defaultBranch: o.defaultBranch, account: o.account, env, git });
    return { pushed: true };
  } finally {
    await cleanup();
  }
}
