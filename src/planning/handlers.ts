import type { StageHandler } from "../core/engine.js";
import { createStageKit, type StageKitDeps } from "../app/stage-kit.js";
import { withCommentary } from "../agents/commentary.js";
import { gateNotes } from "../core/gates.js";
import type { SizeCheck } from "../config/schema.js";
import { criteriaFrom, ImplementationPlan } from "./plan.js";

const MIN = 60_000;
const ANSWER_ADVICE = "Answer on the job page (the job resumes with your answer), or answer in the ticket and then retry the job.";
const MAX_PROMPT = 24_000;

export const promptWriterPrompt = (ticket: string, commands: { test?: string | undefined; lint?: string | undefined; typecheck?: string | undefined }, guidance: string[] = []) => [
  "Write the implementer's prompt for this ticket. Do not implement anything.",
  ticket,
  `The project's checks (the implementer runs them through a check tool; mention what must be covered by tests, not how to run them): test: ${commands.test ?? "(detect from the repo)"}; lint: ${commands.lint ?? "(detect)"}; typecheck: ${commands.typecheck ?? "(detect)"}.`,
  "Work only a person can do (manual or visual testing, real devices, credentials) must not be an acceptance criterion; leave it out or say it is for a human to verify.",
  ...(guidance.length ? [`A person reviewed an earlier version of this prompt and asked for changes. Apply every note, oldest first; they are authoritative:\n${guidance.map((g, i) => `${i + 1}. ${g}`).join("\n")}`] : []),
  "Also size the ticket in `size`, with `sizeReasoning`: small = one focused change; medium = several related changes that fit one reviewable PR; too_large = several independent deliverables, or changes across many unrelated areas, that would not reasonably be one PR. For too_large, give `suggestedSplit`: 2-5 independently shippable sub-tickets, each a short title and a one-line scope.",
  "Return JSON per the schema: `prompt` is the full text the implementer will receive; `acceptanceCriteria` are the testable statements of done; use `needs_clarification` with `questions` only as the instructions allow.",
].join("\n\n");

/**
 * haiku_prompt mode, REQUIREMENTS_ANALYSIS: one read-only Haiku run turns the ticket plus what it finds in the repository into the
 * implementer's prompt. The prompt and acceptance criteria are kept in the stage's recorded output: no files, no spec bundle.
 */
export function createPromptHandlers(d: StageKitDeps & { sizeCheck?: (projectId: string) => SizeCheck }) {
  const { prepare, agent, record } = createStageKit(d);

  const requirementsAnalysis: StageHandler = async (ctx) => {
    const p = await prepare(ctx.job);
    if (!p.ok) return p.stop;
    const project = d.project(ctx.job.projectId);
    const r = await agent(ctx, { task: "prompt_generation", role: "prompt-writer", prompt: promptWriterPrompt(p.ticket, project.commands, gateNotes(d.db, ctx.job.id, "REQUIREMENTS_ANALYSIS")), cwd: p.cwd, schema: ImplementationPlan, timeoutMs: 10 * MIN, lessons: "spec-writer" });
    if (!r.ok) return r.stop;
    const plan = r.data!;
    if (plan.verdict === "needs_clarification") {
      const qs = plan.questions.length ? plan.questions.map((q, i) => `${i + 1}. ${q}`).join("\n") : "(the prompt writer did not list specific questions)";
      return { kind: "blocked", reason: `The requirements need clarification before the work can start:\n${qs}\n\n${ANSWER_ADVICE}` };
    }
    const threshold = d.sizeCheck?.(ctx.job.projectId) ?? "too_large";
    if (threshold !== "off") {
      const stops = plan.size === "too_large" || (plan.size === "medium" && threshold === "medium");
      if (plan.size === "unknown") record(ctx.job.id, "size.verdict", `sizing unavailable (threshold ${threshold}); proceeding`);
      else record(ctx.job.id, "size.verdict", `${plan.size} (threshold ${threshold}): ${stops ? "stopped" : "proceeding"}. ${plan.sizeReasoning}`.trim());
      if (stops) {
        const split = plan.suggestedSplit.length ? plan.suggestedSplit.map((s, i) => `${i + 1}. ${s}`).join("\n") : "(the prompt writer did not suggest a split)";
        return { kind: "blocked", reason: `This ticket is too large for one job (sized ${plan.size}).\n\n${plan.sizeReasoning || "(no reasoning given)"}\n\nSuggested split:\n${split}\n\nSplit it in the tracker or edit the ticket to a smaller scope, then retry the job. Or set sizing to off for this project (overrides.sizeCheck: off) to run it as it is.` };
      }
    } else record(ctx.job.id, "size.verdict", `${plan.size} (sizing check off); proceeding`);
    const criteria = criteriaFrom(plan.acceptanceCriteria);
    if (!plan.prompt.trim() || criteria.length === 0) return { kind: "retry", reason: "the prompt writer returned no prompt or no acceptance criteria" };
    record(ctx.job.id, "prompt.generated", `${plan.prompt.length} chars, ${criteria.length} acceptance criteria`, r.result.route?.model);
    return { kind: "ok", output: { plan: { prompt: plan.prompt.slice(0, MAX_PROMPT), criteria }, branch: p.info.branch } };
  };

  return withCommentary({ REQUIREMENTS_ANALYSIS: requirementsAnalysis });
}
