# QR-code guest concierge

An AI concierge for short-term rentals. A QR code in the home opens a mobile chat page. Guests ask about food nearby, getting around, events, how things in the home work, and troubleshooting (they can send a photo). House details unlock with a stay code that only works for the guest's dates.

## What's included

- **Guest chat** (`/g/<property>`): no app or account needed. Streams answers from Claude, searches the web for current places, hours, transit and events near the property, and accepts photos.
- **Two access levels.** Anyone who scans gets the host's public guide and local help. A stay code (or the magic link in the check-in message) unlocks private info: Wi-Fi, how appliances work, manuals, and alerts to the host. Codes work from the day before check-in through checkout day, in the property's time zone, and can be revoked at any time.
- **Host accounts.** Other hosts can sign up (when `ALLOW_SIGNUP=true`) and manage only their own homes. The site owner signs in with `ADMIN_PASSWORD` (leave the email blank) and sees every home.
- **Host dashboard** (`/admin`): add properties, write the public guide and private house info, upload appliance manuals (PDF, photo or text), create stay codes, copy a ready-made check-in message, print the QR card, see alerts, and read guest conversations.
- **Airbnb calendar sync.** Paste the listing's exported calendar link and a stay code is created for every booking, kept in step when dates change, and revoked when a booking is cancelled. Runs every 30 minutes and from a Sync now button.
- **Host alerts.** When something is broken or unsafe, the concierge raises an alert. Alerts show in the dashboard, and are also texted to the host if Twilio is configured.
- **MCP endpoint** (`/mcp/<stay code>`): guests who use Claude or ChatGPT can add the concierge as a custom connector. It offers `get_house_guide`, `read_manual` and `report_issue`, and stops working after checkout.

## Run it locally

Requires Node.js 22.18 or newer (TypeScript runs directly, no build step).

```bash
npm install
cp .env.example .env        # then fill in the values
node --env-file=.env scripts/seed.ts   # optional: demo property + a stay code for today
node --env-file=.env src/server.ts
```

Open http://localhost:3000/admin and sign in with `ADMIN_PASSWORD` (leave the email blank).

Claude API credentials: create an API key at platform.claude.com and set `ANTHROPIC_API_KEY`.

## Deploy

Any host that runs a Node 22 container works. The included `Dockerfile` runs on Railway, Fly.io, Render and similar.

1. Create a service from this repository.
2. Attach a persistent volume mounted at `/data` (the SQLite database lives there).
3. Set `ANTHROPIC_API_KEY`, `ADMIN_PASSWORD`, `SESSION_SECRET` and `PUBLIC_URL` (the service's https address).
4. Open `<PUBLIC_URL>/admin`, add your property, print the QR card, and create a stay code for each booking.

## Day-to-day use

1. For each booking, open the property in `/admin`. With the calendar link set, the stay is already there; otherwise create it with the guest's dates.
2. Paste the generated message into the Airbnb check-in message. It holds the magic link and the code.
3. Check **Guest conversations** now and then; repeated questions tell you what to add to your house info.

## Settings

See `.env.example`. Notable ones:

| Variable | Default | Purpose |
| --- | --- | --- |
| `CLAUDE_MODEL` | `claude-opus-5-5` | Model used for answers |
| `CLAUDE_EFFORT` | `low` | Thinking effort; `low` keeps chat fast and cheap |
| `ACCESS_DAYS_BEFORE` | `1` | Days before check-in that a code works |
| `PUBLIC_MESSAGES_PER_HOUR` / `GUEST_MESSAGES_PER_HOUR` | `10` / `60` | Spend caps per visitor and per stay |
| `ALLOW_SIGNUP` | unset | `true` lets new hosts create accounts at `/admin/signup` |
| `ICAL_SYNC_MINUTES` | `30` | How often calendar links are synced; `0` turns it off |
| `TWILIO_*` | unset | Text alerts to the host's phone |

Requests use server-side refusal fallback (`fallbacks: "default"`), so a request the main model declines is retried on Anthropic's recommended fallback model.

## Tests

```bash
npm test
```

The end-to-end test runs the real server against a fake Claude API (no key or network needed). A second test file covers calendar parsing and sync. The end-to-end test covers admin sign-in, manuals, public vs. unlocked access, magic links, the tool loop (manuals and host alerts), photos, ended and revoked stays, and the MCP endpoint.

## Notes and limits

- The MCP URL contains the stay code, so treat it like the code itself. It works in Claude ("Add custom connector", no sign-in) and in ChatGPT developer mode. OAuth sign-in for the ChatGPT app directory is a later step.
- Conversations are kept in the database for the host to review. Add a retention job before offering this to other hosts.
- Parqay integration (parking passes, maintenance requests) is the next planned step.
