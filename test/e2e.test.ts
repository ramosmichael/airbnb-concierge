// End-to-end test against a fake Anthropic API: node --test test/
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startStub, requests } from "./stub-anthropic.ts";

const root = path.resolve(import.meta.dirname, "..");
const PORT = 4998, STUB = 4999;
const base = `http://localhost:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "concierge-test-"));
const env = {
  ...process.env, DATA_DIR: dataDir, PORT: String(PORT), ADMIN_PASSWORD: "pw", ALLOW_SIGNUP: "true", ICAL_SYNC_MINUTES: "0", SESSION_SECRET: "test-secret",
  ANTHROPIC_BASE_URL: `http://localhost:${STUB}`, ANTHROPIC_API_KEY: "test-key", ANTHROPIC_AUTH_TOKEN: "",
  NODE_NO_WARNINGS: "1",
};
let server: ChildProcess, stub: import("node:http").Server, code = "";

before(async () => {
  stub = await startStub(STUB);
  const out = execFileSync("node", ["scripts/seed.ts"], { cwd: root, env }).toString();
  code = out.match(/Stay code: (\w+)/)![1];
  server = spawn("node", ["src/server.ts"], { cwd: root, env, stdio: "inherit" });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});
after(() => { server?.kill(); stub?.close(); });

async function chat(body: object, cookie = "") {
  const r = await fetch(`${base}/g/demo-home/chat`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
  const raw = await r.text();
  const events = raw.split("\n\n").filter(Boolean).map((c) => ({ ev: c.match(/^event: (.*)$/m)?.[1], data: JSON.parse(c.match(/^data: (.*)$/m)?.[1] ?? "null") }));
  return { status: r.status, events, text: events.filter((e) => e.ev === "text").map((e) => e.data).join("") };
}
const cookieOf = (r: Response) => (r.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");

let adminCookie = "", stayCookie = "";

test("admin login and dashboard", async () => {
  const bad = await fetch(`${base}/admin/login`, { method: "POST", body: new URLSearchParams({ password: "nope" }), redirect: "manual" });
  assert.equal(bad.headers.get("location"), "/admin/login?err=1");
  const ok = await fetch(`${base}/admin/login`, { method: "POST", body: new URLSearchParams({ password: "pw" }), redirect: "manual" });
  adminCookie = cookieOf(ok);
  assert.match(adminCookie, /admin=/);
  const dash = await fetch(`${base}/admin`, { headers: { Cookie: adminCookie } });
  assert.match(await dash.text(), /Demo Beach Bungalow/);
  const anon = await fetch(`${base}/admin`, { redirect: "manual" });
  assert.equal(anon.status, 302);
});

test("upload a manual, print card, share page", async () => {
  const fd = new FormData();
  fd.set("title", "Stove manual");
  fd.set("file", new Blob(["Push and turn the knob to light the burner."], { type: "text/plain" }), "stove.txt");
  const r = await fetch(`${base}/admin/property/1/manuals`, { method: "POST", body: fd, headers: { Cookie: adminCookie }, redirect: "manual" });
  assert.equal(r.status, 302);
  const card = await (await fetch(`${base}/admin/property/1/card`, { headers: { Cookie: adminCookie } })).text();
  assert.match(card, /<svg/);
  const share = await (await fetch(`${base}/admin/stays/1`, { headers: { Cookie: adminCookie } })).text();
  assert.match(share, new RegExp(`/g/demo-home\\?code=${code}`));
  assert.match(share, new RegExp(`/mcp/${code}`));
});

test("guest without a code gets public info only", async () => {
  const page = await (await fetch(`${base}/g/demo-home`)).text();
  assert.match(page, /Demo Beach Bungalow/);
  const r = await chat({ text: "What is the wifi password?" });
  assert.equal(r.status, 200);
  assert.match(r.text, /private=false/);
  const req = requests.at(-1);
  assert.equal(req.body.model, "claude-opus-5-5");
  assert.equal(req.body.fallbacks, "default");
  assert.match(String(req.headers["anthropic-beta"]), /server-side-fallback-2026-07-01/);
  assert.deepEqual(req.body.tools.map((t: any) => t.name), ["web_search"]);
  assert.equal(req.body.tools[0].user_location.city, "Long Beach");
});

test("wrong code is rejected, right code unlocks via magic link", async () => {
  const bad = await fetch(`${base}/g/demo-home/unlock`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: "WRONG123" }) });
  assert.equal(bad.status, 400);
  const magic = await fetch(`${base}/g/demo-home?code=${code}`, { redirect: "manual" });
  assert.equal(magic.headers.get("location"), "/g/demo-home");
  stayCookie = cookieOf(magic);
  const info = await (await fetch(`${base}/g/demo-home/info`, { headers: { Cookie: stayCookie } })).json();
  assert.equal(info.unlocked, true);
});

test("verified guest gets private info, manuals and host alerts", async () => {
  const r1 = await chat({ text: "What is the wifi password?" }, stayCookie);
  assert.match(r1.text, /private=true/);
  const convId = r1.events.find((e) => e.ev === "conversation")!.data.id;

  const r2 = await chat({ conversationId: convId, text: "Check the stove manual please" }, stayCookie);
  assert.match(r2.text, /Done with tool/);
  assert.ok(r2.events.some((e) => e.ev === "status" && /manual/i.test(e.data)));
  const followUp = requests.at(-1).body.messages;
  assert.equal(followUp.length, 5); // user, assistant, user, assistant(tool_use), user(tool_result)
  assert.match(JSON.stringify(followUp.at(-1)), /Push and turn the knob/);

  const r3 = await chat({ conversationId: convId, text: "The heater is broken" }, stayCookie);
  assert.match(r3.text, /Host alert saved/);
  const dash = await (await fetch(`${base}/admin`, { headers: { Cookie: adminCookie } })).text();
  assert.match(dash, /heater is broken/);
});

test("photo messages are sent as images", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const r = await chat({ text: "What does this light mean?", image: { media_type: "image/png", data: png } }, stayCookie);
  assert.equal(r.status, 200);
  const content = requests.at(-1).body.messages.at(-1).content;
  assert.equal(content[0].type, "image");
  const bad = await chat({ text: "x", image: { media_type: "application/pdf", data: "abc" } }, stayCookie);
  assert.equal(bad.status, 400);
});

test("ended and revoked stays do not unlock", async () => {
  const create = await fetch(`${base}/admin/property/1/stays`, {
    method: "POST", headers: { Cookie: adminCookie }, redirect: "manual",
    body: new URLSearchParams({ guest_label: "Past", check_in: "2024-01-01", check_out: "2024-01-05" }),
  });
  const id = create.headers.get("location")!.split("/").pop();
  const share = await (await fetch(`${base}/admin/stays/${id}`, { headers: { Cookie: adminCookie } })).text();
  const oldCode = share.match(/code=(\w+)/)![1];
  const r = await fetch(`${base}/g/demo-home/unlock`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: oldCode }) });
  assert.match((await r.json()).error, /ended/);
  const m = await fetch(`${base}/mcp/${oldCode}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(m.status, 401);

  // Revoking the active stay locks the guest out right away.
  await fetch(`${base}/admin/stays/1/revoke`, { method: "POST", headers: { Cookie: adminCookie }, redirect: "manual" });
  const info = await (await fetch(`${base}/g/demo-home/info`, { headers: { Cookie: stayCookie } })).json();
  assert.equal(info.unlocked, false);
});

test("MCP endpoint lists and runs tools for an active stay", async () => {
  // Make a fresh active stay (stay 1 was revoked above).
  const today = new Date().toISOString().slice(0, 10);
  const later = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
  const create = await fetch(`${base}/admin/property/1/stays`, {
    method: "POST", headers: { Cookie: adminCookie }, redirect: "manual",
    body: new URLSearchParams({ guest_label: "MCP", check_in: today, check_out: later }),
  });
  const id = create.headers.get("location")!.split("/").pop();
  const share = await (await fetch(`${base}/admin/stays/${id}`, { headers: { Cookie: adminCookie } })).text();
  const mcpCode = share.match(/code=(\w+)/)![1];

  const call = async (method: string, params: object, rid = 1) => {
    const r = await fetch(`${base}/mcp/${mcpCode}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rid, method, params }),
    });
    assert.equal(r.status, 200, await r.clone().text());
    return r.json();
  };
  const init = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.match(init.result.serverInfo.name, /Demo Beach Bungalow/);
  const list = await call("tools/list", {}, 2);
  assert.deepEqual(list.result.tools.map((t: any) => t.name).sort(), ["get_house_guide", "read_manual", "report_issue"]);
  const guide = await call("tools/call", { name: "get_house_guide", arguments: {} }, 3);
  assert.match(guide.result.content[0].text, /example-password/);
  const manual = await call("tools/call", { name: "read_manual", arguments: { manual_id: 1 } }, 4);
  assert.match(manual.result.content[0].text, /Push and turn/);
});

test("hosts sign up and only see their own homes", async () => {
  const signup = await fetch(`${base}/admin/signup`, {
    method: "POST", redirect: "manual",
    body: new URLSearchParams({ name: "Pat", email: "pat@example.com", password: "long-enough-pw" }),
  });
  assert.equal(signup.headers.get("location"), "/admin");
  const pat = cookieOf(signup);
  const dash = await (await fetch(`${base}/admin`, { headers: { Cookie: pat } })).text();
  assert.doesNotMatch(dash, /Demo Beach Bungalow/);
  assert.equal((await fetch(`${base}/admin/property/1`, { headers: { Cookie: pat } })).status, 404);
  assert.equal((await fetch(`${base}/admin/stays/1`, { headers: { Cookie: pat } })).status, 404);

  const create = await fetch(`${base}/admin/property`, {
    method: "POST", headers: { Cookie: pat }, redirect: "manual",
    body: new URLSearchParams({ name: "Pat's Cabin", slug: "pats-cabin", timezone: "America/Denver" }),
  });
  const loc = create.headers.get("location")!;
  assert.match(loc, /\/admin\/property\/\d+/);
  assert.match(await (await fetch(`${base}/admin`, { headers: { Cookie: pat } })).text(), /Pat&#39;s Cabin/);
  // The site owner sees every home.
  assert.match(await (await fetch(`${base}/admin`, { headers: { Cookie: adminCookie } })).text(), /Pat&#39;s Cabin/);

  // Same email can't sign up twice; email login works; wrong password fails.
  const dup = await fetch(`${base}/admin/signup`, { method: "POST", redirect: "manual", body: new URLSearchParams({ name: "X", email: "PAT@example.com", password: "long-enough-pw" }) });
  assert.match(dup.headers.get("location")!, /already/);
  const login = await fetch(`${base}/admin/login`, { method: "POST", redirect: "manual", body: new URLSearchParams({ email: "pat@example.com", password: "long-enough-pw" }) });
  assert.equal(login.headers.get("location"), "/admin");
  const bad = await fetch(`${base}/admin/login`, { method: "POST", redirect: "manual", body: new URLSearchParams({ email: "pat@example.com", password: "wrong-password" }) });
  assert.equal(bad.headers.get("location"), "/admin/login?err=1");
});
