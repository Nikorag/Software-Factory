import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { FactoryDb } from "../db/client.js";
import { decisions, jobs, linearOutbox } from "../db/schema.js";

export interface NotificationsRouteDeps { db: FactoryDb }

/**
 * Failed Linear write-backs that need the user's attention (the Notifications screen). Dismissing only stamps `dismissed_at`:
 * it never retries the write and never touches status, attempts, lastError or nextAttemptAt.
 */
export function registerNotificationsRoutes(app: FastifyInstance, d: NotificationsRouteDeps, requireToken: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>): void {
  const { db } = d;

  app.get<{ Querystring: { includeDismissed?: string } }>("/api/notifications", async (req) => {
    const all = req.query.includeDismissed === "1" || req.query.includeDismissed === "true";
    const rows = db.select({ o: linearOutbox, key: jobs.externalKey }).from(linearOutbox).innerJoin(jobs, eq(jobs.id, linearOutbox.jobId))
      .where(all ? eq(linearOutbox.status, "failed") : and(eq(linearOutbox.status, "failed"), isNull(linearOutbox.dismissedAt))).all();
    const failedAt = (o: typeof linearOutbox.$inferSelect): Date => {
      // The failure time is the `linear.write_failed` decision recorded with it; fall back to when the row was queued.
      const dec = db.select({ at: decisions.createdAt }).from(decisions).where(and(eq(decisions.kind, "linear.write_failed"), eq(decisions.jobId, o.jobId), eq(decisions.decision, `${o.kind} #${o.id}`))).orderBy(desc(decisions.id)).get();
      return dec?.at ?? o.createdAt;
    };
    const items = rows.map(({ o, key }) => ({
      id: o.id, jobId: o.jobId, jobKey: key, kind: o.kind, attempts: o.attempts, lastError: o.lastError, failedAt: failedAt(o).getTime(),
      dismissedAt: o.dismissedAt?.getTime() ?? null,
    })).sort((a, b) => b.failedAt - a.failedAt || b.id - a.id);
    return { notifications: items };
  });

  app.post<{ Params: { id: string } }>("/api/notifications/:id/dismiss", { preHandler: requireToken }, async (req, reply) => {
    if (!/^\d{1,9}$/.test(req.params.id)) return reply.code(400).send({ error: "invalid notification id" });
    const id = Number(req.params.id);
    const row = db.select().from(linearOutbox).where(and(eq(linearOutbox.id, id), eq(linearOutbox.status, "failed"))).get();
    if (!row) return reply.code(404).send({ error: "no such notification" });
    if (row.dismissedAt) return reply.code(409).send({ error: "already dismissed" });
    db.update(linearOutbox).set({ dismissedAt: new Date() }).where(eq(linearOutbox.id, id)).run();
    return { ok: true };
  });

  app.post("/api/notifications/dismiss-all", { preHandler: requireToken }, async () => {
    const r = db.update(linearOutbox).set({ dismissedAt: new Date() }).where(and(eq(linearOutbox.status, "failed"), isNull(linearOutbox.dismissedAt))).run();
    return { ok: true, dismissed: r.changes };
  });
}
