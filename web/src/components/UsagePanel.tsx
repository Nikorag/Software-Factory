import { useState } from "react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { usePoll } from "@/hooks/usePoll";
import { api } from "@/lib/api";
import { dur, stageLabel } from "@/lib/format";
import type { JobUsage, UsageGroup, UsageReport, UsageTotals } from "@/lib/types";

const DAY = 86_400_000;
export const RANGES = [{ label: "24 hours", ms: DAY }, { label: "7 days", ms: 7 * DAY }, { label: "30 days", ms: 30 * DAY }] as const;
export const tok = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const usd = (n: number) => `$${n.toFixed(2)}`;
const NOTE = "Cost is an estimate at list prices, not a charge: subscription use is not billed per token.";

function GroupTable({ title, rows, label }: { title: string; rows: UsageGroup[]; label?: (g: UsageGroup) => string }) {
  return (
    <div className="grid gap-1" aria-label={title}>
      <div className="text-xs font-medium text-muted-foreground">{title}</div>
      {rows.length ? (
        <Table><TableHeader><TableRow><TableHead>Name</TableHead><TableHead className="text-right">Runs</TableHead><TableHead className="text-right">Tokens</TableHead><TableHead className="text-right">Agent time</TableHead><TableHead className="text-right">Est. list cost</TableHead></TableRow></TableHeader>
          <TableBody>{rows.map((g) => (
            <TableRow key={g.key}><TableCell className="max-w-48 truncate">{label ? label(g) : g.key}</TableCell><TableCell className="text-right tabular-nums">{g.runs}</TableCell>
              <TableCell className="text-right tabular-nums" title={`in ${g.tokens.input}, out ${g.tokens.output}, cache write ${g.tokens.cacheCreation}, cache read ${g.tokens.cacheRead}`}>{tok(g.tokens.total)}</TableCell>
              <TableCell className="text-right tabular-nums">{dur(g.durationMs) || "0s"}</TableCell><TableCell className="text-right tabular-nums">{usd(g.estimatedListCostUsd)}</TableCell></TableRow>
          ))}</TableBody></Table>
      ) : <p className="text-sm text-muted-foreground">No agent runs in this range.</p>}
    </div>
  );
}

const Totals = ({ t }: { t: UsageTotals }) => (
  <p className="text-sm" data-testid="usage-totals"><b className="tabular-nums">{tok(t.tokens.total)}</b> tokens · <b className="tabular-nums">{t.runs}</b> agent runs · <b className="tabular-nums">{dur(t.durationMs) || "0s"}</b> agent time · <b className="tabular-nums">{usd(t.estimatedListCostUsd)}</b> est. list cost</p>
);

/** Totals by model and by project for a usage report (pure rendering). */
export function UsageReportView({ report, only }: { report: UsageReport; only?: "project" }) {
  return (
    <div className="grid gap-3">
      <Totals t={report.totals} />
      <GroupTable title="By model" rows={report.byModel} />
      {only === "project" ? null : <GroupTable title="By project" rows={report.byProject} />}
      <p className="text-xs text-muted-foreground">{NOTE}</p>
    </div>
  );
}

/** Overview card: usage by model and project over a chosen range. */
export function UsageOverviewPanel() {
  const [range, setRange] = useState<number>(RANGES[1].ms);
  const { data, error } = usePoll((signal) => { const to = Date.now(); return api<UsageReport>(`/api/usage?from=${to - range}&to=${to + 1}`, signal); }, 30_000, [range]);
  return (
    <div className="grid gap-3">
      <label className="flex items-center gap-2 text-sm">Range
        <select aria-label="Usage range" className="rounded-md border bg-background px-2 py-1 text-sm" value={range} onChange={(e) => setRange(Number(e.target.value))}>
          {RANGES.map((r) => <option key={r.ms} value={r.ms}>Last {r.label}</option>)}
        </select>
      </label>
      {data ? <UsageReportView report={data} /> : <p className="text-sm text-muted-foreground">{error ? "Usage is unavailable right now." : "Loading usage…"}</p>}
    </div>
  );
}

/** One project's totals over the last 7 days (from the same report). */
export function ProjectUsagePanel({ projectId }: { projectId: string }) {
  const { data } = usePoll((signal) => { const to = Date.now(); return api<UsageReport>(`/api/usage?from=${to - 7 * DAY}&to=${to + 1}`, signal); }, 30_000, [projectId]);
  const mine = data?.byProject.find((g) => g.key === projectId);
  return (
    <div className="grid gap-2" aria-label="Project usage">
      {data ? (mine ? <Totals t={mine} /> : <p className="text-sm text-muted-foreground">No agent runs in the last 7 days.</p>) : <p className="text-sm text-muted-foreground">Loading usage…</p>}
      <p className="text-xs text-muted-foreground">Last 7 days. {NOTE}</p>
    </div>
  );
}

/** A job's usage per stage execution and per agent run, with the limits in force. */
export function JobUsagePanel({ usage, budget }: { usage?: JobUsage; budget?: { limits: { maxJobSeconds?: number; maxJobTokens?: number }; used: { seconds: number; tokens: number } } }) {
  if (!usage) return <p className="text-sm text-muted-foreground">No usage recorded.</p>;
  const l = budget?.limits;
  return (
    <div className="grid gap-4">
      <p className="text-sm"><b className="tabular-nums">{tok(usage.totals.tokens.total)}</b> tokens · <b className="tabular-nums">{usage.totals.runs}</b> agent runs · <b className="tabular-nums">{dur(usage.totals.wallMs) || "0s"}</b> wall-clock · <b className="tabular-nums">{usd(usage.totals.estimatedListCostUsd)}</b> est. list cost</p>
      {l && (l.maxJobSeconds !== undefined || l.maxJobTokens !== undefined) ? (
        <p className="text-sm text-muted-foreground">Limits since the job was created or last continued: {l.maxJobSeconds !== undefined ? `time ${dur(budget!.used.seconds * 1000)} of ${dur(l.maxJobSeconds * 1000)}` : null}{l.maxJobSeconds !== undefined && l.maxJobTokens !== undefined ? " · " : null}{l.maxJobTokens !== undefined ? `tokens ${tok(budget!.used.tokens)} of ${tok(l.maxJobTokens)}` : null}</p>
      ) : null}
      <div className="grid gap-1" aria-label="Usage by stage">
        <div className="text-xs font-medium text-muted-foreground">Per stage</div>
        <Table><TableHeader><TableRow><TableHead>Stage</TableHead><TableHead className="text-right">Wall-clock</TableHead><TableHead className="text-right">Runs</TableHead><TableHead className="text-right">Tokens</TableHead></TableRow></TableHeader>
          <TableBody>{usage.byStage.map((s) => (
            <TableRow key={s.stageExecutionId}><TableCell>{stageLabel(s.stage)}{s.attempt > 1 ? ` (attempt ${s.attempt})` : ""}</TableCell><TableCell className="text-right tabular-nums">{dur(s.wallMs) || "0s"}</TableCell><TableCell className="text-right tabular-nums">{s.runs}</TableCell><TableCell className="text-right tabular-nums">{tok(s.tokens.total)}</TableCell></TableRow>
          ))}</TableBody></Table>
      </div>
      <div className="grid gap-1" aria-label="Usage by agent run">
        <div className="text-xs font-medium text-muted-foreground">Per agent run</div>
        {usage.runs.length ? (
          <Table><TableHeader><TableRow><TableHead>Agent</TableHead><TableHead>Model</TableHead><TableHead className="text-right">Duration</TableHead><TableHead className="text-right">Tokens</TableHead></TableRow></TableHeader>
            <TableBody>{usage.runs.map((r) => (
              <TableRow key={r.id}><TableCell>{r.agent}</TableCell><TableCell>{r.model ?? "—"}</TableCell><TableCell className="text-right tabular-nums">{dur(r.durationMs) || "—"}</TableCell>
                <TableCell className="text-right tabular-nums" title={r.tokens ? `in ${r.tokens.input}, out ${r.tokens.output}, cache write ${r.tokens.cacheCreation}, cache read ${r.tokens.cacheRead}` : "no usage reported"}>{r.tokens ? tok(r.tokens.total) : "—"}</TableCell></TableRow>
            ))}</TableBody></Table>
        ) : <p className="text-sm text-muted-foreground">No agent runs yet.</p>}
      </div>
      <p className="text-xs text-muted-foreground">{NOTE}</p>
    </div>
  );
}
