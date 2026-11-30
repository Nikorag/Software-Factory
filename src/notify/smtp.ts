import { connect as tlsConnect } from "node:tls";
import { connect as netConnect, type Socket } from "node:net";

export interface Mail { from: string; to: string[]; subject: string; text: string }
export interface SmtpOptions { host: string; port: number; secure: boolean; user?: string; password?: string }
export type Mailer = (o: SmtpOptions, mail: Mail) => Promise<void>;

const clean = (s: string) => s.replace(/[\r\n]+/g, " ");

/** A deliberately small SMTP client (EHLO, STARTTLS or implicit TLS, AUTH PLAIN, one plain-text message). Tests inject a fake `Mailer`. */
export const smtpSend: Mailer = (o, mail) => new Promise<void>((resolve, reject) => {
  let sock: Socket | undefined;
  let buf = "";
  let waiter: ((r: { code: number }) => void) | undefined;
  const fail = (e: Error) => { clearTimeout(timer); sock?.destroy(); reject(e); };
  const timer = setTimeout(() => fail(new Error("SMTP timeout")), 20_000);
  const wire = (s: Socket) => {
    sock = s; buf = "";
    s.setEncoding("utf8");
    s.on("error", fail);
    s.on("data", (d: string) => {
      buf += d;
      const lines = buf.split("\r\n");
      const last = lines[lines.length - 2];
      if (lines.length >= 2 && last !== undefined && /^\d{3} /.test(last) && waiter) { const w = waiter; waiter = undefined; buf = ""; w({ code: Number(last.slice(0, 3)) }); }
    });
  };
  const read = () => new Promise<{ code: number }>((res) => { waiter = res; });
  const expectCode = async (ok: number[], what: string) => { const r = await read(); if (!ok.includes(r.code)) throw new Error(`SMTP ${what} failed (${r.code})`); };
  const cmd = async (line: string, ok: number[], what: string) => { const p = expectCode(ok, what); sock!.write(`${line}\r\n`); await p; };
  (async () => {
    if (o.secure) { const s = tlsConnect({ host: o.host, port: o.port, servername: o.host }); wire(s); const g = expectCode([220], "greeting"); await g; }
    else { const s = netConnect({ host: o.host, port: o.port }); wire(s); await expectCode([220], "greeting"); }
    await cmd("EHLO software-factory", [250], "EHLO");
    if (!o.secure) {
      await cmd("STARTTLS", [220], "STARTTLS");
      const plain = sock!; plain.removeAllListeners("data");
      const s = tlsConnect({ socket: plain, servername: o.host });
      wire(s);
      await new Promise<void>((r) => s.once("secureConnect", r));
      await cmd("EHLO software-factory", [250], "EHLO");
    }
    if (o.user && o.password) await cmd(`AUTH PLAIN ${Buffer.from(`\0${o.user}\0${o.password}`).toString("base64")}`, [235], "authentication");
    await cmd(`MAIL FROM:<${clean(mail.from)}>`, [250], "MAIL FROM");
    for (const t of mail.to) await cmd(`RCPT TO:<${clean(t)}>`, [250, 251], "RCPT TO");
    await cmd("DATA", [354], "DATA");
    const body = mail.text.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
    await cmd(`From: ${clean(mail.from)}\r\nTo: ${mail.to.map(clean).join(", ")}\r\nSubject: ${clean(mail.subject)}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n.`, [250], "message");
    sock!.write("QUIT\r\n");
    clearTimeout(timer); sock!.end(); resolve();
  })().catch((e: unknown) => fail(new Error(e instanceof Error ? e.message : "SMTP error")));
});
