// Guest chat page. Talks to /g/<slug>/... on the same server.
const base = location.pathname.replace(/\/$/, "");
const $ = (id) => document.getElementById(id);
const log = $("log"), input = $("input"), form = $("composer"), sendBtn = $("send");
const convKey = `conv:${base}`;
let photo = null; // { media_type, data, url }
let busy = false;

// ---------- tiny, safe markdown ----------
function esc(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function inline(s) {
  return esc(s)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|\s)\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}
function md(text) {
  const out = [];
  let list = null;
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    const bullet = line.match(/^\s*[-*•]\s+(.*)/);
    const num = line.match(/^\s*\d+[.)]\s+(.*)/);
    if (bullet || num) {
      const tag = bullet ? "ul" : "ol";
      if (!list || list.tag !== tag) { if (list) out.push(`</${list.tag}>`); list = { tag }; out.push(`<${tag}>`); }
      out.push(`<li>${inline((bullet || num)[1])}</li>`);
      continue;
    }
    if (list) { out.push(`</${list.tag}>`); list = null; }
    const h = line.match(/^#{1,4}\s+(.*)/);
    if (h) out.push(`<p><strong>${inline(h[1])}</strong></p>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push(`</${list.tag}>`);
  return out.join("");
}

// ---------- UI helpers ----------
function bubble(role, html) {
  const div = document.createElement("div");
  div.className = `bubble ${role}`;
  div.innerHTML = html;
  log.appendChild(div);
  scroll();
  return div;
}
function scroll() { window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" }); }
function setBusy(b) { busy = b; sendBtn.disabled = b; }

async function refreshInfo() {
  const info = await fetch(`${base}/info`).then((r) => r.json()).catch(() => null);
  if (!info) return;
  $("unlock").hidden = info.unlocked;
  $("stayBar").hidden = !info.unlocked;
  if (info.unlocked) {
    $("stayBar").innerHTML = `Unlocked for your stay · ${esc(info.stay.checkIn)} to ${esc(info.stay.checkOut)} · checkout ${esc(info.checkout)}`;
  }
}

// ---------- unlock ----------
const params = new URLSearchParams(location.search);
if (params.get("msg")) { $("unlockMsg").textContent = params.get("msg"); history.replaceState(null, "", base); }

$("unlockForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = $("code").value.trim();
  const r = await fetch(`${base}/unlock`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { $("unlockMsg").textContent = j.error || "That didn't work."; return; }
  $("unlockMsg").textContent = "";
  localStorage.removeItem(convKey); // new access level, new conversation
  await refreshInfo();
  bubble("assistant", "<p>You're all set. I can now help with Wi-Fi, the house, and contacting your host.</p>");
});

$("newChat").addEventListener("click", () => {
  localStorage.removeItem(convKey);
  log.querySelectorAll(".bubble:not(.intro)").forEach((n) => n.remove());
  $("chips").hidden = false;
});

// ---------- photos (resized on the phone before upload) ----------
$("photo").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const img = await createImageBitmap(file).catch(() => null);
  if (!img) { alert("Couldn't read that photo."); return; }
  const scale = Math.min(1, 1568 / Math.max(img.width, img.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  const url = canvas.toDataURL("image/jpeg", 0.85);
  photo = { media_type: "image/jpeg", data: url.split(",")[1], url };
  $("preview").hidden = false;
  $("preview").querySelector("img").src = url;
  input.focus();
});
$("clearPhoto").addEventListener("click", () => { photo = null; $("preview").hidden = true; });

// ---------- chat ----------
input.addEventListener("input", () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 140) + "px"; });
input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !matchMedia("(pointer: coarse)").matches) { e.preventDefault(); form.requestSubmit(); } });
$("chips").addEventListener("click", (e) => { if (e.target.tagName === "BUTTON") { input.value = e.target.textContent; form.requestSubmit(); } });

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (busy || (!text && !photo)) return;
  $("chips").hidden = true;
  const sentPhoto = photo;
  bubble("user", (sentPhoto ? `<img src="${sentPhoto.url}" alt="Your photo">` : "") + (text ? `<p>${esc(text)}</p>` : ""));
  input.value = ""; input.style.height = "auto";
  photo = null; $("preview").hidden = true;
  setBusy(true);

  const reply = bubble("assistant", `<p class="status">Thinking…</p>`);
  let acc = "";
  try {
    const res = await fetch(`${base}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: localStorage.getItem(convKey) || undefined,
        text,
        image: sentPhoto ? { media_type: sentPhoto.media_type, data: sentPhoto.data } : undefined,
      }),
    });
    if (!res.ok || !res.body) {
      const j = await res.json().catch(() => ({}));
      reply.innerHTML = `<p class="error">${esc(j.error || "Something went wrong. Please try again.")}</p>`;
      return;
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = chunk.match(/^event: (.*)$/m)?.[1];
        const dataLine = chunk.match(/^data: (.*)$/m)?.[1];
        if (!ev || dataLine === undefined) continue;
        const data = JSON.parse(dataLine);
        if (ev === "conversation") localStorage.setItem(convKey, data.id);
        else if (ev === "status") { if (!acc) reply.innerHTML = `<p class="status">${esc(data)}</p>`; else reply.innerHTML = md(acc) + `<p class="status">${esc(data)}</p>`; }
        else if (ev === "text") { acc += data; reply.innerHTML = md(acc); }
        else if (ev === "error") reply.innerHTML = (acc ? md(acc) : "") + `<p class="error">${esc(data)}</p>`;
        else if (ev === "done" && !acc) reply.innerHTML = "<p>(No answer.)</p>";
      }
      scroll();
    }
  } catch {
    reply.innerHTML = (acc ? md(acc) : "") + `<p class="error">Connection lost. Please try again.</p>`;
  } finally {
    setBusy(false);
  }
});

refreshInfo();
