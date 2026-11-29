import { describe, expect, it } from "vitest";
import { sandboxAvailable } from "../src/exec/sandbox.js";
import { decisions } from "../src/db/schema.js";
import { loadConfig } from "../src/config/load.js";
import { upsertProject } from "../src/config/store.js";
import { fixtureConfigDir } from "./helpers/config.js";
import { FactoryConfig, ProjectConfig } from "../src/config/schema.js";
import { ImplementationPlan } from "../src/planning/plan.js";
import { decisionKinds, harness, impl, job, type H } from "./helpers/impl-harness.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(h: H, cond: () => boolean, ticks = 80) { for (let i = 0; i < ticks && !cond(); i++) { await h.engine.tick(); if (!cond()) await sleep(12); } }
const FAST = { mergePollMs: 15 };
const base = { verdict: "ready", questions: [], prompt: "Add isOverdue to src/due.js with tests.", acceptanceCriteria: ["isOverdue is true for a past date"] };
const sized = (size?: string) => () => ({ ...base, ...(size ? { size, sizeReasoning: "touches billing and auth", suggestedSplit: ["Billing: move invoices", "Auth: add SSO"] } : {}) });
const verdicts = (h: H) => h.ctx.handle.db.select().from(decisions).all().filter((d) => d.kind === "size.verdict").map((d) => d.decision);
const proceeds = (h: H) => h.stages().includes("IMPLEMENTATION_PREPARATION");

describe("size check configuration", () => {
  it("defaults to too_large globally and leaves the project override unset", () => {
    expect(FactoryConfig.parse({}).workflow.size_check).toBe("too_large");
    expect(ProjectConfig.parse({ id: "p", name: "P", repository: "/x/p" }).overrides?.sizeCheck).toBeUndefined();
  });
  it("accepts off, medium and too_large and rejects anything else", () => {
    for (const v of ["off", "medium", "too_large"]) {
      expect(FactoryConfig.parse({ workflow: { size_check: v } }).workflow.size_check).toBe(v);
      expect(ProjectConfig.parse({ id: "p", name: "P", repository: "/x/p", overrides: { sizeCheck: v } }).overrides?.sizeCheck).toBe(v);
    }
    expect(() => FactoryConfig.parse({ workflow: { size_check: "huge" } })).toThrow();
    expect(() => ProjectConfig.parse({ id: "p", name: "P", repository: "/x/p", overrides: { sizeCheck: "small" } })).toThrow();
  });
  it("a project save that omits sizeCheck (the editor has no field for it) keeps the stored value; an explicit value replaces it", () => {
    const dir = fixtureConfigDir();
    const proj = { id: "keep", name: "Keep", github: { repo: "me/keep" } };
    const sizeOf = (c: ReturnType<typeof loadConfig>) => c.projects.projects.find((p) => p.id === "keep")!.overrides?.sizeCheck;
    upsertProject({ ...proj, overrides: { sizeCheck: "off" } }, dir);
    expect(sizeOf(upsertProject({ ...proj, overrides: { maxImplementationPasses: 4 } }, dir))).toBe("off");
    expect(sizeOf(loadConfig(dir))).toBe("off");
    expect(sizeOf(upsertProject({ ...proj, overrides: { sizeCheck: "medium" } }, dir))).toBe("medium");
  });
  it("parses a plan without sizing fields, and treats an unrecognised size as unknown", () => {
    const p = ImplementationPlan.parse(base);
    expect(p).toMatchObject({ size: "unknown", sizeReasoning: "", suggestedSplit: [] });
    expect(ImplementationPlan.parse({ ...base, size: "gigantic" }).size).toBe("unknown");
    expect(ImplementationPlan.parse({ ...base, size: "too_large" }).size).toBe("too_large");
  });
});

describe.skipIf(!sandboxAvailable())("ticket sizing at REQUIREMENTS_ANALYSIS (haiku_prompt)", () => {
  it("stops a too_large ticket by default with the reasoning and a numbered split, and starts no implementation", async () => {
    const h = await harness({ planning: "haiku_prompt", timing: FAST });
    h.claude.b.plan = sized("too_large");
    await until(h, () => job(h).stage === "BLOCKED");
    expect(job(h).stage).toBe("BLOCKED");
    const reason = job(h).lastError!;
    expect(reason).toContain("too large for one job");
    expect(reason).toContain("touches billing and auth");
    expect(reason).toContain("1. Billing: move invoices\n2. Auth: add SSO");
    expect(reason).toMatch(/Split it in the tracker or edit the ticket.*retry the job/s);
    expect(reason).toMatch(/sizing to off for this project/);
    expect(h.stages()).toEqual(["REQUIREMENTS_ANALYSIS"]);
    expect(impl(h)).toHaveLength(0);
    expect(verdicts(h)).toHaveLength(1);
    expect(verdicts(h)[0]).toMatch(/too_large.*stopped/);
  });

  it("proceeds with the check off, globally or per project, and records the verdict", async () => {
    for (const o of [{ sizeCheck: "off" as const }, { projectSizeCheck: "off" as const }]) {
      const h = await harness({ planning: "haiku_prompt", timing: FAST, ...o });
      h.claude.b.plan = sized("too_large");
      await until(h, () => proceeds(h));
      expect(proceeds(h)).toBe(true);
      expect(decisionKinds(h)).toContain("size.verdict");
    }
  });

  it("medium stops a medium ticket; too_large does not", async () => {
    const stop = await harness({ planning: "haiku_prompt", timing: FAST, sizeCheck: "medium" });
    stop.claude.b.plan = sized("medium");
    await until(stop, () => job(stop).stage === "BLOCKED");
    expect(job(stop).stage).toBe("BLOCKED");

    const go = await harness({ planning: "haiku_prompt", timing: FAST, sizeCheck: "too_large" });
    go.claude.b.plan = sized("medium");
    await until(go, () => proceeds(go));
    expect(proceeds(go)).toBe(true);
    expect(verdicts(go)[0]).toMatch(/medium.*proceeding/);
  });

  it("a project override beats the global value in both directions", async () => {
    const tighter = await harness({ planning: "haiku_prompt", timing: FAST, sizeCheck: "off", projectSizeCheck: "too_large" });
    tighter.claude.b.plan = sized("too_large");
    await until(tighter, () => job(tighter).stage === "BLOCKED");
    expect(job(tighter).stage).toBe("BLOCKED");

    const looser = await harness({ planning: "haiku_prompt", timing: FAST, sizeCheck: "medium", projectSizeCheck: "too_large" });
    looser.claude.b.plan = sized("medium");
    await until(looser, () => proceeds(looser));
    expect(proceeds(looser)).toBe(true);
  });

  it("proceeds when the plan has no size, and records that sizing was unavailable", async () => {
    const h = await harness({ planning: "haiku_prompt", timing: FAST });
    h.claude.b.plan = sized();
    await until(h, () => proceeds(h));
    expect(proceeds(h)).toBe(true);
    expect(verdicts(h)[0]).toMatch(/sizing unavailable/);
  });

  it("records a verdict when a small ticket proceeds", async () => {
    const h = await harness({ planning: "haiku_prompt", timing: FAST });
    h.claude.b.plan = sized("small");
    await until(h, () => proceeds(h));
    expect(verdicts(h)[0]).toMatch(/small.*threshold too_large.*proceeding/);
  });
});
