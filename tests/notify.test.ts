import { describe, expect, it, vi } from "vitest";
import { FactoryConfig, NotificationsConfig, NOTIFY_EVENTS, type NotifyChannel, type NotifyEvent } from "../src/config/schema.js";
import { composeObservers, createNotifier, jobLink, observeStage, redact, shortReason, type Fetch, type NotifyJob } from "../src/notify/notifier.js";
import { notifySecretSource, saveNotifySecret } from "../src/notify/secrets.js";
import type { Mailer } from "../src/notify/smtp.js";

const SECRET_URL = "https://hooks.slack.test/services/T000/B000/SUPERSECRETTOKEN";
const chan = (o: Record<string, unknown> = {}) => NotificationsConfig.parse({ channels: [{ id: "team", type: "slack", enabled: true, ...o }] });
const job: NotifyJob = { id: "job-1", externalKey: "ENG-7", title: "Add due dates", prUrl: null, lastError: "boom" };

function setup(cfg: NotificationsConfig, o: { fetch?: Fetch; mailer?: Mailer; secret?: (c: NotifyChannel) => string | undefined } = {}) {
  const sent: { url: string; body: string }[] = [];
  const warn = vi.fn();
  const fetch: Fetch = o.fetch ?? (async (url, i) => { sent.push({ url, body: i.body }); return { ok: true, status: 200 }; });
  const mailer: Mailer = o.mailer ?? (async () => {});
  const n = createNotifier({ config: () => cfg, port: () => 4780, secret: o.secret ?? (() => SECRET_URL), fetch, mailer, logger: { warn }, sleep: async () => {} });
  return { n, sent, warn };
}

describe("notifications config", () => {
  it("defaults to no channels, and a channel defaults to disabled with every event on", () => {
    expect(FactoryConfig.parse({}).notifications).toEqual({ dashboardUrl: "", channels: [] });
    const c = NotificationsConfig.parse({ channels: [{ id: "a", type: "webhook" }] }).channels[0]!;
    expect(c.enabled).toBe(false);
    expect(c.events).toEqual({ needs_you: true, pr_ready: true, job_failed: true });
  });
  it("validates ids, types, duplicate ids and email settings", () => {
    expect(() => NotificationsConfig.parse({ channels: [{ id: "A b", type: "slack" }] })).toThrow();
    expect(() => NotificationsConfig.parse({ channels: [{ id: "a", type: "sms" }] })).toThrow();
    expect(() => NotificationsConfig.parse({ channels: [{ id: "a", type: "slack" }, { id: "a", type: "webhook" }] })).toThrow(/unique/);
    expect(() => NotificationsConfig.parse({ channels: [{ id: "m", type: "email" }] })).toThrow(/smtp/);
    expect(NotificationsConfig.parse({ channels: [{ id: "m", type: "email", smtp: { host: "smtp.example.com" }, from: "a@b.c", to: ["d@e.f"] }] }).channels[0]!.smtp!.port).toBe(587);
  });
  it("rejects an http dashboard URL unless it is localhost", () => {
    expect(() => NotificationsConfig.parse({ dashboardUrl: "http://factory.example.com" })).toThrow(/https/);
    expect(NotificationsConfig.parse({ dashboardUrl: "https://factory.example.com" }).dashboardUrl).toBe("https://factory.example.com");
    expect(NotificationsConfig.parse({ dashboardUrl: "http://localhost:4780" }).dashboardUrl).toBe("http://localhost:4780");
  });
});

describe("keychain naming", () => {
  it("uses a per-profile service and a per-channel account", () => {
    expect(notifySecretSource({ id: "team", type: "slack" }, "work")).toEqual({ envName: "FACTORY_NOTIFY_TEAM", keychainService: "software-factory-notify-work", keychainAccount: "slack:team" });
    expect(notifySecretSource({ id: "ops-hook", type: "webhook" }, "home").keychainAccount).toBe("webhook:ops-hook");
    expect(notifySecretSource({ id: "mail", type: "email" }, "home").keychainAccount).toBe("smtp:mail");
  });
  it("stores the value only as the keychain -w argument; config and error output never contain it", async () => {
    let stored = "";
    const run = vi.fn((_f: string, args: string[]) => { if (args[0] === "add-generic-password") stored = args[args.indexOf("-w") + 1]!; return stored; });
    saveNotifySecret({ id: "team", type: "slack" }, SECRET_URL, "work", { run });
    expect(run).toHaveBeenCalledWith("/usr/bin/security", expect.arrayContaining(["-s", "software-factory-notify-work", "-a", "slack:team"]));
    const call = run.mock.calls[0]![1];
    expect(call.filter((a) => a.includes("SUPERSECRETTOKEN"))).toEqual([SECRET_URL]);
    expect(call[call.indexOf("-w") + 1]).toBe(SECRET_URL);
    const cfg = FactoryConfig.parse({ notifications: { channels: [{ id: "team", type: "slack", enabled: true }] } });
    expect(JSON.stringify(cfg)).not.toContain("SUPERSECRETTOKEN");
    // a failing send using the value read back from the "keychain": logs carry no part of it
    const s = setup(cfg.notifications, { secret: () => stored, fetch: async (url) => { throw new Error(`ECONNREFUSED ${url}`); } });
    await s.n.notify("job_failed", job, { dedupe: "FAILED" });
    expect(s.warn).toHaveBeenCalled();
    expect(JSON.stringify(s.warn.mock.calls)).not.toMatch(/SUPERSECRETTOKEN|hooks\.slack/);
  });
});

describe("sending", () => {
  it("only sends for an enabled channel with the event's toggle on, for each event", async () => {
    for (const event of NOTIFY_EVENTS) {
      const others = NOTIFY_EVENTS.filter((e) => e !== event);
      const on = setup(chan({ events: Object.fromEntries(others.map((e) => [e, false])) }));
      await on.n.notify(event, job, { dedupe: "x" });
      expect(on.sent, event).toHaveLength(1);
      for (const other of others) { await on.n.notify(other, job, { dedupe: "x" }); }
      expect(on.sent, `${event} only`).toHaveLength(1);
      const off = setup(chan({ enabled: false }));
      await off.n.notify(event, job, { dedupe: "x" });
      expect(off.sent).toHaveLength(0);
    }
  });
  it("sends nothing with no channels configured", async () => {
    const s = setup(NotificationsConfig.parse({}));
    await s.n.notify("job_failed", job, { dedupe: "FAILED" });
    expect(s.sent).toEqual([]);
  });
  it("sends a webhook as JSON and email through the mailer", async () => {
    const s = setup(NotificationsConfig.parse({ channels: [{ id: "w", type: "webhook", enabled: true }] }));
    await s.n.notify("job_failed", job, { dedupe: "FAILED" });
    expect(JSON.parse(s.sent[0]!.body)).toMatchObject({ event: "job_failed", key: "ENG-7", title: "Add due dates", reason: "boom" });
    const mail = vi.fn(async () => {});
    const m = setup(NotificationsConfig.parse({ channels: [{ id: "m", type: "email", enabled: true, smtp: { host: "smtp.example.com", user: "u" }, from: "f@x.io", to: ["t@x.io"] }] }), { mailer: mail, secret: () => "pw" });
    await m.n.notify("needs_you", job, { dedupe: "BLOCKED" });
    expect(mail).toHaveBeenCalledWith(expect.objectContaining({ host: "smtp.example.com", password: "pw" }), expect.objectContaining({ to: ["t@x.io"], subject: "ENG-7 needs you: Add due dates" }));
  });
  it("refuses a non-https, non-localhost URL from the keychain", async () => {
    const s = setup(chan(), { secret: () => "http://evil.example.com/hook" });
    await s.n.notify("job_failed", job, { dedupe: "FAILED" });
    expect(s.sent).toEqual([]);
    expect(s.warn).toHaveBeenCalled();
    expect(JSON.stringify(s.warn.mock.calls)).not.toContain("evil.example.com");
  });
});

describe("message content", () => {
  it("carries the key, title, a one-line reason of at most 140 characters, and both links; nothing else", async () => {
    const lastError = `${"x".repeat(300)}\ndiff --git a/src/secret.ts b/src/secret.ts\n+const password = 1;\n/Users/me/log.txt`;
    const s = setup(chan(), {});
    await s.n.notify("job_failed", { ...job, lastError, prUrl: "https://github.com/o/r/pull/9" }, { dedupe: "FAILED" });
    const text = (JSON.parse(s.sent[0]!.body) as { text: string }).text;
    expect(text).toContain("ENG-7 job failed: Add due dates");
    expect(text).toContain("x".repeat(140));
    expect(text).not.toContain("x".repeat(141));
    expect(text).not.toMatch(/diff --git|password|\/Users\/me/);
    expect(text).toContain("Job: http://127.0.0.1:4780/#/jobs/job-1");
    expect(text).toContain("PR: https://github.com/o/r/pull/9");
  });
  it("omits the PR link when there is none, and honours a configured dashboard URL", async () => {
    const s = setup(NotificationsConfig.parse({ dashboardUrl: "https://factory.example.com/", channels: [{ id: "t", type: "slack", enabled: true }] }));
    await s.n.notify("needs_you", job, { dedupe: "BLOCKED", reason: "Which API?\nsecond line" });
    const text = (JSON.parse(s.sent[0]!.body) as { text: string }).text;
    expect(text).toContain("Which API?");
    expect(text).not.toContain("second line");
    expect(text).toContain("Job: https://factory.example.com/#/jobs/job-1");
    expect(text).not.toContain("PR:");
  });
  it("shortReason and jobLink", () => {
    expect(shortReason("a\nb")).toBe("a");
    expect(shortReason(null)).toBe("");
    expect(jobLink({ dashboardUrl: "" }, 4999, "j")).toBe("http://127.0.0.1:4999/#/jobs/j");
  });
});

describe("dedupe", () => {
  it("sends once per job and stage, and once per PR URL", async () => {
    const s = setup(chan());
    await s.n.notify("needs_you", job, { dedupe: "BLOCKED" });
    await s.n.notify("needs_you", job, { dedupe: "BLOCKED" });
    await s.n.notify("job_failed", job, { dedupe: "FAILED" });
    await s.n.notify("job_failed", job, { dedupe: "FAILED" });
    expect(s.sent).toHaveLength(2);
    await s.n.notify("pr_ready", job, { dedupe: "https://x/pull/1" });
    await s.n.notify("pr_ready", job, { dedupe: "https://x/pull/1" });
    expect(s.sent).toHaveLength(3);
    await s.n.notify("pr_ready", job, { dedupe: "https://x/pull/2" });
    expect(s.sent).toHaveLength(4);
  });
  it("a job that needs a person notifies once, even across different hold stages", async () => {
    const s = setup(chan());
    observeStage(s.n, job, "BLOCKED");
    observeStage(s.n, job, "NEEDS_ATTENTION");
    await new Promise((r) => setTimeout(r, 20));
    expect(s.sent).toHaveLength(1);
  });
  it("returns to the caller before any keychain lookup or network work", async () => {
    const secret = vi.fn(() => SECRET_URL);
    const s = setup(chan(), { secret });
    observeStage(s.n, job, "FAILED");
    expect(secret).not.toHaveBeenCalled(); // the engine is inside a DB transaction here
    await new Promise((r) => setTimeout(r, 20));
    expect(secret).toHaveBeenCalledTimes(1);
    expect(s.sent).toHaveLength(1);
  });
  it("maps engine stages to events", async () => {
    const s = setup(chan());
    const events: NotifyEvent[] = [];
    const spy = { notify: async (e: NotifyEvent) => { events.push(e); } } as unknown as ReturnType<typeof createNotifier>;
    for (const st of ["BLOCKED", "NEEDS_ATTENTION", "AWAITING_CONFIRMATION", "FAILED", "IMPLEMENTATION", "COMPLETED"]) observeStage(spy, job, st);
    expect(events).toEqual(["needs_you", "needs_you", "needs_you", "job_failed"]);
    expect(s.sent).toEqual([]);
  });
});

describe("failures", () => {
  it("logs without the secret, retries a bounded number of times, and does not stop other channels", async () => {
    const cfg = NotificationsConfig.parse({ channels: [{ id: "bad", type: "slack", enabled: true }, { id: "good", type: "webhook", enabled: true }] });
    let calls = 0;
    const sent: string[] = [];
    const fetch: Fetch = async (url) => {
      if (url.includes("bad")) { calls++; throw new Error(`connect ECONNREFUSED ${url}`); }
      sent.push(url); return { ok: true, status: 200 };
    };
    const s = setup(cfg, { fetch, secret: (c) => `https://hooks.example.test/${c.id}/SUPERSECRETTOKEN` });
    await s.n.notify("job_failed", job, { dedupe: "FAILED" });
    expect(sent).toHaveLength(1);
    expect(calls).toBe(3);
    expect(s.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(s.warn.mock.calls)).not.toMatch(/SUPERSECRETTOKEN|hooks\.example/);
  });
  it("treats an HTTP error as a failure without leaking the URL", async () => {
    const s = setup(chan(), { fetch: async () => ({ ok: false, status: 500 }) });
    await expect(s.n.notify("job_failed", job, { dedupe: "FAILED" })).resolves.toBeUndefined();
    expect(JSON.stringify(s.warn.mock.calls)).toContain("HTTP 500");
    expect(JSON.stringify(s.warn.mock.calls)).not.toContain("SUPERSECRETTOKEN");
  });
  it("redact removes secrets and URLs", () => {
    expect(redact(`fail ${SECRET_URL} pw123`, ["pw123", SECRET_URL])).not.toMatch(/SUPERSECRETTOKEN|pw123|https/);
  });
  it("composeObservers runs every observer even if one throws", () => {
    const a = vi.fn(() => { throw new Error("x"); });
    const b = vi.fn();
    expect(() => composeObservers({ onStage: a }, { onStage: b }).onStage()).toThrow("x");
    expect(b).toHaveBeenCalled();
  });
});
