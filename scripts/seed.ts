// Creates a demo property and a stay that is active today: node scripts/seed.ts
import { db, getPropertyBySlug, saveProperty } from "../src/db.ts";
import { newStayCode, todayIn } from "../src/auth.ts";

const slug = "demo-home";
let p = getPropertyBySlug(slug);
if (!p) {
  saveProperty({
    slug, name: "Demo Beach Bungalow", address: "123 Example St, Long Beach, CA", city: "Long Beach", region: "California",
    country: "US", timezone: "America/Los_Angeles", host_name: "Michael", host_phone: "", checkin_time: "16:00", checkout_time: "11:00",
    public_info: [
      "Host favorites:",
      "- Coffee: the corner cafe two blocks north opens at 7am.",
      "- Tacos: our go-to taqueria is a 5-minute walk east on 4th St.",
      "Getting around: the Metro A Line station is a 10-minute walk; street parking is free after 6pm.",
    ].join("\n"),
    private_info: [
      "Wi-Fi: network BungalowGuest, password example-password",
      "Front door: keypad, code is in your Airbnb message.",
      "Stove (gas): push the knob in, turn to HI, hold 3 seconds until it clicks and lights, then adjust. If it does not light after 5 seconds, turn it off, wait a minute, try again.",
      "Thermostat: Nest on the hallway wall; please keep between 66 and 76.",
      "Trash: bins are on the side of the house; pickup is Tuesday morning.",
      "Checkout: start the dishwasher, put towels in the tub, lock the door.",
    ].join("\n"),
  });
  p = getPropertyBySlug(slug)!;
}
const today = todayIn(p.timezone);
const out = new Date(Date.parse(today) + 4 * 86400_000).toISOString().slice(0, 10);
const code = newStayCode();
db.prepare("INSERT INTO stays (property_id, guest_label, code, check_in, check_out) VALUES (?, ?, ?, ?, ?)").run(p.id, "Demo guest", code, today, out);
console.log(`Demo property: /g/${slug}\nStay code: ${code} (${today} to ${out})\nMagic link: /g/${slug}?code=${code}\nMCP URL: /mcp/${code}`);
