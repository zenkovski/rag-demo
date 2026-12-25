// Společné pro ask.js a hit.js: kontrola původu požadavku a anonymní záznam do Upstash Redis.
const ALLOWED_HOSTS = ["lukas-rag.vercel.app", "localhost", "127.0.0.1"];

// Jen filtr proti nejjednodušším robotům: hlavičku Origin umí podvrhnout každý skript. Skutečná ochrana jsou limity a proof of work.
function allowedOrigin(req) {
  const o = req.headers.origin || req.headers.referer || "";
  try { const h = new URL(o).hostname; return ALLOWED_HOSTS.includes(h); } catch { return false; }
}

// ---------- záznam otázek (anonymně, bez IP) ----------
// Upstash Redis přes REST; bez proměnných prostředí se nic neukládá a vše funguje dál.
async function store(cmds) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const tok = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !tok) return;
  try {
    await Promise.race([
      fetch(url + "/pipeline", { method: "POST", headers: { Authorization: `Bearer ${tok}` }, body: JSON.stringify(cmds) }),
      new Promise(res => setTimeout(res, 1500)),
    ]);
  } catch {}
}

// Like store(), but returns the pipeline results (array, one per command) so callers can read
// counters. Returns null when KV is not configured or the call fails, so the caller falls back.
async function kv(cmds) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const tok = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !tok) return null;
  try {
    const r = await Promise.race([
      fetch(url + "/pipeline", { method: "POST", headers: { Authorization: `Bearer ${tok}` }, body: JSON.stringify(cmds) }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("kv timeout")), 4000)),
    ]);
    if (!r || !r.ok) return null;
    const data = await r.json();                       // Upstash: [{ result: ... }, ...]
    return Array.isArray(data) ? data.map(x => x && x.result) : null;
  } catch { return null; }
}

const kvConfigured = () => !!((process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL) && (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN));

module.exports = { store, kv, kvConfigured, allowedOrigin };
