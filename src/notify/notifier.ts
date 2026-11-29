import type { Logger } from "pino";
import { validHubUrl, type NotificationsConfig, type NotifyChannel, type NotifyEvent } from "../config/schema.js";
import type { Mailer } from "./smtp.js";

export type Fetch = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

/** What the notifier may know about a job: nothing else is ever sent. */
export interface NotifyJob { id: string; externalKey: string; title?: string | null; prUrl?: string | null; lastError?: string | null }
export interface NotifyMessage { event: NotifyEvent; key: string; title: string; reason: string; jobUrl: string; prUrl?: string }

export const EVENT_LABEL: Record<NotifyEvent, string> = { needs_you: "needs you", pr_ready: "PR ready", job_failed: "job failed" };
export const REASON_MAX = 140;

/** First line only, trimmed and cut to ~140 characters (as desktop/notify-model.cjs does). */
export const shortReason = (text: string | null | undefined): string => (text ?? "").split("\n")[0]!.trim().slice(0, REASON_MAX);

/**
 * The job's page in the dashboard (a hash route). Default is this machine's dashboard (http://127.0.0.1:<port>), which only opens
 * on this machine: set `notifications.dashboardUrl` to an address reachable from where you read the message.
 */
export function jobLink(cfg: Pick<NotificationsConfig, "dashboardUrl">, port: number, jobId: string): string {
  const base = (cfg.dashboardUrl || `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  return `${base}/#/jobs/${encodeURIComponent(jobId)}`;
}

export function buildMessage(event: NotifyEvent, job: NotifyJob, o: { reason?: string | null; jobUrl: string }): NotifyMessage {
  const m: NotifyMessage = { event, key: job.externalKey, title: (job.title ?? "").split("\n")[0]!.slice(0, 200), reason: event === "pr_ready" ? "" : shortReason(o.reason ?? job.lastError), jobUrl: o.jobUrl };
  if (job.prUrl) m.prUrl = job.prUrl;
  return m;
}

const subject = (m: NotifyMessage) => `${m.key} ${EVENT_LABEL[m.event]}${m.title ? `: ${m.title}` : ""}`;
const lines = (m: NotifyMessage) => [subject(m), ...(m.reason ? [m.reason] : []), `Job: ${m.jobUrl}`, ...(m.prUrl ? [`PR: ${m.prUrl}`] : [])];
const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface NotifierDeps {
  config: () => NotificationsConfig;
  port: () => number;
  /** The channel's keychain secret: the Slack/webhook URL, or the SMTP password. */
  secret: (c: NotifyChannel) => string | undefined;
  fetch: Fetch;
  mailer: Mailer;
  logger: Pick<Logger, "warn">;
  /** Extra attempts after the first (bounded). */
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Replaces every known secret and anything URL-shaped, so an error can never carry a webhook URL or password. */
export function redact(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join("[redacted]");
  return out.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]");
}

export function createNotifier(d: NotifierDeps) {
  const seen = new Set<string>();
  const retries = Math.min(Math.max(d.retries ?? 2, 0), 3);
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  async function deliver(c: NotifyChannel, m: NotifyMessage, secret: string | undefined): Promise<void> {
    if (c.type === "email") {
      await d.mailer({ host: c.smtp!.host, port: c.smtp!.port, secure: c.smtp!.secure, user: c.smtp!.user, password: secret }, { from: c.from!, to: c.to!, subject: subject(m), text: lines(m).join("\n") });
      return;
    }
    if (!secret) throw new Error("no URL in the keychain");
    if (!validHubUrl(secret)) throw new Error("the URL must be https (http only for localhost)");
    const payload = c.type === "slack" ? { text: lines(m).map(slackEscape).join("\n") } : { event: m.event, key: m.key, title: m.title, reason: m.reason, jobUrl: m.jobUrl, ...(m.prUrl ? { prUrl: m.prUrl } : {}) };
    const res = await d.fetch(secret, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }

  async function send(c: NotifyChannel, m: NotifyMessage): Promise<void> {
    let secret: string | undefined;
    try { secret = d.secret(c); } catch { /* treated as missing */ }
    for (let attempt = 0; ; attempt++) {
      try { await deliver(c, m, secret); return; }
      catch (e) {
        if (attempt >= retries) { d.logger.warn({ channel: c.id, type: c.type, event: m.event, err: redact(e instanceof Error ? e.message : "failed", [secret]) }, "notification failed"); return; }
        await sleep(500 * 2 ** attempt);
      }
    }
  }

  /**
   * Sends one event to each enabled channel whose toggle is on. Once per `dedupe` key (job + stage, or job + PR URL).
   * Never throws: notifications are best-effort and must not affect the engine.
   */
  async function notify(event: NotifyEvent, job: NotifyJob, o: { dedupe: string; reason?: string | null }): Promise<void> {
    try {
      const cfg = d.config();
      const targets = cfg.channels.filter((c) => c.enabled && c.events[event]);
      if (!targets.length) return;
      const key = `${job.id}:${event}:${o.dedupe}`;
      if (seen.has(key)) return;
      seen.add(key);
      const m = buildMessage(event, job, { reason: o.reason, jobUrl: jobLink(cfg, d.port(), job.id) });
      await new Promise<void>((r) => setImmediate(r)); // the engine calls us inside its DB transaction: keychain and network work must happen after it returns
      await Promise.all(targets.map((c) => send(c, m)));
    } catch (e) {
      d.logger.warn({ err: redact(e instanceof Error ? e.message : "failed", []) }, "notification failed");
    }
  }
  return { notify };
}
export type Notifier = ReturnType<typeof createNotifier>;

/** Runs each observer; one throwing does not stop the others (the first error is rethrown for the engine to log). */
export function composeObservers<O extends { onStage: (...a: never[]) => void }>(...os: O[]): O {
  return { onStage: (...a: never[]) => { let err: unknown; for (const o of os) { try { o.onStage(...a); } catch (e) { err ??= e; } } if (err) throw err; } } as O;
}

const NEEDS_YOU =new Set(["BLOCKED", "NEEDS_ATTENTION", "AWAITING_CONFIRMATION"]);
/** Maps an engine stage change to an event (or none). Fire-and-forget: the engine's observer is synchronous. */
export function observeStage(n: Notifier, job: NotifyJob, stage: string, reason?: string): void {
  if (NEEDS_YOU.has(stage)) void n.notify("needs_you", job, { dedupe: "needs_you", reason }); // once per job, whichever hold stage it stops in
  else if (stage === "FAILED") void n.notify("job_failed", job, { dedupe: stage, reason });
}
