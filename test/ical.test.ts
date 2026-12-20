// Calendar sync tests: node --test test/ical.test.ts
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "concierge-ical-"));
process.env.SESSION_SECRET = "t";
const { db, saveProperty, getProperty, listStays } = await import("../src/db.ts");
const { parseCalendar, isBooking, bookingLabel, syncProperty } = await import("../src/ical.ts");
const { todayIn } = await import("../src/auth.ts");

const day = (offset: number) => {
  const d = new Date(Date.parse(todayIn("America/Los_Angeles")) + offset * 86400_000);
  return d.toISOString().slice(0, 10).replaceAll("-", "");
};
function ics(events: string[]) {
  return ["BEGIN:VCALENDAR", "PRODID:-//Airbnb Inc//Hosting Calendar 1.0//EN", "VERSION:2.0", ...events, "END:VCALENDAR"].join("\r\n");
}
function booking(uid: string, start: string, end: string, ref = "HMABC12345") {
  return [
    "BEGIN:VEVENT", `DTEND;VALUE=DATE:${end}`, `DTSTART;VALUE=DATE:${start}`, `UID:${uid}`,
    `DESCRIPTION:Reservation URL: https://www.airbnb.com/hosting/reservations/details/${ref}\\nPhone Number (Last 4 Digits): 4321`,
    "SUMMARY:Reserved", "END:VEVENT",
  ].join("\r\n");
}
const blocked = (uid: string, s: string, e: string) =>
  ["BEGIN:VEVENT", `DTEND;VALUE=DATE:${e}`, `DTSTART;VALUE=DATE:${s}`, `UID:${uid}`, "SUMMARY:Airbnb (Not available)", "END:VEVENT"].join("\r\n");

let feed = "";
let server: http.Server;
let propertyId = 0;
before(async () => {
  server = http.createServer((_q, r) => { r.writeHead(200, { "Content-Type": "text/calendar" }); r.end(feed); });
  await new Promise<void>((r) => server.listen(4997, () => r()));
  propertyId = saveProperty({ slug: "cal", name: "Cal Home", timezone: "America/Los_Angeles", ical_url: "http://localhost:4997/feed.ics" });
});
after(() => server.close());

test("parses Airbnb events, unfolding long lines", () => {
  const folded = booking("a@airbnb.com", "20270101", "20270105").replace("Phone Number", "Phone\r\n  Number");
  const events = parseCalendar(ics([folded, blocked("b@airbnb.com", "20270110", "20270112")]));
  assert.equal(events.length, 2);
  assert.deepEqual([events[0].start, events[0].end], ["2027-01-01", "2027-01-05"]);
  assert.ok(isBooking(events[0]));
  assert.ok(!isBooking(events[1]));
  assert.equal(bookingLabel(events[0]), "Airbnb HMABC12345 · phone …4321");
});

test("creates stays for bookings, skips blocks and past stays", async () => {
  feed = ics([booking("one", day(2), day(5)), booking("two", day(10), day(12), "HMXYZ"), blocked("blk", day(6), day(8)), booking("old", day(-10), day(-7))]);
  const r = await syncProperty(getProperty(propertyId)!);
  assert.deepEqual(r, { created: 2, updated: 0, revoked: 0 });
  const stays = listStays(propertyId);
  assert.equal(stays.length, 2);
  assert.ok(stays.every((s) => /^[A-Z2-9]{8}$/.test(s.code)));
  // Running again changes nothing.
  assert.deepEqual(await syncProperty(getProperty(propertyId)!), { created: 0, updated: 0, revoked: 0 });
  assert.match(getProperty(propertyId)!.ical_status, /0 new/);
});

test("moves dates on a changed booking and revokes cancelled ones", async () => {
  const before = listStays(propertyId).find((s) => s.external_uid === "one")!;
  feed = ics([booking("one", day(3), day(6))]); // "two" was cancelled
  const r = await syncProperty(getProperty(propertyId)!);
  assert.deepEqual(r, { created: 0, updated: 1, revoked: 1 });
  const after = listStays(propertyId).find((s) => s.external_uid === "one")!;
  assert.equal(after.code, before.code);
  assert.equal(after.check_in.replaceAll("-", ""), day(3));
  assert.equal(listStays(propertyId).find((s) => s.external_uid === "two")!.revoked, 1);
});

test("reports a bad link without touching stays", async () => {
  feed = "<html>not a calendar</html>";
  const r = await syncProperty(getProperty(propertyId)!);
  assert.match(r.error!, /didn't return a calendar/);
  assert.equal(listStays(propertyId).filter((s) => !s.revoked).length, 1);
  db.close();
});
