import { useState } from "react";
import { Download } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ConnectionBanner } from "@/components/ConnectionBanner";
import { api } from "@/lib/api";
import { dur } from "@/lib/format";
import { metricsCsvUrl, metricsQuery, NO_FILTER, pct, type MetricsFilters, type MetricsReport, type MetricsRow } from "@/lib/metrics";
import { usePoll } from "@/hooks/usePoll";

const num = (n: number | null) => (n === null ? "n/a" : (Math.round(n * 100) / 100).toString());

function Breakdown({ title, label, rows }: { title: string; label: string; rows: MetricsRow[] }) {
  return (
    <Card><CardContent className="grid gap-2">
      <h2 className="text-sm font-semibold">{title}</h2>
      <Table>
        <TableHeader><TableRow>
          <TableHead>{label}</TableHead><TableHead>Jobs</TableHead><TableHead>Merge rate</TableHead><TableHead>Time to PR</TableHead>
          <TableHead>Fix cycles / job</TableHead><TableHead>Human-edit rate</TableHead><TableHead>Failed</TableHead>
        </TableRow></TableHeader>
        <TableBody>
          {rows.length === 0 ? <TableRow><TableCell colSpan={7} className="text-muted-foreground">No data for these filters.</TableCell></TableRow> : null}
          {rows.map((r) => (
            <TableRow key={r.key}>
              <TableCell className="font-mono text-xs">{r.key}</TableCell>
              <TableCell>{r.jobs}</TableCell>
              <TableCell title={`${r.merged} merged, ${r.closedUnmerged} closed without merging`}>{pct(r.mergeRate)} <span className="text-muted-foreground">({r.merged}/{r.merged + r.closedUnmerged})</span></TableCell>
              <TableCell>{r.avgTimeToPrMs === null ? "n/a" : dur(r.avgTimeToPrMs)}</TableCell>
              <TableCell>{num(r.avgFixCycles)}</TableCell>
              <TableCell title={`${r.humanCommits} of ${r.totalCommits} commits were by a person`}>{pct(r.humanEditRate)} <span className="text-muted-foreground">({r.jobsWithHumanCommits}/{r.jobsWithCommitData})</span></TableCell>
              <TableCell>{r.failed}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </CardContent></Card>
  );
}

export function Metrics() {
  const [f, setF] = useState<MetricsFilters>({ project: NO_FILTER, modelConfig: NO_FILTER, from: "", to: "" });
  const set = (o: Partial<MetricsFilters>) => setF((x) => ({ ...x, ...o }));
  const { data, error, updatedAt } = usePoll((signal) => api<MetricsReport>(`/api/metrics${metricsQuery(f)}`, signal), 15_000, [f]);
  return (
    <div className="grid min-w-0 gap-4 [&>*]:min-w-0">
      <div className="flex flex-wrap items-center gap-2 max-md:grid max-md:grid-cols-2">
        <Select value={f.project} onValueChange={(v) => set({ project: v })}><SelectTrigger className="w-48 max-md:w-full" aria-label="project filter"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value={NO_FILTER}>any project</SelectItem>{(data?.projects ?? []).map((p) => <SelectItem key={p} value={p}>{p}</SelectItem>)}</SelectContent></Select>
        <Select value={f.modelConfig} onValueChange={(v) => set({ modelConfig: v })}><SelectTrigger className="w-56 max-md:w-full" aria-label="model config filter"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value={NO_FILTER}>any model config</SelectItem>{(data?.modelConfigs ?? []).map((m) => <SelectItem key={m} value={m}>{m}</SelectItem>)}</SelectContent></Select>
        <Input type="date" aria-label="from date" className="w-40 max-md:w-full" value={f.from} onChange={(e) => set({ from: e.target.value })} />
        <Input type="date" aria-label="to date" className="w-40 max-md:w-full" value={f.to} onChange={(e) => set({ to: e.target.value })} />
        <Button asChild variant="outline" className="max-md:col-span-2"><a href={metricsCsvUrl(f)} download><Download className="size-4" aria-hidden />Export CSV</a></Button>
      </div>
      <ConnectionBanner error={error} updatedAt={updatedAt} what="metrics" />
      {data ? (
        <>
          <Card><CardContent className="grid grid-cols-2 gap-4 md:grid-cols-5">
            <Stat label="Merge rate" value={pct(data.totals.mergeRate)} sub={`${data.totals.merged} merged, ${data.totals.closedUnmerged} closed`} />
            <Stat label="Time to PR" value={data.totals.avgTimeToPrMs === null ? "n/a" : dur(data.totals.avgTimeToPrMs)} sub={`${data.totals.timeToPrSamples} job(s)`} />
            <Stat label="Fix cycles / job" value={num(data.totals.avgFixCycles)} sub={`${data.totals.fixCyclesTotal} in total`} />
            <Stat label="Human-edit rate" value={pct(data.totals.humanEditRate)} sub={`${data.totals.jobsWithHumanCommits} of ${data.totals.jobsWithCommitData} finished PRs`} />
            <Stat label="Jobs" value={String(data.totals.jobs)} sub={`${data.totals.failed} failed`} />
          </CardContent></Card>
          <Breakdown title="By project" label="Project" rows={data.byProject} />
          <Breakdown title="By model config (agent / model; a job counts under each config it used)" label="Model config" rows={data.byModelConfig} />
          <Card><CardContent className="grid gap-2">
            <h2 className="text-sm font-semibold">Failure reasons</h2>
            <Table>
              <TableHeader><TableRow><TableHead>Stage</TableHead><TableHead>Reason</TableHead><TableHead>Jobs</TableHead></TableRow></TableHeader>
              <TableBody>
                {data.failureReasons.length === 0 ? <TableRow><TableCell colSpan={3} className="text-muted-foreground">No failed jobs.</TableCell></TableRow> : null}
                {data.failureReasons.map((r) => <TableRow key={`${r.stage}|${r.reason}`}><TableCell className="font-mono text-xs">{r.stage}</TableCell><TableCell className="whitespace-normal">{r.reason}</TableCell><TableCell>{r.count}</TableCell></TableRow>)}
              </TableBody>
            </Table>
            <h2 className="mt-2 text-sm font-semibold">Agent failure kinds</h2>
            <Table>
              <TableHeader><TableRow><TableHead>Kind</TableHead><TableHead>Model config</TableHead><TableHead>Runs</TableHead></TableRow></TableHeader>
              <TableBody>
                {data.agentFailures.length === 0 ? <TableRow><TableCell colSpan={3} className="text-muted-foreground">No agent failures.</TableCell></TableRow> : null}
                {data.agentFailures.map((r) => <TableRow key={`${r.kind}|${r.modelConfig}`}><TableCell>{r.kind}</TableCell><TableCell className="font-mono text-xs">{r.modelConfig}</TableCell><TableCell>{r.count}</TableCell></TableRow>)}
              </TableBody>
            </Table>
          </CardContent></Card>
        </>
      ) : error ? <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert> : null}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub: string }) {
  return <div><div className="text-xs text-muted-foreground">{label}</div><div className="text-2xl font-semibold">{value}</div><div className="text-xs text-muted-foreground">{sub}</div></div>;
}
