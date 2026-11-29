import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Notifications } from "@/pages/Notifications";
import type { WriteBackNotification } from "@/lib/types";

const XSS = `<img src=x onerror="window.__pwned=1">`;
const item = (o: Partial<WriteBackNotification>): WriteBackNotification => ({ id: 1, jobId: "j1", jobKey: "JAM-1", kind: "set_state", attempts: 5, lastError: "state not found", failedAt: Date.now() - 60_000, dismissedAt: null, ...o });

let store: WriteBackNotification[];
let calls: { url: string; method: string }[];
beforeEach(() => {
  calls = [];
  store = [item({ id: 1 }), item({ id: 2, jobId: "j2", jobKey: "JAM-2", kind: "comment", attempts: 1, lastError: XSS })];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    if (method === "GET") return new Response(JSON.stringify({ notifications: store }), { status: 200 });
    const m = /\/api\/notifications\/(\d+)\/dismiss$/.exec(url);
    if (m) store = store.filter((x) => x.id !== Number(m[1]));
    else if (url.endsWith("/dismiss-all")) store = [];
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const view = () => render(<MemoryRouter><Notifications /></MemoryRouter>);

describe("Notifications", () => {
  it("lists each failure with key, kind, attempts and reason, linking to the job", async () => {
    view();
    expect(await screen.findByText("state not found")).toBeInTheDocument();
    expect(screen.getByText("set_state")).toBeInTheDocument();
    expect(screen.getByText(/5 attempts/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "JAM-1" })).toHaveAttribute("href", "/jobs/j1");
  });

  it("renders a reason containing HTML as text", async () => {
    const { container } = view();
    expect(await screen.findByText(XSS)).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
  });

  it("dismisses one item with a POST and removes it", async () => {
    view();
    await screen.findByText("state not found");
    await userEvent.click(screen.getAllByRole("button", { name: "Dismiss" })[0]!);
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/api/notifications/1/dismiss"))).toBe(true));
    await waitFor(() => expect(screen.queryByText("state not found")).not.toBeInTheDocument());
    expect(screen.getByText(XSS)).toBeInTheDocument();
  });

  it("clears all and shows the empty state", async () => {
    view();
    await screen.findByText("state not found");
    await userEvent.click(screen.getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/api/notifications/dismiss-all"))).toBe(true));
    expect(await screen.findByText("Nothing needs your attention.")).toBeInTheDocument();
  });

  it("shows the server's error when a dismiss fails", async () => {
    view();
    await screen.findByText("state not found");
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => (init?.method === "POST" ? new Response(JSON.stringify({ error: "already dismissed" }), { status: 409 }) : new Response(JSON.stringify({ notifications: store }), { status: 200 }))));
    await userEvent.click(screen.getAllByRole("button", { name: "Dismiss" })[0]!);
    expect(await screen.findByText("already dismissed")).toBeInTheDocument();
  });
});
