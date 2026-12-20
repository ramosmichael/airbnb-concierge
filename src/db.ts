// SQLite storage using Node's built-in node:sqlite (no native dependencies).
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const dataDir = process.env.DATA_DIR || "./data";
fs.mkdirSync(dataDir, { recursive: true });

export const db = new DatabaseSync(path.join(dataDir, "concierge.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");

db.exec(`
CREATE TABLE IF NOT EXISTS properties (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT 'US',
  timezone TEXT NOT NULL DEFAULT 'America/Los_Angeles',
  host_name TEXT NOT NULL DEFAULT '',
  host_phone TEXT NOT NULL DEFAULT '',
  checkin_time TEXT NOT NULL DEFAULT '16:00',
  checkout_time TEXT NOT NULL DEFAULT '11:00',
  public_info TEXT NOT NULL DEFAULT '',
  private_info TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS hosts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL DEFAULT '',
  is_owner INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS stays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  guest_label TEXT NOT NULL DEFAULT '',
  code TEXT NOT NULL UNIQUE,
  check_in TEXT NOT NULL,
  check_out TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS manuals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  media_type TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  stay_id INTEGER REFERENCES stays(id) ON DELETE SET NULL,
  messages TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  stay_id INTEGER REFERENCES stays(id) ON DELETE SET NULL,
  urgency TEXT NOT NULL,
  summary TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'chat',
  resolved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Add columns introduced after the first release (SQLite has no ADD COLUMN IF NOT EXISTS).
function addColumn(table: string, column: string, ddl: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
addColumn("properties", "ical_url", "TEXT NOT NULL DEFAULT ''");
addColumn("properties", "ical_synced_at", "TEXT");
addColumn("properties", "ical_status", "TEXT NOT NULL DEFAULT ''");
addColumn("stays", "external_uid", "TEXT");
addColumn("properties", "host_id", "INTEGER REFERENCES hosts(id) ON DELETE SET NULL");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS stays_external_uid ON stays (property_id, external_uid) WHERE external_uid IS NOT NULL");

export type Property = {
  id: number;
  slug: string;
  name: string;
  address: string;
  city: string;
  region: string;
  country: string;
  timezone: string;
  host_name: string;
  host_phone: string;
  checkin_time: string;
  checkout_time: string;
  public_info: string;
  private_info: string;
  ical_url: string;
  ical_synced_at: string | null;
  ical_status: string;
  host_id: number | null;
};

export type Host = { id: number; email: string; name: string; password_hash: string; is_owner: number };

export type Stay = {
  id: number;
  property_id: number;
  guest_label: string;
  code: string;
  check_in: string;
  check_out: string;
  revoked: number;
  external_uid: string | null;
};

export type Manual = { id: number; property_id: number; title: string; media_type: string };

export const PROPERTY_FIELDS = [
  "slug", "name", "address", "city", "region", "country", "timezone", "host_name", "host_phone",
  "checkin_time", "checkout_time", "public_info", "private_info", "ical_url",
] as const;

export function getProperty(id: number): Property | undefined {
  return db.prepare("SELECT * FROM properties WHERE id = ?").get(id) as Property | undefined;
}
export function getPropertyBySlug(slug: string): Property | undefined {
  return db.prepare("SELECT * FROM properties WHERE slug = ?").get(slug) as Property | undefined;
}
export function listProperties(): Property[] {
  return db.prepare("SELECT * FROM properties ORDER BY name").all() as Property[];
}
export function getHost(id: number): Host | undefined {
  return db.prepare("SELECT * FROM hosts WHERE id = ?").get(id) as Host | undefined;
}
export function getHostByEmail(email: string): Host | undefined {
  return db.prepare("SELECT * FROM hosts WHERE email = ?").get(email.trim()) as Host | undefined;
}
export function createHost(email: string, name: string, passwordHash: string, isOwner = false): number {
  const r = db.prepare("INSERT INTO hosts (email, name, password_hash, is_owner) VALUES (?, ?, ?, ?)")
    .run(email.trim(), name.trim(), passwordHash, isOwner ? 1 : 0);
  return Number(r.lastInsertRowid);
}
/** The site owner: signs in with ADMIN_PASSWORD, sees every property. Created on first use. */
export function ownerHost(): Host {
  let h = getHostByEmail("owner");
  if (!h) {
    createHost("owner", "Owner", "", true);
    h = getHostByEmail("owner")!;
  }
  return h;
}
/** Properties a host may manage. The owner sees all, including ones made before host accounts existed. */
export function listPropertiesFor(host: Host): Property[] {
  if (host.is_owner) return listProperties();
  return db.prepare("SELECT * FROM properties WHERE host_id = ? ORDER BY name").all(host.id) as Property[];
}
export function canManage(host: Host, property: Property): boolean {
  return !!host.is_owner || property.host_id === host.id;
}

export function saveProperty(fields: Record<string, string>, id?: number, hostId?: number): number {
  const values = PROPERTY_FIELDS.map((f) => (fields[f] ?? "").toString());
  if (id) {
    const sets = PROPERTY_FIELDS.map((f) => `${f} = ?`).join(", ");
    db.prepare(`UPDATE properties SET ${sets} WHERE id = ?`).run(...values, id);
    return id;
  }
  const cols = [...PROPERTY_FIELDS, "host_id"].join(", ");
  const qs = [...PROPERTY_FIELDS, "host_id"].map(() => "?").join(", ");
  const r = db.prepare(`INSERT INTO properties (${cols}) VALUES (${qs})`).run(...values, hostId ?? null);
  return Number(r.lastInsertRowid);
}

export function getStay(id: number): Stay | undefined {
  return db.prepare("SELECT * FROM stays WHERE id = ?").get(id) as Stay | undefined;
}
export function getStayByCode(code: string): Stay | undefined {
  return db.prepare("SELECT * FROM stays WHERE code = ?").get(code.trim().toUpperCase()) as Stay | undefined;
}
export function listStays(propertyId: number): Stay[] {
  return db.prepare("SELECT * FROM stays WHERE property_id = ? ORDER BY check_in DESC").all(propertyId) as Stay[];
}

export function listManuals(propertyId: number): Manual[] {
  return db
    .prepare("SELECT id, property_id, title, media_type FROM manuals WHERE property_id = ? ORDER BY title")
    .all(propertyId) as Manual[];
}
export function getManualData(propertyId: number, id: number): { title: string; media_type: string; data: Uint8Array } | undefined {
  return db
    .prepare("SELECT title, media_type, data FROM manuals WHERE property_id = ? AND id = ?")
    .get(propertyId, id) as { title: string; media_type: string; data: Uint8Array } | undefined;
}

export function addAlert(propertyId: number, stayId: number | null, urgency: string, summary: string, source: string): number {
  const r = db
    .prepare("INSERT INTO alerts (property_id, stay_id, urgency, summary, source) VALUES (?, ?, ?, ?, ?)")
    .run(propertyId, stayId, urgency, summary, source);
  return Number(r.lastInsertRowid);
}
