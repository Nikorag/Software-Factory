import { describe, expect, it } from "vitest";
import { fitPrBody, prSummary } from "../src/delivery/handlers.js";

describe("prSummary", () => {
  it("uses the implementation summary when present", () => {
    expect(prSummary({ summary: "  Todos can have due dates.  ", title: "T", commits: ["a"] })).toBe("## Summary\nTodos can have due dates.");
  });
  it("falls back to the ticket title and commit subjects", () => {
    const s = prSummary({ summary: undefined, title: "Due dates", commits: ["Add field", "", "Show badge"] });
    expect(s).toBe("## Summary\nImplements: Due dates. Commits: Add field; Show badge.");
  });
  it("never produces an empty heading", () => {
    expect(prSummary({ summary: "   ", title: " ", commits: ["", " "] })).toBe("");
    expect(prSummary({ summary: "", title: "X" })).toContain("Implements: X.");
  });
});

describe("fitPrBody (GitHub's 65,536-character cap; JAM-430's report was 74 KB)", () => {
  const parts = { summary: "## Summary\nDone.\n\n", report: "# Report\n" + "- MET AC: a long acceptance line that goes on and on\n".repeat(2000), human: "\n\n## Needs human verification\n- [ ] look at it", footer: "\n\n---\n**Raised by the Software Factory**" };
  it("leaves a body that already fits exactly as it was assembled", () => {
    const small = { ...parts, report: "# Report\nall good" };
    expect(fitPrBody(small)).toBe(`${small.summary}${small.report}${small.human}${small.footer}`);
  });
  it("cuts the report, not the summary, the human list or the footer, and says so", () => {
    const body = fitPrBody({ ...parts, report: parts.report.repeat(2) });
    expect(body.length).toBeLessThanOrEqual(60_000);
    expect(body.startsWith(parts.summary)).toBe(true);
    expect(body).toContain("Report truncated:");
    expect(body).toContain("full completion report is on the job page");
    expect(body.endsWith(`${parts.human}${parts.footer}`)).toBe(true);
    expect(body.split("\n\n_…[Report truncated")[0]!.split("\n").at(-1)).toBe("- MET AC: a long acceptance line that goes on and on"); // cut at a line boundary
  });
  it("caps an enormous human list and an enormous summary too, still under the limit", () => {
    const body = fitPrBody({ summary: "s".repeat(80_000), report: parts.report, human: "\n- [ ] item".repeat(20_000), footer: parts.footer });
    expect(body.length).toBeLessThanOrEqual(60_000);
    expect(body).toContain("omitted");
    expect(body.endsWith(parts.footer)).toBe(true);
  });
});
