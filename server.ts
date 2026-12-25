import "dotenv/config";
import express from "express";
import { createClient } from "@supabase/supabase-js";
import { GoogleGenAI } from "@google/genai";

const env = process.env;
const db = createClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_KEY!);
const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY! });
const GRAPH = "https://graph.facebook.com/v25.0";

// ---- WhatsApp (Meta Cloud API) helpers ----
async function sendText(to: string, body: string) {
  const r = await fetch(`${GRAPH}/${env.WHATSAPP_PHONE_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: to.replace(/\D/g, ""),
      type: "text",
      text: { body },
    }),
  });
  if (!r.ok) {
    const e = ((await r.json().catch(() => ({}))) as any)?.error ?? {};
    throw Object.assign(new Error(e.message ?? `WhatsApp send failed (${r.status})`), { code: e.code });
  }
}

async function sendButtons(to: string, bodyText: string, buttons: { id: string; title: string }[]) {
  const r = await fetch(`${GRAPH}/${env.WHATSAPP_PHONE_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: to.replace(/\D/g, ""),
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: bodyText },
        action: {
          buttons: buttons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title } })),
        },
      },
    }),
  });
  if (!r.ok) {
    const e = ((await r.json().catch(() => ({}))) as any)?.error ?? {};
    throw Object.assign(new Error(e.message ?? `WhatsApp send failed (${r.status})`), { code: e.code });
  }
}

async function downloadMedia(id: string) {
  const auth = { Authorization: `Bearer ${env.WHATSAPP_TOKEN}` };
  const meta = (await (await fetch(`${GRAPH}/${id}`, { headers: auth })).json()) as any;
  if (!meta.url) throw new Error("Could not get media URL from WhatsApp");
  const file = await fetch(meta.url, { headers: auth });
  if (!file.ok) throw new Error(`Media download failed: ${file.status}`);
  return { bytes: Buffer.from(await file.arrayBuffer()), mimeType: String(meta.mime_type ?? "image/jpeg") };
}

// ---- What the bot does with one incoming message ----
async function handleMessage(msg: any) {
  const phone = "+" + msg.from;
  const reply = (text: string) => sendText(phone, text);
  const text = String(msg.text?.body ?? "").trim();
  const media = msg.image ?? msg.document;

  // 1) Link this WhatsApp number to a policy: "link HP-2291"
  const link = text.match(/^link\s+(\S+)/i);
  if (link) {
    const { data: policy } = await db
      .from("policies")
      .update({ phone })
      .eq("policy_number", link[1].toUpperCase())
      .select()
      .maybeSingle();
    if (!policy) return reply(`I couldn't find policy ${link[1]}. Please check the number.`);
    return reply(
      `Hi ${policy.customer_name}, your policy ${policy.policy_number} (${policy.plan_name ?? "plan"}) is linked.\n` +
        `Next premium of ${policy.premium_amount} is due on ${policy.next_due_date}.\n\n` +
        `Send me a photo or PDF of a hospital invoice to start a claim.`
    );
  }

  const { data: policy } = await db.from("policies").select("*").eq("phone", phone).limit(1).maybeSingle();
  if (!policy) {
    return reply("Welcome! Link your policy first by sending:\nlink <policy number>\nExample: link HP-2291");
  }

  if (msg.type === "interactive") {
    const buttonId = msg.interactive?.button_reply?.id;
    if (buttonId === "show_premium") {
      return reply(
        `${policy.customer_name}\n` +
          `Policy number: ${policy.policy_number}\n` +
          `Plan: ${policy.plan_name ?? "plan"}\n` +
          `Sum insured: ${policy.sum_insured}\n` +
          `Premium: ${policy.premium_amount}\n` +
          `Next due date: ${policy.next_due_date}`
      );
    }
    if (buttonId === "pay_premium") {
      return reply(
        `To pay your premium of ${policy.premium_amount} for policy ${policy.policy_number}, use this link: https://example.com/pay/${policy.policy_number}\n` +
          `(Demo link - no real payment is taken.)`
      );
    }
  }

  if (!media) {
    return reply(
      `Hi ${policy.customer_name}. Your next premium of ${policy.premium_amount} is due on ${policy.next_due_date}.\n` +
        `Send a photo or PDF of a hospital invoice to start a claim.`
    );
  }

  // 2) Invoice upload -> Gemini extraction -> claims row -> confirmation
  const { bytes, mimeType } = await downloadMedia(media.id);

  const result = await ai.models.generateContent({
    model: env.GEMINI_MODEL!,
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType, data: bytes.toString("base64") } },
          {
            text:
              "This is a hospital invoice. Return JSON with exactly these keys: " +
              '"hospital" (string), "invoice_date" (YYYY-MM-DD), "amount" (number, total payable). ' +
              "Use null for anything you cannot read.",
          },
        ],
      },
    ],
    config: { responseMimeType: "application/json" },
  });

  const inv = JSON.parse(result.text ?? "{}");
  const claimRef = `C-${Date.now().toString(36).toUpperCase()}`;

  const { error } = await db.from("claims").insert({
    claim_ref: claimRef,
    policy_id: policy.id,
    hospital: inv.hospital ?? null,
    invoice_date: inv.invoice_date ?? null,
    amount: inv.amount ?? null,
    status: "in review",
  });
  if (error) throw error;

  return reply(
    `You have uploaded an invoice from ${inv.hospital ?? "an unrecognised hospital"}` +
      ` dated ${inv.invoice_date ?? "unknown date"} for ${inv.amount ?? "an unknown amount"}.\n\n` +
      `Claim reference: ${claimRef}\n` +
      `We will contact the hospital and update you as soon as possible.`
  );
}

// ---- Web server ----
const app = express();
app.use(express.json());

// Meta checks this once when you register the webhook
app.get("/whatsapp", (req, res) => {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === env.WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).send(String(req.query["hub.challenge"]));
  }
  res.sendStatus(403);
});

// Meta posts every incoming WhatsApp message here
app.post("/whatsapp", async (req, res) => {
  const msg = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  if (msg) {
    try {
      await handleMessage(msg);
    } catch (err) {
      console.error(err);
      await sendText("+" + msg.from, "Sorry, I couldn't process that. Please try again.").catch(() => {});
    }
  }
  res.sendStatus(200);
});

// "Run reminders" button
app.post("/api/run-reminders", async (_req, res) => {
  const cutoff = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  const { data: due, error } = await db
    .from("policies")
    .select("*")
    .lte("next_due_date", cutoff)
    .not("phone", "is", null);
  if (error) return res.status(500).json({ error: error.message });

  const sent: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  for (const p of due ?? []) {
    const label = `${p.policy_number} - ${p.customer_name} (${p.next_due_date})`;
    const days = Math.ceil((new Date(p.next_due_date).getTime() - Date.now()) / 86_400_000);
    const when = days < 0 ? `was due ${-days} day(s) ago` : days === 0 ? "is due today" : `is due in ${days} day(s)`;
    try {
      await sendButtons(
        p.phone,
        `Payment reminder\n\nHi ${p.customer_name}, your premium of ${p.premium_amount} ` +
          `for policy ${p.policy_number} ${when} (${p.next_due_date}).`,
        [
          { id: "show_premium", title: "Show premium" },
          { id: "pay_premium", title: "Pay premium" },
        ]
      );
      sent.push(label);
    } catch (e: any) {
      console.error(e.message);
      // 131030 = number is not on the test number's allowed recipient list
      if (e.code === 131030) skipped.push(`${label}: not a test recipient`);
      else failed.push(`${label}: ${e.message}`);
    }
  }
  res.json({ sent, skipped, failed });
});

app.get("/", (_req, res) => {
  res.send(`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>sanspheres.in - Insurance Bot</title>
<style>
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #d7e4dc;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  .card {
    width: min(420px, 100%);
    height: min(740px, calc(100vh - 32px));
    height: min(740px, calc(100dvh - 32px));
    background: #efeae2;
    border-radius: 18px;
    box-shadow: 0 10px 32px rgba(7, 60, 50, 0.16);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .top {
    background: #075e54;
    color: #fff;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 14px;
    flex-shrink: 0;
  }
  .avatar {
    width: 42px;
    height: 42px;
    border-radius: 50%;
    background: #128c7e;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 18px;
    flex-shrink: 0;
  }
  .name { font-weight: 650; font-size: 16px; line-height: 1.2; }
  .sub {
    margin-top: 2px;
    font-size: 12px;
    color: #d6ece7;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #25d366;
    flex-shrink: 0;
  }
  .chat {
    flex: 1;
    overflow-y: auto;
    padding: 14px 12px 8px;
    background: #efeae2;
  }
  .bubble {
    background: #fff;
    border-radius: 8px 8px 8px 2px;
    padding: 8px 10px 4px;
    margin: 0 0 8px;
    max-width: 92%;
    box-shadow: 0 1px 0.5px rgba(11, 20, 26, 0.13);
  }
  .bubble.small { padding: 6px 8px 3px; }
  .bubble.small .msg { font-size: 13px; }
  .bubble.error { background: #fde8e6; }
  .bubble.error .msg { color: #b42318; }
  .msg {
    font-size: 14.5px;
    line-height: 1.4;
    color: #111b21;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .time {
    text-align: right;
    font-size: 11px;
    color: #8696a0;
    margin-top: 2px;
  }
  .mark { font-weight: 700; margin-right: 6px; }
  .mark.ok { color: #128c7e; }
  .mark.skip { color: #8696a0; }
  .mark.bad { color: #d92d20; }
  .pills { display: flex; gap: 8px; margin-top: 8px; }
  .pill {
    flex: 1;
    text-align: center;
    border: 1px solid #128c7e;
    color: #075e54;
    background: #fff;
    border-radius: 999px;
    padding: 6px 8px;
    font-size: 13px;
    pointer-events: none;
    user-select: none;
  }
  .bar {
    background: #f0f2f5;
    padding: 10px;
    border-top: 1px solid #e4e6e8;
    flex-shrink: 0;
  }
  #run {
    width: 100%;
    background: #128c7e;
    color: #fff;
    border: 0;
    border-radius: 24px;
    padding: 12px 16px;
    font-size: 15px;
    font-weight: 650;
    cursor: pointer;
  }
  #run:disabled { opacity: 0.6; cursor: default; }
  @media (max-width: 520px) {
    body { padding: 0; background: #efeae2; }
    .card {
      width: 100%;
      height: 100vh;
      height: 100dvh;
      border-radius: 0;
      box-shadow: none;
    }
  }
</style>
</head>
<body>
  <div class="card">
    <header class="top">
      <div class="avatar">S</div>
      <div>
        <div class="name">sanspheres.in</div>
        <div class="sub"><span class="dot"></span>Insurance assistant - online</div>
      </div>
    </header>
    <div class="chat" id="chat">
      <div class="bubble">
        <div class="msg">Hi! I send premium due reminders on WhatsApp to every policy due within 7 days. Press Run reminders to start.</div>
        <div class="time"></div>
      </div>
      <div class="bubble">
        <div class="msg">Payment reminder - Hi &lt;name&gt;, your premium for policy &lt;number&gt; is due in &lt;n&gt; day(s).</div>
        <div class="pills">
          <span class="pill">Show premium</span>
          <span class="pill">Pay premium</span>
        </div>
        <div class="time"></div>
      </div>
    </div>
    <footer class="bar">
      <button id="run" type="button">Run reminders</button>
    </footer>
  </div>
<script>
  function nowHHMM() {
    var d = new Date();
    var h = d.getHours();
    var m = d.getMinutes();
    return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m;
  }
  function scrollChat() {
    var chat = document.getElementById("chat");
    chat.scrollTop = chat.scrollHeight;
  }
  document.querySelectorAll(".time").forEach(function (el) {
    el.textContent = nowHHMM();
  });
  scrollChat();

  function addBubble(text, extraClass) {
    var chat = document.getElementById("chat");
    var bubble = document.createElement("div");
    bubble.className = "bubble" + (extraClass ? " " + extraClass : "");
    var msg = document.createElement("div");
    msg.className = "msg";
    msg.textContent = text;
    var time = document.createElement("div");
    time.className = "time";
    time.textContent = nowHHMM();
    bubble.appendChild(msg);
    bubble.appendChild(time);
    chat.appendChild(bubble);
    scrollChat();
  }

  function addItem(symbolClass, symbol, text) {
    var chat = document.getElementById("chat");
    var bubble = document.createElement("div");
    bubble.className = "bubble small";
    var msg = document.createElement("div");
    msg.className = "msg";
    var mark = document.createElement("span");
    mark.className = "mark " + symbolClass;
    mark.textContent = symbol;
    msg.appendChild(mark);
    msg.appendChild(document.createTextNode(text));
    var time = document.createElement("div");
    time.className = "time";
    time.textContent = nowHHMM();
    bubble.appendChild(msg);
    bubble.appendChild(time);
    chat.appendChild(bubble);
    scrollChat();
  }

  document.getElementById("run").onclick = async function () {
    var btn = document.getElementById("run");
    btn.disabled = true;
    addBubble("Sending reminders...");
    try {
      var r = await fetch("/api/run-reminders", { method: "POST" });
      var d = await r.json();
      if (d.error) {
        addBubble(String(d.error), "error");
        return;
      }
      var sent = d.sent || [];
      var skipped = d.skipped || [];
      var failed = d.failed || [];
      addBubble(sent.length + " sent, " + skipped.length + " skipped, " + failed.length + " failed");
      sent.forEach(function (s) { addItem("ok", "\\u2713", s); });
      skipped.forEach(function (s) { addItem("skip", "\\u2014", s); });
      failed.forEach(function (s) { addItem("bad", "\\u2715", s); });
    } catch (e) {
      addBubble("Could not reach the server.", "error");
    } finally {
      btn.disabled = false;
    }
  };
</script>
</body>
</html>`);
});

// Local: start a server. On Vercel: Vercel runs the exported app itself.
if (!process.env.VERCEL) {
  app.listen(3000, () => console.log("Dashboard: http://localhost:3000"));
}

export default app;
