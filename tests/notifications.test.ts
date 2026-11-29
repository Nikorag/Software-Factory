import { mkdirSync } from "node:fs";
import { join } from "node:path";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { enqueue } from "../src/core/jobs.js";
import { openDb } from "../src/db/client.js";
import { decisions, linearOutbox, projects } from "../src/db/schema.js";
import { buildServer } from "../src/server/app.js";
import { HealthChecker, counts } from "../src/service/metrics.js";
import { fixtureConfig } from "./helpers/config.js";
import { tmp } from "./helpers/git-fixture.js";

const TOKEN = "t".repeat(64);
const HOST = { host: "127.0.0.1:4780" };
const AUTH = { ...HOST, authorization: `Bearer ${TOKEN}` };

function setup() {
  const { db } = openDb(":memory:");
  const dataDir = tmp();
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  db.insert(projects).values({ id: "p", configJson: "{}" }).run();
  const config = fixtureConfig();
  const build = () => buildServer({ db, logger: pino({ level: "silent" }), config, dataDir, port: 4780, controlToken: TOKEN, health: new HealthChecker({ sandboxAvailable: () => true }) });
  const job = enqueue(db, { projectId: "p", externalId: "JAM-1", externalKey: "JAM-1" }).job;
  let n = 0;
  const outbox = (o: Partial<typeof linearOutbox.$inferInsert> = {}) =>
    db.insert(linearOutbox).values({ jobId: job.id, issueId: "i1", kind: "comment", payloadJson: "{}", idempotencyKey: `k${++n}`, status: "failed", attempts: 5, lastError: "boom", ...o }).returning().get();
  return { db, build, app: build(), job, outbox };
}
type S = ReturnType<typeof setup>;
const list = async (app: S["app"], q = "") => (await app.inject({ method: "GET", url: `/api/notifications${q}`, headers: HOST, remoteAddress: "127.0.0.1" })).json() as { notifications: { id: number; jobKey: string; kind: string; attempts: number; lastError: string; failedAt: number }[] };
const dismiss = (app: S["app"], path: string, headers: Record<string, string> = AUTH) => app.inject({ method: "POST", url: path, headers, remoteAddress: "127.0.0.1", payload: {} });

describe("notifications API", () => {
  it("lists failed write-backs newest first with key, kind, attempts, reason and time; ignores pending and done", async () => {
    const s = setup();
    const a = s.outbox({ kind: "set_state", lastError: "<img src=x onerror=1> state not found" });
    const b = s.outbox({ kind: "link_pr", attempts: 2 });
    s.outbox({ status: "pending" }); s.outbox({ status: "done" });
    s.db.insert(decisions).values({ jobId: s.job.id, kind: "linear.write_failed", decision: `set_state #${a.id}`, actor: "factory", createdAt: new Date(1_000) }).run();
    s.db.insert(decisions).values({ jobId: s.job.id, kind: "linear.write_failed", decision: `link_pr #${b.id}`, actor: "factory", createdAt: new Date(2_000) }).run();
    const { notifications: n } = await list(s.app);
    expect(n.map((x) => x.id)).toEqual([b.id, a.id]);
    expect(n[1]).toMatchObject({ jobKey: "JAM-1", kind: "set_state", attempts: 5, lastError: "<img src=x onerror=1> state not found", failedAt: 1_000 });
  });

  it("hides a dismissed row, leaves the row untouched, and keeps it hidden after a rebuild on the same db", async () => {
    const s = setup();
    const row = s.outbox({ nextAttemptAt: null });
    const keep = s.outbox();
    const r = await dismiss(s.app, `/api/notifications/${row.id}/dismiss`);
    expect(r.statusCode).toBe(200);
    expect((await list(s.app)).notifications.map((x) => x.id)).toEqual([keep.id]);
    expect((await list(s.app, "?includeDismissed=1")).notifications).toHaveLength(2);
    const after = s.db.select().from(linearOutbox).where(eq(linearOutbox.id, row.id)).get()!;
    expect(after).toMatchObject({ status: "failed", lastError: "boom", attempts: 5, nextAttemptAt: null, doneAt: null });
    expect(after.dismissedAt).not.toBeNull();
    expect((await list(s.build())).notifications.map((x) => x.id)).toEqual([keep.id]);
  });

  it("requires the token to dismiss one or all, and changes nothing without it", async () => {
    const s = setup();
    const row = s.outbox();
    for (const path of [`/api/notifications/${row.id}/dismiss`, "/api/notifications/dismiss-all"]) {
      expect((await dismiss(s.app, path, HOST)).statusCode).toBe(401);
      expect((await dismiss(s.app, path, { ...HOST, authorization: "Bearer wrong" })).statusCode).toBe(401);
    }
    expect((await list(s.app)).notifications).toHaveLength(1);
  });

  it("answers unknown, non-failed, malformed and already dismissed ids with a clear 4xx, not a 500", async () => {
    const s = setup();
    const row = s.outbox(), pending = s.outbox({ status: "pending" });
    expect((await dismiss(s.app, "/api/notifications/9999/dismiss")).statusCode).toBe(404);
    expect((await dismiss(s.app, `/api/notifications/${pending.id}/dismiss`)).statusCode).toBe(404);
    expect((await dismiss(s.app, "/api/notifications/abc/dismiss")).statusCode).toBe(400);
    expect((await dismiss(s.app, `/api/notifications/${row.id}/dismiss`)).statusCode).toBe(200);
    const again = await dismiss(s.app, `/api/notifications/${row.id}/dismiss`);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: "already dismissed" });
  });

  it("dismiss-all clears every failed row without touching pending ones", async () => {
    const s = setup();
    s.outbox(); s.outbox(); const pending = s.outbox({ status: "pending", lastError: null, attempts: 0 });
    const r = await dismiss(s.app, "/api/notifications/dismiss-all");
    expect(r.json()).toEqual({ ok: true, dismissed: 2 });
    expect((await list(s.app)).notifications).toEqual([]);
    expect(s.db.select().from(linearOutbox).where(eq(linearOutbox.id, pending.id)).get()).toMatchObject({ status: "pending", dismissedAt: null });
    expect((await dismiss(s.app, "/api/notifications/dismiss-all")).json()).toEqual({ ok: true, dismissed: 0 });
  });

  it("drops dismissed failures from the status-bar count but keeps pending ones", async () => {
    const s = setup();
    const row = s.outbox(); s.outbox(); s.outbox({ status: "pending" });
    expect(counts(s.db).outbox).toEqual({ pending: 1, failed: 2 });
    await dismiss(s.app, `/api/notifications/${row.id}/dismiss`);
    expect(counts(s.db).outbox).toEqual({ pending: 1, failed: 1 });
  });

  it("has dismissed_at in the migrations", () => {
    const { raw } = openDb(":memory:");
    const cols = (raw.prepare("select name from pragma_table_info('linear_outbox')").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("dismissed_at");
  });
});
