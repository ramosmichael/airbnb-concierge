// Stay codes, stay-date checks and signed session tokens.
import crypto from "node:crypto";
import { getStay, getProperty, type Stay, type Property } from "./db.ts";

const SECRET = process.env.SESSION_SECRET || "";
if (!SECRET) {
  console.warn("SESSION_SECRET is not set; using a random secret (guest sessions reset on restart).");
}
const secret = SECRET || crypto.randomBytes(32).toString("hex");

// Days before check-in that a code already works (so guests can plan their arrival).
const DAYS_BEFORE = Number(process.env.ACCESS_DAYS_BEFORE ?? 1);

// No 0/O/1/I/L so codes are easy to read off a phone.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export function newStayCode(length = 8): string {
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

/** Today's date (YYYY-MM-DD) in the property's time zone. */
export function todayIn(timezone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function addDays(date: string, days: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export type StayStatus = "active" | "upcoming" | "ended" | "revoked";

/** A stay is active from DAYS_BEFORE days before check-in through the end of checkout day, in the property's time zone. */
export function stayStatus(stay: Stay, property: Property, now = new Date()): StayStatus {
  if (stay.revoked) return "revoked";
  const today = todayIn(property.timezone, now);
  if (today < addDays(stay.check_in, -DAYS_BEFORE)) return "upcoming";
  if (today > stay.check_out) return "ended";
  return "active";
}

/** Seconds until the end of checkout day (approximate, used for cookie/token lifetime). */
export function secondsUntilStayEnds(stay: Stay): number {
  const end = new Date(addDays(stay.check_out, 1) + "T12:00:00Z").getTime();
  return Math.max(60, Math.floor((end - Date.now()) / 1000));
}

// --- Signed tokens: base64url(json).base64url(hmac) ---
export function sign(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const mac = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${mac}`;
}
export function verify<T = Record<string, unknown>>(token: string | undefined): T | null {
  if (!token || !token.includes(".")) return null;
  const [body, mac] = token.split(".");
  const expected = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as T & { exp?: number };
    if (payload.exp && payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Re-check a guest token against the database so revoking or editing a stay takes effect immediately. */
export function activeStayFromToken(token: string | undefined, propertyId: number): Stay | null {
  const p = verify<{ stayId: number }>(token);
  if (!p?.stayId) return null;
  const stay = getStay(p.stayId);
  if (!stay || stay.property_id !== propertyId) return null;
  const property = getProperty(propertyId);
  if (!property || stayStatus(stay, property) !== "active") return null;
  return stay;
}

export function adminPasswordOk(given: string): boolean {
  const expected = process.env.ADMIN_PASSWORD || "";
  if (!expected) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// Very small in-memory rate limiter to cap API spend per visitor.
const hits = new Map<string, number[]>();
export function rateLimited(key: string, maxPerHour: number): boolean {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < 3600_000);
  if (recent.length >= maxPerHour) {
    hits.set(key, recent);
    return true;
  }
  recent.push(now);
  hits.set(key, recent);
  return false;
}

// --- host passwords (scrypt) ---
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}
export function checkPassword(password: string, stored: string): boolean {
  const [kind, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const actual = crypto.scryptSync(password, Buffer.from(salt, "base64"), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}
