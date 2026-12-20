// Entry point: node src/server.ts
import express from "express";
import cookieParser from "cookie-parser";
import { guest } from "./guest.ts";
import { admin } from "./admin.ts";
import { mcp } from "./mcp.ts";
import { startCalendarSync } from "./ical.ts";

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "8mb" }));
app.use(express.urlencoded({ extended: false, limit: "2mb" }));
app.use(cookieParser());
app.use("/static", express.static(new URL("../public", import.meta.url).pathname, { maxAge: "1h", index: false }));

app.get("/healthz", (_req, res) => res.json({ ok: true }));
app.get("/", (_req, res) => res.redirect("/admin"));

app.use(guest);
app.use(mcp);
app.use(admin);

const port = Number(process.env.PORT || 3000);
if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
  console.warn("ANTHROPIC_API_KEY is not set: the concierge cannot answer guests until it is.");
}
startCalendarSync();
app.listen(port, () => console.log(`Concierge running on http://localhost:${port} (admin at /admin)`));
