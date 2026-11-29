import { hubBase } from "@/lib/api";

export interface MetricsRow {
  key: string; jobs: number; failed: number; withPr: number; merged: number; closedUnmerged: number; mergeRate: number | null;
  avgTimeToPrMs: number | null; timeToPrSamples: number; fixCyclesTotal: number; avgFixCycles: number | null;
  jobsWithCommitData: number; jobsWithHumanCommits: number; humanEditRate: number | null; humanCommits: number; totalCommits: number;
}
export interface MetricsReport {
  totals: MetricsRow; byProject: MetricsRow[]; byModelConfig: MetricsRow[];
  failureReasons: { stage: string; reason: string; count: number }[];
  agentFailures: { kind: string; modelConfig: string; count: number }[];
  projects: string[]; modelConfigs: string[];
}
export interface MetricsFilters { project: string; modelConfig: string; from: string; to: string }
export const NO_FILTER = "__all";

/** Query string for the metrics endpoints: only the filters that are set. */
export function metricsQuery(f: MetricsFilters): string {
  const qs = new URLSearchParams();
  if (f.project && f.project !== NO_FILTER) qs.set("project", f.project);
  if (f.modelConfig && f.modelConfig !== NO_FILTER) qs.set("modelConfig", f.modelConfig);
  if (f.from) qs.set("from", f.from);
  if (f.to) qs.set("to", f.to);
  const s = qs.toString();
  return s ? `?${s}` : "";
}

/** The CSV download URL for the same filters as the page (it carries the hub prefix when served through the hub). */
export const metricsCsvUrl = (f: MetricsFilters): string => `${hubBase()}/api/metrics.csv${metricsQuery(f)}`;

export const pct = (n: number | null): string => (n === null ? "n/a" : `${Math.round(n * 100)}%`);
