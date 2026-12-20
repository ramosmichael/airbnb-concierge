// Host dashboard: properties, house info, manuals, stays and codes, QR cards, alerts, conversations.
import express, { type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import QRCode from "qrcode";
import {
  db, getProperty, saveProperty, listStays, listManuals, getStay, PROPERTY_FIELDS, type Property, type Host,
  getHost, getHostByEmail, createHost, ownerHost, listPropertiesFor, canManage,
} from "./db.ts";
import { syncProperty } from "./ical.ts";
import { adminPasswordOk, checkPassword, hashPassword, newStayCode, rateLimited, sign, stayStatus, verify } from "./auth.ts";

export const admin = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const MANUAL_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp", "text/plain", "text/markdown"];

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function baseUrl(req: Request): string {
  return (process.env.PUBLIC_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Concierge admin</title><link rel="stylesheet" href="/static/admin.css"></head>
<body><header><a href="/admin" class="brand">Concierge admin</a><form method="post" action="/admin/logout"><button class="link">Sign out</button></form></header>
<main>${body}</main></body></html>`;
}

// --- auth: hosts sign in with email + password; the site owner can also sign in with ADMIN_PASSWORD ---
const ADMIN_COOKIE = "admin";
const signupOpen = () => process.env.ALLOW_SIGNUP === "true";

function setSession(res: Response, hostId: number) {
  const days = 30;
  res.cookie(ADMIN_COOKIE, sign({ hostId, exp: Math.floor(Date.now() / 1000) + days * 86400 }), {
    httpOnly: true, sameSite: "strict", secure: (process.env.PUBLIC_URL || "").startsWith("https://"), maxAge: days * 86400_000, path: "/admin",
  });
}
function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const hostId = verify<{ hostId: number }>(req.cookies?.[ADMIN_COOKIE])?.hostId;
  const host = hostId ? getHost(hostId) : undefined;
  if (!host) return res.redirect("/admin/login");
  res.locals.host = host;
  next();
}
const hostOf = (res: Response) => res.locals.host as Host;

/** Load a property the signed-in host may manage, or send 404. */
function own(res: Response, id: number): Property | null {
  const p = getProperty(id);
  if (!p || !canManage(hostOf(res), p)) {
    res.status(404).send(page("Not found", "<p>Not found.</p>"));
    return null;
  }
  return p;
}

function authPage(title: string, body: string) {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/static/admin.css"><title>${esc(title)}</title></head>
<body><main class="narrow"><h1>${esc(title)}</h1>${body}</main></body></html>`;
}

admin.get("/admin/login", (req, res) => {
  const err = req.query.err ? `<p class="error">Wrong email or password.</p>` : "";
  res.send(authPage("Concierge sign in", `${err}
<form method="post" action="/admin/login">
<label>Email <span class="muted">leave blank to use the owner password</span><input type="email" name="email" autocomplete="username"></label>
<label>Password<input type="password" name="password" autocomplete="current-password" required></label>
<button>Sign in</button></form>
${signupOpen() ? `<p>New host? <a href="/admin/signup">Create an account</a></p>` : ""}`));
});
admin.post("/admin/login", (req, res) => {
  if (rateLimited(`login:${req.ip}`, 10)) return res.redirect("/admin/login?err=1");
  const email = String(req.body?.email || "").trim();
  const password = String(req.body?.password || "");
  if (!email) {
    if (!adminPasswordOk(password)) return res.redirect("/admin/login?err=1");
    setSession(res, ownerHost().id);
    return res.redirect("/admin");
  }
  const host = getHostByEmail(email);
  if (!host || !checkPassword(password, host.password_hash)) return res.redirect("/admin/login?err=1");
  setSession(res, host.id);
  res.redirect("/admin");
});
admin.get("/admin/signup", (req, res) => {
  if (!signupOpen()) return res.status(404).send(authPage("Sign-up is closed", "<p>Ask the site owner for an account.</p>"));
  const err = req.query.err ? `<p class="error">${esc(req.query.err)}</p>` : "";
  res.send(authPage("Create a host account", `${err}
<form method="post" action="/admin/signup">
<label>Your name<input name="name" required></label>
<label>Email<input type="email" name="email" autocomplete="username" required></label>
<label>Password <span class="muted">at least 10 characters</span><input type="password" name="password" minlength="10" autocomplete="new-password" required></label>
<button>Create account</button></form><p><a href="/admin/login">Already have an account?</a></p>`));
});
admin.post("/admin/signup", (req, res) => {
  if (!signupOpen()) return res.status(404).send("Not found");
  if (rateLimited(`signup:${req.ip}`, 5)) return res.redirect("/admin/signup?err=" + encodeURIComponent("Too many sign-ups. Try again later."));
  const email = String(req.body?.email || "").trim().toLowerCase();
  const name = String(req.body?.name || "").trim().slice(0, 80);
  const password = String(req.body?.password || "");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email === "owner") return res.redirect("/admin/signup?err=" + encodeURIComponent("Please enter a valid email."));
  if (password.length < 10) return res.redirect("/admin/signup?err=" + encodeURIComponent("Password must be at least 10 characters."));
  if (getHostByEmail(email)) return res.redirect("/admin/signup?err=" + encodeURIComponent("That email already has an account. Sign in instead."));
  setSession(res, createHost(email, name, hashPassword(password)));
  res.redirect("/admin");
});
admin.post("/admin/logout", (_req, res) => {
  res.clearCookie(ADMIN_COOKIE, { path: "/admin" });
  res.redirect("/admin/login");
});

admin.use("/admin", requireAdmin);

// --- dashboard ---
admin.get("/admin", (_req, res) => {
  const host = hostOf(res);
  const props = listPropertiesFor(host);
  const ids = props.map((p) => p.id);
  const alerts = ids.length
    ? (db.prepare(`SELECT a.*, p.name AS property_name, s.guest_label FROM alerts a JOIN properties p ON p.id = a.property_id
              LEFT JOIN stays s ON s.id = a.stay_id WHERE a.resolved = 0 AND a.property_id IN (${ids.map(() => "?").join(",")})
              ORDER BY a.id DESC LIMIT 50`).all(...ids) as Array<Record<string, unknown>>)
    : [];
  res.send(page("Dashboard", `
<p class="muted">Signed in as ${esc(host.is_owner ? "site owner" : host.email)}</p>
<h1>Properties</h1>
${props.length ? `<ul class="cards">${props.map((p) => `<li><a href="/admin/property/${p.id}"><strong>${esc(p.name)}</strong><br><span class="muted">${esc(p.address)}</span></a></li>`).join("")}</ul>` : `<p>No properties yet.</p>`}
<p><a class="button" href="/admin/property/new">Add a property</a></p>
<h2>Open alerts</h2>
${alerts.length ? `<table><tr><th>When (UTC)</th><th>Property</th><th>Guest</th><th>Urgency</th><th>Summary</th><th></th></tr>
${alerts.map((a) => `<tr class="u-${esc(a.urgency)}"><td>${esc(a.created_at)}</td><td>${esc(a.property_name)}</td><td>${esc(a.guest_label)}</td><td>${esc(a.urgency)}</td><td>${esc(a.summary)}</td>
<td><form method="post" action="/admin/alerts/${a.id}/resolve"><button class="small">Resolve</button></form></td></tr>`).join("")}</table>` : `<p class="muted">No open alerts.</p>`}
`));
});

admin.post("/admin/alerts/:id/resolve", (req, res) => {
  const a = db.prepare("SELECT property_id FROM alerts WHERE id = ?").get(Number(req.params.id)) as { property_id: number } | undefined;
  if (!a || !own(res, a.property_id)) return;
  db.prepare("UPDATE alerts SET resolved = 1 WHERE id = ?").run(Number(req.params.id));
  res.redirect("/admin");
});

// --- property form ---
function propertyForm(p: Partial<Property>, action: string): string {
  const f = (name: keyof Property, label: string, hint = "", type = "text") =>
    `<label>${label}${hint ? ` <span class="muted">${hint}</span>` : ""}<input type="${type}" name="${name}" value="${esc(p[name])}"></label>`;
  const t = (name: keyof Property, label: string, hint: string, rows = 12) =>
    `<label>${label} <span class="muted">${hint}</span><textarea name="${name}" rows="${rows}">${esc(p[name])}</textarea></label>`;
  return `<form method="post" action="${action}" class="form">
<div class="grid">
${f("name", "Property name")}
${f("slug", "Link name", "letters, numbers and dashes; used in the QR link")}
${f("address", "Address")}
${f("city", "City", "used for local search")}
${f("region", "State / region")}
${f("country", "Country code", "e.g. US")}
${f("timezone", "Time zone", "e.g. America/Los_Angeles")}
${f("host_name", "Host name")}
${f("host_phone", "Host phone for alerts", "E.164, e.g. +13105551234")}
${f("checkin_time", "Check-in time")}
${f("checkout_time", "Checkout time")}
</div>
<label>Airbnb calendar link <span class="muted">Optional. In Airbnb, open the listing’s calendar settings and choose Export calendar, then paste the link here. A stay code is created for every booking automatically.</span>
<input type="url" name="ical_url" value="${esc(p.ical_url)}" placeholder="https://www.airbnb.com/calendar/ical/....ics"></label>
${t("public_info", "Public guide", "Anyone who scans can see this: your favorite food spots, coffee, getting around, parking in the area, neighborhood tips.")}
${t("private_info", "Private house info", "Only guests with a stay code: Wi-Fi, door and lockbox codes, how the stove/TV/thermostat/washer work, trash day, house rules, checkout steps, what to do if something breaks.", 18)}
<button>Save</button></form>`;
}

function cleanSlug(s: string) {
  return s.toLowerCase().trim().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

admin.get("/admin/property/new", (_req, res) => {
  res.send(page("New property", `<h1>New property</h1>${propertyForm({ country: "US", timezone: "America/Los_Angeles", checkin_time: "16:00", checkout_time: "11:00" }, "/admin/property")}`));
});

function readPropertyForm(req: Request): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const k of PROPERTY_FIELDS) fields[k] = String(req.body?.[k] ?? "").trim();
  fields.slug = cleanSlug(fields.slug || fields.name) || `home-${Date.now().toString(36)}`;
  fields.country = (fields.country || "US").toUpperCase().slice(0, 2);
  try {
    new Intl.DateTimeFormat("en", { timeZone: fields.timezone });
  } catch {
    fields.timezone = "America/Los_Angeles";
  }
  return fields;
}

admin.post("/admin/property", (req, res) => {
  try {
    const id = saveProperty(readPropertyForm(req), undefined, hostOf(res).id);
    res.redirect(`/admin/property/${id}`);
  } catch (e) {
    res.status(400).send(page("Error", `<p class="error">Could not save: ${esc((e as Error).message)}. The link name may already be in use.</p><p><a href="javascript:history.back()">Back</a></p>`));
  }
});

admin.post("/admin/property/:id", (req, res) => {
  const id = Number(req.params.id);
  if (!own(res, id)) return;
  try {
    saveProperty(readPropertyForm(req), id);
    res.redirect(`/admin/property/${id}?saved=1`);
  } catch (e) {
    res.status(400).send(page("Error", `<p class="error">Could not save: ${esc((e as Error).message)}</p>`));
  }
});

admin.get("/admin/property/:id", async (req, res) => {
  const p = own(res, Number(req.params.id));
  if (!p) return;
  const stays = listStays(p.id);
  const manuals = listManuals(p.id);
  const guestUrl = `${baseUrl(req)}/g/${p.slug}`;
  const today = new Date().toISOString().slice(0, 10);
  res.send(page(p.name, `
<h1>${esc(p.name)}</h1>
${req.query.saved ? `<p class="ok">Saved.</p>` : ""}
<p>Guest link: <a href="${esc(guestUrl)}" target="_blank">${esc(guestUrl)}</a> ·
<a href="/admin/property/${p.id}/card" target="_blank">Print QR card</a> ·
<a href="/admin/property/${p.id}/conversations">Guest conversations</a></p>

<h2>Stays</h2>
${p.ical_url ? `<p class="muted">Airbnb calendar: ${p.ical_synced_at ? `last synced ${esc(p.ical_synced_at)} UTC · ${esc(p.ical_status)}` : "not synced yet"}
<form method="post" action="/admin/property/${p.id}/sync" class="inline-form"><button class="link">Sync now</button></form></p>`
  : `<p class="muted">Tip: add your Airbnb calendar link under House info to create stay codes automatically.</p>`}
<form method="post" action="/admin/property/${p.id}/stays" class="inline">
<label>Guest <input name="guest_label" placeholder="e.g. Sam, 2 adults"></label>
<label>Check-in <input type="date" name="check_in" required value="${today}"></label>
<label>Checkout <input type="date" name="check_out" required></label>
<button>Create stay code</button></form>
${stays.length ? `<table><tr><th>Guest</th><th>Dates</th><th>Code</th><th>Status</th><th></th></tr>
${stays.map((s) => `<tr><td>${esc(s.guest_label)}${s.external_uid ? ` <span class="muted">(from calendar)</span>` : ""}</td><td>${esc(s.check_in)} → ${esc(s.check_out)}</td><td><code>${esc(s.code)}</code></td>
<td>${stayStatus(s, p)}</td><td><a href="/admin/stays/${s.id}">Share</a>${s.revoked ? "" : ` · <form method="post" action="/admin/stays/${s.id}/revoke" class="inline-form"><button class="link">Revoke</button></form>`}</td></tr>`).join("")}</table>` : `<p class="muted">No stays yet.</p>`}

<h2>Appliance manuals</h2>
<p class="muted">Upload PDFs, photos of instructions, or text. The concierge opens them to answer how-to and troubleshooting questions.</p>
${manuals.length ? `<ul>${manuals.map((m) => `<li>#${m.id} ${esc(m.title)} <span class="muted">(${esc(m.media_type)})</span>
<form method="post" action="/admin/manuals/${m.id}/delete" class="inline-form"><button class="link">Delete</button></form></li>`).join("")}</ul>` : ""}
<form method="post" action="/admin/property/${p.id}/manuals" enctype="multipart/form-data" class="inline">
<label>Title <input name="title" placeholder="e.g. Bosch dishwasher" required></label>
<label>File <input type="file" name="file" accept=".pdf,.jpg,.jpeg,.png,.webp,.txt,.md" required></label>
<button>Upload</button></form>

<h2>House info</h2>
${propertyForm(p, `/admin/property/${p.id}`)}
`));
});

// --- stays ---
admin.post("/admin/property/:id/sync", async (req, res) => {
  const p = own(res, Number(req.params.id));
  if (!p) return;
  await syncProperty(p);
  res.redirect(`/admin/property/${p.id}`);
});

admin.post("/admin/property/:id/stays", (req, res) => {
  const p = own(res, Number(req.params.id));
  if (!p) return;
  const checkIn = String(req.body?.check_in || "");
  const checkOut = String(req.body?.check_out || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(checkIn) || !/^\d{4}-\d{2}-\d{2}$/.test(checkOut) || checkOut < checkIn) {
    return res.status(400).send(page("Error", `<p class="error">Please give a check-in date and a checkout date on or after it.</p><p><a href="/admin/property/${p.id}">Back</a></p>`));
  }
  const r = db
    .prepare("INSERT INTO stays (property_id, guest_label, code, check_in, check_out) VALUES (?, ?, ?, ?, ?)")
    .run(p.id, String(req.body?.guest_label || "").slice(0, 100), newStayCode(), checkIn, checkOut);
  res.redirect(`/admin/stays/${r.lastInsertRowid}`);
});

admin.post("/admin/stays/:id/revoke", (req, res) => {
  const s = getStay(Number(req.params.id));
  if (!s) return res.status(404).send("Not found");
  if (!own(res, s.property_id)) return;
  db.prepare("UPDATE stays SET revoked = 1 WHERE id = ?").run(s.id);
  res.redirect(`/admin/property/${s.property_id}`);
});

admin.get("/admin/stays/:id", async (req, res) => {
  const s = getStay(Number(req.params.id));
  if (!s) return res.status(404).send("Not found");
  const p = own(res, s.property_id);
  if (!p) return;
  const base = baseUrl(req);
  const magic = `${base}/g/${p.slug}?code=${s.code}`;
  const mcpUrl = `${base}/mcp/${s.code}`;
  const qr = await QRCode.toDataURL(magic, { width: 360, margin: 1 });
  const message =
    `Your digital concierge for ${p.name} is ready. Ask it anything during your stay: food nearby, getting around, how things in the home work, or if something isn't working.\n\n` +
    `Open: ${magic}\n\nOr scan the QR code in the home and enter code ${s.code}. It works from the day before check-in until checkout.`;
  res.send(page("Share stay", `
<h1>${esc(s.guest_label || "Guest")} · ${esc(s.check_in)} → ${esc(s.check_out)}</h1>
<p>Status: <strong>${stayStatus(s, p)}</strong> · Code: <code class="big">${esc(s.code)}</code></p>
<h2>Paste into your Airbnb check-in message</h2>
<textarea rows="7" readonly onclick="this.select()">${esc(message)}</textarea>
<h2>Direct link</h2>
<p><a href="${esc(magic)}" target="_blank">${esc(magic)}</a></p>
<img src="${qr}" alt="QR code for this stay" width="220">
<h2>For guests who use Claude or ChatGPT</h2>
<p class="muted">They can add this as a custom connector (Claude: Settings → Connectors → Add custom connector; ChatGPT: developer mode → add MCP server, no authentication). It stops working after checkout.</p>
<p><code>${esc(mcpUrl)}</code></p>
<p><a href="/admin/property/${p.id}">← Back to ${esc(p.name)}</a></p>
`));
});

// --- manuals ---
admin.post("/admin/property/:id/manuals", upload.single("file"), (req, res) => {
  const p = own(res, Number(req.params.id));
  if (!p) return;
  const file = req.file;
  let type = file?.mimetype || "";
  if (file && /\.md$/i.test(file.originalname)) type = "text/markdown";
  if (!file || !MANUAL_TYPES.includes(type)) {
    return res.status(400).send(page("Error", `<p class="error">Upload a PDF, JPEG, PNG, WebP or text file.</p><p><a href="/admin/property/${p.id}">Back</a></p>`));
  }
  db.prepare("INSERT INTO manuals (property_id, title, media_type, data) VALUES (?, ?, ?, ?)")
    .run(p.id, String(req.body?.title || file.originalname).slice(0, 120), type, file.buffer);
  res.redirect(`/admin/property/${p.id}`);
});

admin.post("/admin/manuals/:id/delete", (req, res) => {
  const row = db.prepare("SELECT property_id FROM manuals WHERE id = ?").get(Number(req.params.id)) as { property_id: number } | undefined;
  if (!row) return res.status(404).send("Not found");
  if (!own(res, row.property_id)) return;
  db.prepare("DELETE FROM manuals WHERE id = ?").run(Number(req.params.id));
  res.redirect(`/admin/property/${row.property_id}`);
});

// --- printable QR card ---
admin.get("/admin/property/:id/card", async (req, res) => {
  const p = own(res, Number(req.params.id));
  if (!p) return;
  const url = `${baseUrl(req)}/g/${p.slug}`;
  const svg = await QRCode.toString(url, { type: "svg", margin: 1 });
  res.send(`<!doctype html><html><head><meta charset="utf-8"><title>QR card · ${esc(p.name)}</title><link rel="stylesheet" href="/static/card.css"></head>
<body><div class="card"><p class="eyebrow">${esc(p.name)}</p><h1>Your digital concierge</h1>
<p>Food nearby, getting around, events, how things in the home work, and help if something isn't working.</p>
<div class="qr">${svg}</div><p class="steps">1. Scan with your phone camera<br>2. Enter the stay code from your check-in message</p>
<p class="url">${esc(url)}</p></div><p class="noprint"><button onclick="print()">Print</button></p></body></html>`);
});

// --- conversations ---
admin.get("/admin/property/:id/conversations", (req, res) => {
  const p = own(res, Number(req.params.id));
  if (!p) return;
  const rows = db
    .prepare(`SELECT c.id, c.updated_at, c.messages, s.guest_label FROM conversations c LEFT JOIN stays s ON s.id = c.stay_id
              WHERE c.property_id = ? AND c.messages != '[]' ORDER BY c.updated_at DESC LIMIT 30`)
    .all(p.id) as Array<{ id: string; updated_at: string; messages: string; guest_label: string | null }>;
  const render = (json: string) =>
    (JSON.parse(json) as Array<{ role: string; content: unknown }>)
      .map((m) => {
        const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content as Array<{ type: string; text?: string }>);
        const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
        const photo = blocks.some((b) => b.type === "image") ? "📷 " : "";
        return text || photo ? `<p class="${m.role}"><strong>${m.role === "user" ? "Guest" : "Concierge"}:</strong> ${photo}${esc(text)}</p>` : "";
      })
      .join("");
  res.send(page("Conversations", `<h1>Guest conversations · ${esc(p.name)}</h1>
<p class="muted">Recent questions show you what to add to your house info.</p>
${rows.map((r) => `<details><summary>${esc(r.updated_at)} UTC · ${esc(r.guest_label || "No stay code")}</summary><div class="convo">${render(r.messages)}</div></details>`).join("") || "<p>No conversations yet.</p>"}
<p><a href="/admin/property/${p.id}">← Back</a></p>`));
});
