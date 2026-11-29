import { useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { usePoll } from "@/hooks/usePoll";
import { api, send } from "@/lib/api";
import { ago } from "@/lib/format";
import { TONE } from "@/lib/projects";
import type { WriteBackNotification } from "@/lib/types";

/**
 * Failed tracker write-backs and why they failed. Clearing one only hides it: the write is not retried and nothing else changes.
 * Reasons come from remote APIs, so they are only ever rendered as text.
 */
export function Notifications() {
  const { data, error, reload } = usePoll((signal) => api<{ notifications: WriteBackNotification[] }>("/api/notifications", signal), 5000);
  const [busy, setBusy] = useState(false), [msg, setMsg] = useState<string | null>(null);
  const items = data?.notifications ?? [];

  const run = async (path: string) => {
    if (busy) return;
    setBusy(true); setMsg(null);
    const r = await send("POST", path);
    if (!r.ok) setMsg(r.error);
    await reload();
    setBusy(false);
  };

  return (
    <section aria-label="Notifications" className="grid gap-3">
      <div className="flex items-center gap-2">
        <p className="text-sm text-muted-foreground">{items.length === 0 ? "Nothing needs your attention." : `${items.length} failed write-back${items.length === 1 ? "" : "s"}. Clearing one hides it; the write is not retried.`}</p>
        <span className="flex-1" />
        {items.length > 0 ? <Button variant="outline" size="sm" disabled={busy} onClick={() => void run("/api/notifications/dismiss-all")}>Clear all</Button> : null}
      </div>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {msg ? <p role="alert" className="text-sm text-destructive">{msg}</p> : null}
      <ul className="grid gap-2">
        {items.map((n) => (
          <li key={n.id} aria-label={`Notification ${n.id}`} className="grid gap-1 rounded-lg border border-line p-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="size-2 rounded-full" style={{ background: TONE.fail }} aria-hidden />
              <Link to={`/jobs/${n.jobId}`} className="font-semibold hover:underline">{n.jobKey}</Link>
              <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{n.kind}</code>
              <span className="text-xs text-muted-foreground">{n.attempts} attempt{n.attempts === 1 ? "" : "s"} · failed {ago(n.failedAt)}</span>
              <span className="flex-1" />
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(`/api/notifications/${n.id}/dismiss`)}>Dismiss</Button>
            </div>
            <p className="whitespace-pre-wrap break-words text-[13px] text-muted-foreground">{n.lastError ?? "no reason recorded"}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
