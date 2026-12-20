// Creates and updates stays from a property's calendar feed (Airbnb, Vrbo, or any iCal export).
// Airbnb exports each booking as an event titled "Reserved" with check-in as DTSTART and
// checkout as DTEND. Blocked dates ("Not available") are skipped. A booking that disappears
// from the feed (a cancellation) has its stay code revoked if the stay hasn't ended yet.
import { db, listProperties, type Property } from "./db.ts";
import { newStayCode, todayIn } from "./auth.ts";

export type CalendarEvent = { uid: string; summary: string; description: string; start: string; end: string };

function toDate(value: string): string | null {
  const m = value.match(/(\d{4})(\d{2})(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function unescapeText(s: string): string {
  return s.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
}

/** Minimal RFC 5545 parser: VEVENT blocks with UID, SUMMARY, DESCRIPTION, DTSTART, DTEND. */
export function parseCalendar(ics: string): CalendarEvent[] {
  const lines = ics.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n"); // unfold continuation lines
  const events: CalendarEvent[] = [];
  let cur: Partial<CalendarEvent> | null = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") cur = {};
    else if (line === "END:VEVENT") {
      if (cur?.uid && cur.start && cur.end) {
        events.push({ uid: cur.uid, summary: cur.summary || "", description: cur.description || "", start: cur.start, end: cur.end });
      }
      cur = null;
    } else if (cur) {
      const i = line.indexOf(":");
      if (i < 0) continue;
      const name = line.slice(0, i).split(";")[0].toUpperCase();
      const value = line.slice(i + 1);
      if (name === "UID") cur.uid = value.trim();
      else if (name === "SUMMARY") cur.summary = unescapeText(value);
      else if (name === "DESCRIPTION") cur.description = unescapeText(value);
      else if (name === "DTSTART") cur.start = toDate(value) ?? undefined;
      else if (name === "DTEND") cur.end = toDate(value) ?? undefined;
    }
  }
  return events;
}

/** True for guest bookings, false for blocked or unavailable dates. */
export function isBooking(e: CalendarEvent): boolean {
  if (/not available|blocked|unavailable/i.test(e.summary)) return false;
  return /reserved|booked|reservation|guest/i.test(e.summary) || /reservation/i.test(e.description);
}

/** A short label for the host, e.g. "Airbnb HMABC123 · phone …1234". */
export function bookingLabel(e: CalendarEvent): string {
  const ref = e.description.match(/reservations\/details\/([A-Z0-9]+)/i)?.[1];
  const phone = e.description.match(/Last 4 Digits\)?:\s*(\d{4})/i)?.[1];
  return [ref ? `Airbnb ${ref}` : e.summary.trim() || "Booking", phone ? `phone …${phone}` : ""].filter(Boolean).join(" · ").slice(0, 100);
}

export type SyncResult = { created: number; updated: number; revoked: number; error?: string };

export function applyCalendar(property: Property, events: CalendarEvent[]): SyncResult {
  const result: SyncResult = { created: 0, updated: 0, revoked: 0 };
  const today = todayIn(property.timezone);
  const bookings = events.filter((e) => isBooking(e) && e.end >= today);
  const seen = new Set<string>();

  for (const e of bookings) {
    seen.add(e.uid);
    const existing = db
      .prepare("SELECT id, check_in, check_out, revoked FROM stays WHERE property_id = ? AND external_uid = ?")
      .get(property.id, e.uid) as { id: number; check_in: string; check_out: string; revoked: number } | undefined;
    if (!existing) {
      db.prepare("INSERT INTO stays (property_id, guest_label, code, check_in, check_out, external_uid) VALUES (?, ?, ?, ?, ?, ?)")
        .run(property.id, bookingLabel(e), newStayCode(), e.start, e.end, e.uid);
      result.created++;
    } else if (existing.check_in !== e.start || existing.check_out !== e.end) {
      // Dates changed (the guest altered the booking): keep the same code, move the dates.
      db.prepare("UPDATE stays SET check_in = ?, check_out = ? WHERE id = ?").run(e.start, e.end, existing.id);
      result.updated++;
    }
  }

  // Bookings that vanished from the feed were cancelled: revoke them unless already over.
  const synced = db
    .prepare("SELECT id, external_uid FROM stays WHERE property_id = ? AND external_uid IS NOT NULL AND revoked = 0 AND check_out >= ?")
    .all(property.id, today) as Array<{ id: number; external_uid: string }>;
  for (const s of synced) {
    if (!seen.has(s.external_uid)) {
      db.prepare("UPDATE stays SET revoked = 1 WHERE id = ?").run(s.id);
      result.revoked++;
    }
  }
  return result;
}

export async function syncProperty(property: Property): Promise<SyncResult> {
  const url = property.ical_url?.trim();
  if (!url) return { created: 0, updated: 0, revoked: 0, error: "No calendar link set." };
  let res: Response;
  try {
    res = await fetch(url, { headers: { "User-Agent": "guest-concierge/1.0" }, signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    return record(property, { created: 0, updated: 0, revoked: 0, error: `Could not reach the calendar: ${(err as Error).message}` });
  }
  if (!res.ok) return record(property, { created: 0, updated: 0, revoked: 0, error: `Calendar returned HTTP ${res.status}.` });
  const text = await res.text();
  if (!text.includes("BEGIN:VCALENDAR")) {
    return record(property, { created: 0, updated: 0, revoked: 0, error: "That link didn't return a calendar (.ics) file." });
  }
  return record(property, applyCalendar(property, parseCalendar(text)));
}

function record(property: Property, r: SyncResult): SyncResult {
  const summary = r.error ? `Error: ${r.error}` : `${r.created} new, ${r.updated} changed, ${r.revoked} cancelled`;
  db.prepare("UPDATE properties SET ical_synced_at = datetime('now'), ical_status = ? WHERE id = ?").run(summary, property.id);
  return r;
}

export async function syncAll(): Promise<void> {
  for (const p of listProperties()) {
    if (!p.ical_url) continue;
    const r = await syncProperty(p);
    if (r.error) console.error(`Calendar sync failed for ${p.slug}: ${r.error}`);
    else if (r.created || r.updated || r.revoked) console.log(`Calendar sync ${p.slug}: ${JSON.stringify(r)}`);
  }
}

/** Sync on start and then every ICAL_SYNC_MINUTES (default 30). Set to 0 to turn off. */
export function startCalendarSync(): void {
  const minutes = Number(process.env.ICAL_SYNC_MINUTES ?? 30);
  if (!minutes) return;
  const run = () => syncAll().catch((e) => console.error("Calendar sync error", e));
  setTimeout(run, 5_000);
  setInterval(run, minutes * 60_000).unref();
}
