// Guest-facing routes: the page the QR code opens, stay-code unlock, and streaming chat.
import express, { type Request, type Response } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import { db, getPropertyBySlug, getStayByCode, getProperty, type Property } from "./db.ts";
import { activeStayFromToken, rateLimited, secondsUntilStayEnds, sign, stayStatus } from "./auth.ts";
import { runTurn } from "./concierge.ts";

type Msg = Anthropic.Beta.Messages.BetaMessageParam;

const MAX_HISTORY = 60; // messages per conversation before the guest is asked to start fresh
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const guestHtml = fs.readFileSync(new URL("../public/guest.html", import.meta.url), "utf8");

export const guest = express.Router();

const cookieName = (p: Property) => `stay_${p.id}`;
const secure = () => (process.env.PUBLIC_URL || "").startsWith("https://");

function loadProperty(req: Request, res: Response): Property | null {
  const p = getPropertyBySlug(String(req.params.slug));
  if (!p) {
    res.status(404).send("Not found");
    return null;
  }
  return p;
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Try a code; on success set the stay cookie. Returns a guest-facing message on failure. */
function unlock(res: Response, property: Property, code: string): string | null {
  const stay = getStayByCode(code);
  if (!stay || stay.property_id !== property.id) return "That code doesn't match this home. Check your check-in message.";
  const status = stayStatus(stay, property);
  if (status === "upcoming") return `Your code starts working the day before check-in (${stay.check_in}).`;
  if (status === "ended") return "This stay has ended. Thanks for staying with us!";
  if (status === "revoked") return "This code is no longer active. Please contact your host.";
  const maxAge = secondsUntilStayEnds(stay);
  res.cookie(cookieName(property), sign({ stayId: stay.id, exp: Math.floor(Date.now() / 1000) + maxAge }), {
    httpOnly: true, sameSite: "lax", secure: secure(), maxAge: maxAge * 1000, path: `/g/${property.slug}`,
  });
  return null;
}

guest.get("/g/:slug", (req, res) => {
  const p = loadProperty(req, res);
  if (!p) return;
  if (typeof req.query.code === "string") {
    const err = unlock(res, p, req.query.code);
    // Drop the code from the address bar either way.
    return res.redirect(`/g/${p.slug}${err ? `?msg=${encodeURIComponent(err)}` : ""}`);
  }
  res.type("html").send(guestHtml.replaceAll("{{PROPERTY_NAME}}", escapeHtml(p.name)));
});

guest.get("/g/:slug/info", (req, res) => {
  const p = loadProperty(req, res);
  if (!p) return;
  const stay = activeStayFromToken(req.cookies?.[cookieName(p)], p.id);
  res.json({
    name: p.name,
    hostName: p.host_name,
    checkin: p.checkin_time,
    checkout: p.checkout_time,
    unlocked: !!stay,
    stay: stay ? { checkIn: stay.check_in, checkOut: stay.check_out } : null,
  });
});

guest.post("/g/:slug/unlock", (req, res) => {
  const p = loadProperty(req, res);
  if (!p) return;
  const ip = req.ip || "unknown";
  if (rateLimited(`unlock:${ip}`, 20)) return res.status(429).json({ error: "Too many tries. Please wait a bit." });
  const err = unlock(res, p, String(req.body?.code || ""));
  if (err) return res.status(400).json({ error: err });
  res.json({ ok: true });
});

guest.post("/g/:slug/lock", (req, res) => {
  const p = loadProperty(req, res);
  if (!p) return;
  res.clearCookie(cookieName(p), { path: `/g/${p.slug}` });
  res.json({ ok: true });
});

guest.post("/g/:slug/chat", async (req, res) => {
  const p = loadProperty(req, res);
  if (!p) return;
  const stay = activeStayFromToken(req.cookies?.[cookieName(p)], p.id);
  const ip = req.ip || "unknown";
  const limit = stay ? Number(process.env.GUEST_MESSAGES_PER_HOUR || 60) : Number(process.env.PUBLIC_MESSAGES_PER_HOUR || 10);
  if (rateLimited(`chat:${stay ? `stay${stay.id}` : ip}:${p.id}`, limit)) {
    return res.status(429).json({ error: "You've sent a lot of messages. Please try again in a little while." });
  }

  const text = String(req.body?.text || "").slice(0, 4000).trim();
  const image = req.body?.image as { media_type?: string; data?: string } | undefined;
  if (!text && !image) return res.status(400).json({ error: "Empty message" });
  if (image && (!IMAGE_TYPES.includes(String(image.media_type)) || typeof image.data !== "string" || image.data.length > 7_000_000)) {
    return res.status(400).json({ error: "That photo couldn't be used. Try a smaller JPEG or PNG." });
  }

  // Load or start the conversation. A conversation belongs to one property and one access level.
  let convId = String(req.body?.conversationId || "");
  let history: Msg[] = [];
  const row = convId
    ? (db.prepare("SELECT * FROM conversations WHERE id = ?").get(convId) as
        | { id: string; property_id: number; stay_id: number | null; messages: string }
        | undefined)
    : undefined;
  if (row && row.property_id === p.id && (row.stay_id ?? null) === (stay?.id ?? null)) {
    history = JSON.parse(row.messages);
  } else {
    convId = crypto.randomUUID();
    db.prepare("INSERT INTO conversations (id, property_id, stay_id) VALUES (?, ?, ?)").run(convId, p.id, stay?.id ?? null);
  }
  if (history.length >= MAX_HISTORY) {
    return res.status(409).json({ error: "This chat is getting long. Tap New chat to start a fresh one." });
  }

  const content: Anthropic.Beta.Messages.BetaContentBlockParam[] = [];
  if (image) {
    content.push({ type: "image", source: { type: "base64", media_type: image.media_type as "image/jpeg", data: image.data! } });
  }
  content.push({ type: "text", text: text || "What is this, and what should I do?" });
  history.push({ role: "user", content });

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send("conversation", { id: convId });

  try {
    await runTurn(history, getProperty(p.id)!, stay, {
      text: (t) => send("text", t),
      status: (s) => send("status", s),
    });
    db.prepare("UPDATE conversations SET messages = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(history), convId);
    send("done", {});
  } catch (err) {
    console.error("chat error", err);
    send("error", "Sorry, something went wrong. Please try again in a moment.");
  }
  res.end();
});
