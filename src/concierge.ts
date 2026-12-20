// The AI concierge: builds the prompt for a property and runs the Claude tool loop.
import Anthropic from "@anthropic-ai/sdk";
import { listManuals, getManualData, type Property, type Stay } from "./db.ts";
import { notifyHost } from "./notify.ts";

const client = new Anthropic();
const MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
const EFFORT = (process.env.CLAUDE_EFFORT || "low") as "low" | "medium" | "high";
const MAX_TURNS = 8;

type Msg = Anthropic.Beta.Messages.BetaMessageParam;

export function systemPrompt(property: Property, stay: Stay | null): string {
  const manuals = stay ? listManuals(property.id) : [];
  const lines = [
    `You are the digital concierge for "${property.name}", a short-term rental at ${property.address || property.city}.`,
    `You help the guests staying there: local food and coffee, getting around, things to do and events, how to use things in the home, and troubleshooting.`,
    ``,
    `How to answer:`,
    `- Guests read you on a phone. Keep answers short and practical: a few sentences or a short list. Give the most useful option first.`,
    `- Use the host's own information below before anything else. When the host recommends a place, say so.`,
    `- For places, hours, transit, weather and events, use web search and prefer sources from the last few weeks. Include the neighborhood or distance when you know it.`,
    `- For appliances, use the house info and the manuals. If a guest sends a photo, describe what you see and give step-by-step help.`,
    `- Never guess at safety issues. For gas smells, fire, flooding, break-ins or medical emergencies, tell the guest to call 911 (or leave the home for gas) first, then alert the host.`,
    `- Do not make up house details such as codes, passwords or rules. If the information is not below, say you don't have it and offer to alert the host.`,
    `- Write in the guest's language.`,
    ``,
    `Property details:`,
    `- Check-in ${property.checkin_time}, checkout ${property.checkout_time}. Time zone: ${property.timezone}.`,
    `- Host: ${property.host_name || "the host"}.`,
    ``,
    `Host's public guide (local picks, getting around, area info):`,
    property.public_info || "(none provided)",
  ];
  if (stay) {
    lines.push(
      ``,
      `This guest has a verified stay from ${stay.check_in} to ${stay.check_out}${stay.guest_label ? ` (${stay.guest_label})` : ""}.`,
      `Private house info (only for verified guests; share it freely with them):`,
      property.private_info || "(none provided)",
      ``,
      manuals.length
        ? `Appliance manuals you can open with read_manual: ${manuals.map((m) => `#${m.id} ${m.title}`).join("; ")}.`
        : `No appliance manuals are uploaded.`,
      `If something is broken, unsafe, or you cannot solve it, use notify_host. Tell the guest you have alerted the host.`,
    );
  } else {
    lines.push(
      ``,
      `This visitor has NOT entered a stay code. Only share the public guide and general local help.`,
      `If they ask about Wi-Fi, door or lock codes, appliances in the home, or need the host, tell them to enter the stay code from their check-in message at the top of the page.`,
    );
  }
  return lines.join("\n");
}

function tools(property: Property, stay: Stay | null): Anthropic.Beta.Messages.BetaToolUnion[] {
  const list: Anthropic.Beta.Messages.BetaToolUnion[] = [
    {
      type: "web_search_20260318",
      name: "web_search",
      max_uses: 4,
      ...(property.city
        ? {
            user_location: {
              type: "approximate",
              city: property.city,
              region: property.region || undefined,
              country: property.country || undefined,
              timezone: property.timezone,
            },
          }
        : {}),
    },
  ];
  if (stay) {
    list.push(
      {
        name: "read_manual",
        description: "Open one of the appliance manuals the host uploaded for this home. Use it for how-to and troubleshooting questions about that appliance.",
        input_schema: {
          type: "object",
          properties: { manual_id: { type: "integer", description: "The manual number, e.g. 3 for #3." } },
          required: ["manual_id"],
          additionalProperties: false,
        },
        strict: true,
      },
      {
        name: "notify_host",
        description: "Send an alert to the host. Use when something is broken, missing, unsafe, or the guest needs a person. Include what happened and what was already tried.",
        input_schema: {
          type: "object",
          properties: {
            urgency: { type: "string", enum: ["low", "normal", "urgent"] },
            summary: { type: "string", description: "One or two sentences for the host." },
          },
          required: ["urgency", "summary"],
          additionalProperties: false,
        },
        strict: true,
      },
    );
  }
  return list;
}

async function runTool(
  block: Anthropic.Beta.Messages.BetaToolUseBlock,
  property: Property,
  stay: Stay | null,
): Promise<Anthropic.Beta.Messages.BetaToolResultBlockParam> {
  const input = block.input as Record<string, unknown>;
  const fail = (msg: string): Anthropic.Beta.Messages.BetaToolResultBlockParam => ({
    type: "tool_result", tool_use_id: block.id, content: msg, is_error: true,
  });
  if (!stay) return fail("Not available without a stay code.");

  if (block.name === "read_manual") {
    const id = Number(input.manual_id);
    const m = Number.isInteger(id) ? getManualData(property.id, id) : undefined;
    if (!m) return fail(`No manual #${input.manual_id}.`);
    const data = Buffer.from(m.data).toString("base64");
    if (m.media_type === "application/pdf") {
      return {
        type: "tool_result", tool_use_id: block.id,
        content: [{ type: "document", title: m.title, source: { type: "base64", media_type: "application/pdf", data } }],
      };
    }
    if (m.media_type.startsWith("image/")) {
      return {
        type: "tool_result", tool_use_id: block.id,
        content: [
          { type: "text", text: `Manual: ${m.title}` },
          { type: "image", source: { type: "base64", media_type: m.media_type as "image/jpeg", data } },
        ],
      };
    }
    return { type: "tool_result", tool_use_id: block.id, content: `Manual: ${m.title}\n\n${Buffer.from(m.data).toString("utf8")}` };
  }

  if (block.name === "notify_host") {
    const urgency = ["low", "normal", "urgent"].includes(String(input.urgency)) ? String(input.urgency) : "normal";
    const summary = String(input.summary || "").slice(0, 1000);
    if (!summary) return fail("summary is required");
    const r = await notifyHost(property, stay.id, urgency, summary, "chat");
    return { type: "tool_result", tool_use_id: block.id, content: r.texted ? "Host alerted by text message." : "Host alert saved; the host will see it in their dashboard." };
  }
  return fail(`Unknown tool ${block.name}`);
}

export type StreamEvents = {
  text: (delta: string) => void;
  status: (label: string) => void;
};

/**
 * Runs one guest turn. `history` already ends with the guest's new user message;
 * assistant turns and tool results are appended to it in place, so the caller can persist it.
 */
export async function runTurn(history: Msg[], property: Property, stay: Stay | null, on: StreamEvents): Promise<void> {
  const system = systemPrompt(property, stay);
  const toolList = tools(property, stay);

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const stream = client.beta.messages.stream({
      model: MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      thinking: { type: "adaptive" },
      output_config: { effort: EFFORT },
      cache_control: { type: "ephemeral" },
      system,
      tools: toolList,
      messages: history,
    } as Anthropic.Beta.Messages.MessageCreateParamsStreaming);

    for await (const event of stream) {
      if (event.type === "content_block_start") {
        const b = event.content_block;
        if (b.type === "server_tool_use" && b.name === "web_search") on.status("Searching nearby…");
        else if (b.type === "tool_use" && b.name === "read_manual") on.status("Checking the manual…");
        else if (b.type === "tool_use" && b.name === "notify_host") on.status("Alerting your host…");
      } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        on.text(event.delta.text);
      }
    }
    const message = await stream.finalMessage();
    history.push({ role: "assistant", content: message.content as Msg["content"] });

    if (message.stop_reason === "refusal") {
      on.text("\n\nSorry, I can't help with that one. You can message your host directly.");
      return;
    }
    if (message.stop_reason === "pause_turn") continue;

    const calls = message.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use");
    if (calls.length === 0) return;
    if (message.stop_reason === "max_tokens") {
      // Never run a tool on a truncated input; close the tool calls cleanly instead.
      history.push({
        role: "user",
        content: calls.map((c) => ({ type: "tool_result", tool_use_id: c.id, content: "Input was cut off.", is_error: true })),
      });
      on.text("\n\n(Sorry, that answer got cut off. Please ask again.)");
      return;
    }
    const results = await Promise.all(calls.map((c) => runTool(c, property, stay)));
    history.push({ role: "user", content: results });
  }
  on.text("\n\n(Sorry, that took too many steps. Please try asking in a simpler way.)");
}
