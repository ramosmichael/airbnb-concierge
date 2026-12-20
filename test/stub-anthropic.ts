// A tiny fake of the Anthropic Messages streaming API, for offline tests.
import http from "node:http";

export const requests: any[] = [];

function sse(res: http.ServerResponse, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function startStub(port: number): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body || "{}");
      requests.push({ url: req.url, headers: req.headers, body: json });
      const msgs = json.messages as any[];
      const last = msgs[msgs.length - 1];
      const lastText = JSON.stringify(last.content);
      const hasTool = (n: string) => (json.tools || []).some((t: any) => t.name === n);
      const toolResultTurn = Array.isArray(last.content) && last.content.some((b: any) => b.type === "tool_result");

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      sse(res, "message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: json.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });

      let toolCall: { name: string; input: any } | null = null;
      if (!toolResultTurn && /manual/i.test(lastText) && hasTool("read_manual")) toolCall = { name: "read_manual", input: { manual_id: 1 } };
      if (!toolResultTurn && /broken/i.test(lastText) && hasTool("notify_host")) toolCall = { name: "notify_host", input: { urgency: "urgent", summary: "Guest says the heater is broken." } };

      if (toolCall) {
        sse(res, "content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: toolCall.name, input: {} } });
        sse(res, "content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(toolCall.input) } });
        sse(res, "content_block_stop", { type: "content_block_stop", index: 0 });
        sse(res, "message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } });
      } else {
        const sys = String(json.system || "");
        const text = toolResultTurn
          ? `Done with tool: ${JSON.stringify(last.content[0].content).slice(0, 80)}`
          : `**Answer** for: ${lastText.slice(0, 40)}. private=${sys.includes("example-password")}`;
        sse(res, "content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        for (const part of [text.slice(0, 10), text.slice(10)]) {
          sse(res, "content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } });
        }
        sse(res, "content_block_stop", { type: "content_block_stop", index: 0 });
        sse(res, "message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
      }
      sse(res, "message_stop", { type: "message_stop" });
      res.end();
    });
  });
  return new Promise((r) => server.listen(port, () => r(server)));
}
