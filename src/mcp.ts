// Remote MCP endpoint so guests can use the concierge inside Claude or ChatGPT.
// The stay code is part of the URL (/mcp/<CODE>), so it works in clients that only accept a server URL.
// The endpoint stops working when the stay ends.
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getProperty, getStayByCode, listManuals, getManualData, type Property, type Stay } from "./db.ts";
import { rateLimited, stayStatus } from "./auth.ts";
import { notifyHost } from "./notify.ts";

export const mcp = express.Router();

function buildServer(property: Property, stay: Stay): McpServer {
  const server = new McpServer(
    { name: `${property.name} concierge`, version: "1.0.0" },
    {
      instructions:
        `Concierge for the guest staying at ${property.name} (${stay.check_in} to ${stay.check_out}). ` +
        `Call get_house_guide first for house info, the host's local picks, and the list of manuals. ` +
        `Use your own web search for current hours, events and transit. Use report_issue when something is broken or unsafe.`,
    },
  );

  server.registerTool(
    "get_house_guide",
    {
      title: "House guide",
      description: "House info for this stay: Wi-Fi, access, how things work, house rules, the host's local recommendations, check-in/out times, and the list of appliance manuals.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const manuals = listManuals(property.id);
      const text = [
        `# ${property.name}`,
        `Address: ${property.address}`,
        `Stay: ${stay.check_in} to ${stay.check_out}. Check-in ${property.checkin_time}, checkout ${property.checkout_time} (${property.timezone}).`,
        `Host: ${property.host_name}`,
        ``,
        `## House info`,
        property.private_info || "(none)",
        ``,
        `## Host's local guide`,
        property.public_info || "(none)",
        ``,
        `## Manuals`,
        manuals.length ? manuals.map((m) => `- #${m.id} ${m.title}`).join("\n") : "(none)",
      ].join("\n");
      return { content: [{ type: "text", text }] };
    },
  );

  server.registerTool(
    "read_manual",
    {
      title: "Read appliance manual",
      description: "Open one of the appliance manuals listed in get_house_guide.",
      inputSchema: { manual_id: z.number().int().describe("Manual number, e.g. 3 for #3") },
      annotations: { readOnlyHint: true },
    },
    async ({ manual_id }) => {
      const m = getManualData(property.id, manual_id);
      if (!m) return { isError: true, content: [{ type: "text", text: `No manual #${manual_id}` }] };
      const data = Buffer.from(m.data);
      if (m.media_type.startsWith("image/")) {
        return { content: [{ type: "text", text: m.title }, { type: "image", data: data.toString("base64"), mimeType: m.media_type }] };
      }
      if (m.media_type.startsWith("text/")) {
        return { content: [{ type: "text", text: `${m.title}\n\n${data.toString("utf8")}` }] };
      }
      return {
        content: [
          { type: "text", text: `Manual: ${m.title} (PDF attached)` },
          { type: "resource", resource: { uri: `manual://${property.slug}/${manual_id}`, mimeType: m.media_type, blob: data.toString("base64") } },
        ],
      };
    },
  );

  server.registerTool(
    "report_issue",
    {
      title: "Alert the host",
      description: "Send an alert to the host about something broken, missing or unsafe, or when the guest needs a person.",
      inputSchema: {
        urgency: z.enum(["low", "normal", "urgent"]),
        summary: z.string().min(1).max(1000).describe("What happened and what was already tried"),
      },
    },
    async ({ urgency, summary }) => {
      const r = await notifyHost(property, stay.id, urgency, summary, "mcp");
      return { content: [{ type: "text", text: r.texted ? "Host alerted by text message." : "Host alert saved for the host." }] };
    },
  );

  return server;
}

mcp.all("/mcp/:code", async (req, res) => {
  const stay = getStayByCode(String(req.params.code));
  const property = stay ? getProperty(stay.property_id) : undefined;
  if (!stay || !property || stayStatus(stay, property) !== "active") {
    return res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "This stay code is not active." }, id: null });
  }
  if (rateLimited(`mcp:${stay.id}`, Number(process.env.MCP_CALLS_PER_HOUR || 300))) {
    return res.status(429).json({ jsonrpc: "2.0", error: { code: -32002, message: "Too many requests" }, id: null });
  }
  if (req.method !== "POST") {
    // Stateless server: no standalone SSE stream or session to delete.
    return res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  }
  const server = buildServer(property, stay);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
