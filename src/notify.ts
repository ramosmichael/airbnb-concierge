// Host notifications. Every alert is stored (and shown in the admin page);
// if Twilio credentials are set, the host also gets a text message.
import { addAlert, type Property } from "./db.ts";

export async function notifyHost(
  property: Property,
  stayId: number | null,
  urgency: string,
  summary: string,
  source: string,
): Promise<{ stored: boolean; texted: boolean }> {
  addAlert(property.id, stayId, urgency, summary, source);

  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  if (!sid || !token || !from || !property.host_phone) return { stored: true, texted: false };

  const body = `[${property.name}] ${urgency.toUpperCase()}: ${summary}`.slice(0, 1500);
  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(`${sid}:${token}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ To: property.host_phone, From: from, Body: body }),
    });
    if (!res.ok) console.error("Twilio SMS failed", res.status, await res.text());
    return { stored: true, texted: res.ok };
  } catch (err) {
    console.error("Twilio SMS error", err);
    return { stored: true, texted: false };
  }
}
