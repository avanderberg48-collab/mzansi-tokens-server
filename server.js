import http from "node:http";
import crypto from "node:crypto";

const PORT = process.env.PORT || 10000;
const GH_TOKEN = process.env.GH_LEDGER_TOKEN || "";
const GH_REPO = process.env.GH_LEDGER_REPO || "avanderberg48-collab/mzansi-tokens-ledger";
const GH_PATH = process.env.GH_LEDGER_PATH || "ledger.json";
const ADMIN_PIN = process.env.ADMIN_PIN || "";

const SHOP = [
  { id: "airtime10", name: "Airtime van R10", price: 50, note: "Ons stuur vir jou R10 lugtyd." },
  { id: "data100", name: "100 MB data", price: 80, note: "Data word by jou bundel gevoeg." },
  { id: "song", name: "Jou liedjie op die radio", price: 20, note: "Jou liedjie speel op Kaleidoscope." },
  { id: "voice", name: "Jou stem as 'n stem in 'n app", price: 120, note: "Ons maak 'n stem uit jou opname." },
  { id: "shoutout", name: "Spesiale boodskap op die radio", price: 15, note: "Ons lees jou boodskap regstreeks voor." }
];

const empty = () => ({ users: {}, txs: [], seq: 0 });

function sha(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function pinHash(phone, pin) {
  return sha("mzansi-tokens|" + phone + "|" + pin);
}

async function ghGet() {
  if (!GH_TOKEN) throw new Error("no_token");
  const res = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${GH_PATH}`, {
    headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "mzansi-tokens" }
  });
  if (res.status === 404) return { data: empty(), sha: null };
  if (!res.ok) throw new Error("gh_read_" + res.status);
  const body = await res.json();
  const raw = Buffer.from(body.content || "", "base64").toString("utf8");
  let data;
  try { data = JSON.parse(raw); } catch { data = empty(); }
  if (!data.users) data.users = {};
  if (!data.txs) data.txs = [];
  return { data, sha: body.sha };
}

async function ghPut(data, sha, message) {
  if (!GH_TOKEN) throw new Error("no_token");
  const body = {
    message,
    content: Buffer.from(JSON.stringify(data, null, 1), "utf8").toString("base64"),
    branch: "main"
  };
  if (sha) body.sha = sha;
  const res = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${GH_PATH}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "mzansi-tokens" },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const t = await res.text();
    const e = new Error("gh_write_" + res.status);
    e.detail = t.slice(0, 200);
    throw e;
  }
  return res.json();
}

/** Lees, verander en skryf met 'n paar pogings as iemand anders intussen geskryf het. */
async function withLedger(change) {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const { data, sha } = await ghGet();
    const result = change(data);
    if (result && result.error) return result;
    try {
      await ghPut(data, sha, result && result.message ? result.message : "update");
      return result || { ok: true };
    } catch (e) {
      lastErr = e;
      if (String(e.message).includes("409") || String(e.message).includes("422")) {
        await new Promise(r => setTimeout(r, 250 * (attempt + 1)));
        continue;
      }
      throw e;
    }
  }
  throw lastErr || new Error("busy");
}

function norm(phone) {
  return String(phone || "").replace(/[^0-9]/g, "").replace(/^0/, "27");
}

function clean(user) {
  return { name: user.name, phone: user.phone, balance: user.balance };
}

function pushTx(data, tx) {
  data.seq = (data.seq || 0) + 1;
  tx.id = data.seq;
  tx.at = new Date().toISOString();
  data.txs.push(tx);
  if (data.txs.length > 500) data.txs = data.txs.slice(-500);
  return tx;
}

function body(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", c => { raw += c; if (raw.length > 200000) req.destroy(); });
    req.on("end", () => {
      try { resolve(JSON.parse(raw || "{}")); } catch { resolve({}); }
    });
  });
}

function send(res, code, obj) {
  const text = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(text);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return send(res, 200, { ok: true, service: "Mzansi Tokens", shop: SHOP.length });
    }

    if (req.method === "GET" && url.pathname === "/shop") {
      return send(res, 200, { ok: true, items: SHOP });
    }

    if (req.method !== "POST") return send(res, 405, { ok: false, error: "Use POST" });

    const b = await body(req);
    const action = String(b.action || url.pathname.replace("/", ""));

    if (action === "register") {
      const phone = norm(b.phone);
      const name = String(b.name || "").trim();
      const pin = String(b.pin || "").trim();
      if (phone.length < 9) return send(res, 400, { ok: false, error: "Voer 'n geldige selfoonnommer in." });
      if (name.length < 2) return send(res, 400, { ok: false, error: "Voer jou naam in." });
      if (pin.length < 4) return send(res, 400, { ok: false, error: "Die PIN moet minstens vier syfers wees." });
      const out = await withLedger((data) => {
        if (data.users[phone]) return { error: "Hierdie nommer is al geregistreer. Meld eerder aan." };
        data.users[phone] = { name, phone, pin: pinHash(phone, pin), balance: 100, created: new Date().toISOString() };
        pushTx(data, { kind: "welcome", to: phone, amount: 100, note: "Welkom by Mzansi Tokens" });
        return { ok: true, user: clean(data.users[phone]), message: "register " + phone };
      });
      if (out.error) return send(res, 400, out);
      return send(res, 200, out);
    }

    if (action === "login") {
      const phone = norm(b.phone);
      const pin = String(b.pin || "").trim();
      const { data } = await ghGet();
      const user = data.users[phone];
      if (!user) return send(res, 404, { ok: false, error: "Daar is nie 'n rekening met hierdie nommer nie." });
      if (user.pin !== pinHash(phone, pin)) return send(res, 403, { ok: false, error: "Die PIN is verkeerd." });
      return send(res, 200, { ok: true, user: clean(user) });
    }

    if (action === "balance") {
      const phone = norm(b.phone);
      const pin = String(b.pin || "").trim();
      const { data } = await ghGet();
      const user = data.users[phone];
      if (!user || user.pin !== pinHash(phone, pin)) return send(res, 403, { ok: false, error: "Nommer of PIN is verkeerd." });
      return send(res, 200, { ok: true, user: clean(user) });
    }

    if (action === "transfer") {
      const phone = norm(b.phone);
      const pin = String(b.pin || "").trim();
      const to = norm(b.to);
      const amount = Math.floor(Number(b.amount));
      const note = String(b.note || "").slice(0, 80);
      if (!Number.isFinite(amount) || amount <= 0) return send(res, 400, { ok: false, error: "Die bedrag moet 'n positiewe getal wees." });
      if (phone === to) return send(res, 400, { ok: false, error: "Jy kan nie tokens aan jouself stuur nie." });
      const out = await withLedger((data) => {
        const from = data.users[phone];
        if (!from || from.pin !== pinHash(phone, pin)) return { error: "Nommer of PIN is verkeerd." };
        const target = data.users[to];
        if (!target) return { error: "Daar is nie 'n rekening met daardie nommer nie." };
        if (from.balance < amount) return { error: "Jy het nie genoeg tokens nie. Jy het " + from.balance + "." };
        from.balance -= amount;
        target.balance += amount;
        pushTx(data, { kind: "transfer", from: phone, to, amount, note });
        return { ok: true, user: clean(from), to: clean(target), message: "transfer " + phone + " " + amount };
      });
      if (out.error) return send(res, 400, out);
      return send(res, 200, out);
    }

    if (action === "buy") {
      const phone = norm(b.phone);
      const pin = String(b.pin || "").trim();
      const item = SHOP.find(s => s.id === String(b.item || ""));
      if (!item) return send(res, 404, { ok: false, error: "Daardie ding is nie in die winkel nie." });
      const out = await withLedger((data) => {
        const user = data.users[phone];
        if (!user || user.pin !== pinHash(phone, pin)) return { error: "Nommer of PIN is verkeerd." };
        if (user.balance < item.price) return { error: "Jy het nie genoeg tokens nie. " + item.name + " kos " + item.price + " en jy het " + user.balance + "." };
        user.balance -= item.price;
        pushTx(data, { kind: "buy", from: phone, amount: item.price, note: item.name });
        return { ok: true, user: clean(user), item, message: "buy " + phone + " " + item.id };
      });
      if (out.error) return send(res, 400, out);
      return send(res, 200, out);
    }

    if (action === "history") {
      const phone = norm(b.phone);
      const pin = String(b.pin || "").trim();
      const { data } = await ghGet();
      const user = data.users[phone];
      if (!user || user.pin !== pinHash(phone, pin)) return send(res, 403, { ok: false, error: "Nommer of PIN is verkeerd." });
      const mine = data.txs.filter(t => t.from === phone || t.to === phone).slice(-25).reverse();
      return send(res, 200, { ok: true, user: clean(user), history: mine });
    }

    if (action === "topup") {
      if (!ADMIN_PIN || String(b.admin || "") !== ADMIN_PIN) return send(res, 403, { ok: false, error: "Net die eienaar kan tokens bysit." });
      const to = norm(b.to);
      const amount = Math.floor(Number(b.amount));
      if (!Number.isFinite(amount) || amount <= 0) return send(res, 400, { ok: false, error: "Bedrag moet positief wees." });
      const out = await withLedger((data) => {
        const target = data.users[to];
        if (!target) return { error: "Daar is nie 'n rekening met daardie nommer nie." };
        target.balance += amount;
        pushTx(data, { kind: "topup", to, amount, note: String(b.note || "Bygesit") });
        return { ok: true, to: clean(target), message: "topup " + to };
      });
      if (out.error) return send(res, 400, out);
      return send(res, 200, out);
    }

    if (action === "users") {
      if (!ADMIN_PIN || String(b.admin || "") !== ADMIN_PIN) return send(res, 403, { ok: false, error: "Net die eienaar kan dit sien." });
      const { data } = await ghGet();
      const list = Object.values(data.users).map(clean).sort((a, z) => z.balance - a.balance);
      return send(res, 200, { ok: true, users: list, count: list.length });
    }

    return send(res, 404, { ok: false, error: "Onbekende aksie." });
  } catch (e) {
    return send(res, 500, { ok: false, error: "Die stelsel kon nie antwoord nie.", detail: String(e.message || e) });
  }
});

server.listen(PORT, () => console.log("Mzansi Tokens on " + PORT));
