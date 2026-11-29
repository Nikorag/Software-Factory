# ADR 0019: Visual evidence (before and after screenshots) is a factory step, not an agent check
**Extends ADR 0003** (agents never run project code directly; project commands run in the sandbox).

**Context.** Evidence was limited to build, lint, typecheck and test output. For frontend tickets a reviewer wants to see the page before and after. `visual` already exists as a check kind, but it is a project-owned browser test the implementer runs through the check tool.

**Decision.**
1. A per-project, opt-in `visualCapture: { start, url, routes, capture }` (projects.yaml, and `.software-factory.yml` with the same precedence and trust as `commands`). Absent means no change at all.
2. It is **not** a `CommandKind`, and it is not in factory-exec's allowed kinds, the agents' tool lists or permission rules. Only the final-validation stage calls it, with commands from trusted config, so agents gain no new way to run anything. `visual` is unchanged.
3. It runs through the same sandbox machinery (`sandboxPrefix`, `agentEnv`) with `network: false` and `loopback: true`, and only when the project has `allowLoopback`; otherwise the evidence says it did not run and why. The URL must be `http://127.0.0.1:<port>` or `http://localhost:<port>`; routes are relative with no `..`.
4. The server is long-lived, so it has its own spawn path (detached, tracked with `trackChild`) and its whole process group is killed after success, failure, timeout and cancel; stopping never relies on the app exiting. The base shots come from a detached worktree at the job's base ref, the after shots from the job worktree, one after the other. The factory has no browser: the project's `capture` command takes the pictures.
5. Screenshots are never committed to the change branch. They go to `factory/evidence/<KEY>` through the existing safe push rules and the PR body links them (`?raw=true` blob URLs), never embedding binary content. Links render only for people with repository access.
6. Any failure is recorded in the "Visual evidence" section as FAILED with a bounded log tail, never PASS, and does not block opening the PR. The section is size-bounded and the existing `fitPrBody`/`clampGithubBody` cap applies to the whole body.

**Consequences / residual risk.** `start` and `capture` are arbitrary project commands with loopback access, so a repo-file `visualCapture` carries the trust of its `commands` (see SECURITY.md); other local services on the machine are reachable from them, as for any `allowLoopback` project. The evidence branch accumulates in the repository until someone deletes it. Whether the screenshots look right, and how the links render for a private repository, is for a person to verify.
