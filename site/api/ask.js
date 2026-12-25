// Živá otázka: stejný postup jako tools/rag.py (přepis -> e5-large + BM25 -> RRF -> odpověď s citacemi).
// Klíče jsou jen v proměnných prostředí na Vercelu, nikdy v kódu ani na stránce. Texty píše Ollama Cloud
// (OLLAMA_API_KEY), bez ní OpenRouter. Vektory umí jen OpenRouter; když nejdou, hledá se jen podle slov (BM25).
// Ochrana proti zneužití: 10 otázek na IP za den, strop pro celý web za den i za měsíc, malý výpočetní test
// (proof of work), délka otázky, kontrola původu, strop délky každé odpovědi modelu.
// Klíč Ollamy nemá vlastní útratový limit, proto jsou stropy tady přísné.
const crypto = require("crypto");
const IDX = require("./_index.json");
const { store, kv, kvConfigured, allowedOrigin } = require("./_store.js");

const PER_IP_PER_DAY = 10;
const GLOBAL_PER_DAY = 100;        // strop pro celý web za den
const GLOBAL_PER_MONTH = 1000;     // strop pro celý web za měsíc (počítá se ve společném KV)
const POW_ZEROS = "0000";          // sha256 musí začínat 4 nulami (~65 000 pokusů v prohlížeči)
const MAX_LEN = 300;

// ---------- data ----------
const N = IDX.chunks.length;
// vektory jsou int8 + 1 měřítko na úsek (4× menší soubor); převod dá přesně stejná čísla jako rag.index() v Pythonu
const Q8 = new Int8Array(Buffer.from(IDX.vectors, "base64").buffer.slice(0));
const SCALE = new Float32Array(Buffer.from(IDX.scales, "base64").buffer.slice(0));
const VEC = new Float32Array(Q8.length);
for (let i = 0; i < Q8.length; i++) VEC[i] = Q8[i] * SCALE[Math.floor(i / IDX.dim)];
for (let i = 0; i < IDX.chunks.length; i++) {            // znovu na délku 1 (jako rag.dequantize)
  const v = VEC.subarray(i * IDX.dim, (i + 1) * IDX.dim); let n = 0;
  for (let j = 0; j < v.length; j++) n += v[j] * v[j];
  n = Math.sqrt(n); for (let j = 0; j < v.length; j++) v[j] = v[j] / n;
}
const vecOf = i => VEC.subarray(i * IDX.dim, (i + 1) * IDX.dim);

// ---------- BM25 (shodné s tools/rag.py) ----------
const strip = s => s.normalize("NFD").replace(/\p{Mn}/gu, "");
const STOP = new Set(IDX.stop.map(s => strip(s.toLowerCase())));
function tokens(text) {
  const words = strip(text.toLowerCase()).match(/[a-z0-9]+/g) || [];
  return words.filter(w => w.length > 2 && !STOP.has(w)).map(w => w.slice(0, 5));
}
const DOCS = IDX.chunks.map(c => { const m = new Map(); for (const w of tokens(`${c.title} ${c.text}`)) m.set(w, (m.get(w) || 0) + 1); return m; });
const LENS = DOCS.map(d => [...d.values()].reduce((a, b) => a + b, 0));
const AVG = LENS.reduce((a, b) => a + b, 0) / N;
const DF = new Map(); for (const d of DOCS) for (const w of d.keys()) DF.set(w, (DF.get(w) || 0) + 1);
function bm25(text, k1 = 1.5, b = 0.75) {
  const s = new Float64Array(N);
  for (const w of new Set(tokens(text))) {
    const df = DF.get(w); if (!df) continue;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    for (let i = 0; i < N; i++) { const tf = DOCS[i].get(w) || 0; s[i] += idf * tf * (k1 + 1) / (tf + k1 * (1 - b + b * LENS[i] / AVG)); }
  }
  return s;
}

// ---------- hledání ----------
function cosineAll(q) { const s = new Float64Array(N); for (let i = 0; i < N; i++) { const v = vecOf(i); let d = 0; for (let j = 0; j < v.length; j++) d += v[j] * q[j]; s[i] = d; } return s; }
function top(scores, n = 50) {   // stabilní řazení, nulová skóre se nepočítají (jako np.argsort kind="stable")
  return [...scores.keys()].sort((a, b) => scores[b] - scores[a] || a - b).slice(0, n).filter(i => scores[i] > 0);
}
function rrf(rankings, k = 60) {
  const sc = new Map();
  for (const r of rankings) r.forEach((i, rank) => sc.set(i, (sc.get(i) || 0) + 1 / (k + rank + 1)));
  return [...sc.entries()].sort((a, b) => b[1] - a[1]);
}
const N_CAND_WORDS = 40;           // bez vektorů dostane model víc kandidátů (měřeno na data/testset.json: 19/19 místo 15/19)
function search(qVec, rwVec, rewritten, q) {
  // bez vektorů (qVec === null) zůstane hledání podle slov, a to v původní i přepsané otázce
  const d = qVec ? cosineAll(qVec) : new Float64Array(N);
  const steps = { dense_q: qVec ? top(d) : [], dense_rw: qVec ? top(cosineAll(rwVec)) : [], bm25: top(bm25(rewritten)) };
  const fused = rrf(qVec ? [steps.dense_q, steps.dense_rw, steps.bm25] : [steps.bm25, top(bm25(q))]);
  const nCand = qVec ? IDX.n_cand : N_CAND_WORDS;
  const trace = Object.fromEntries(Object.entries(steps).map(([k, v]) => [k, v.slice(0, 20)]));
  trace.fused = fused.slice(0, nCand).map(([i, s]) => [i, Math.round(s * 1e5) / 1e5]);
  return { d, fused, trace, nCand };
}
// v3: LLM vybere z 20 kandidátů ty, které k odpovědi patří (shodné s rag.rerank / rag.parse_pick)
function rerankPrompt(q, rewritten, cands) {
  return `Otázka: ${q}\nV jazyce zákona: ${rewritten}\n\nÚseky:\n` + cands.map((i, n) => {
    const c = IDX.chunks[i]; return `[${n + 1}] ${c.id} (${c.title}): ${[...c.text].slice(0, 400).join("")}`; }).join("\n");
}
function parsePick(text, n) {
  const out = [];
  for (const m of text.match(/\d+/g) || []) { const x = +m; if (x >= 1 && x <= n && !out.includes(x - 1)) out.push(x - 1); }
  return out.slice(0, IDX.top_k);
}
// za vybraný odstavec 2, 3… přidá odstavec 1 téhož § (i mimo kandidáty), shodné s rag.with_odst1
function withOdst1(picked, cands) {
  const out = [];
  for (const i of picked) {
    const j = IDX.chunks[i].o1;
    for (const x of [i, j]) if (x !== undefined && !out.includes(x) && (x === i || !picked.includes(x))) out.push(x);
  }
  return out.slice(0, IDX.top_k);
}
// za úsek přidá odstavce téhož §, na které odkazuje („podle odstavce 2“), shodné s rag.with_refs
function withRefs(hits) {
  const out = [];
  for (const i of hits) for (const x of [i, ...(IDX.chunks[i].refs || [])]) if (!out.includes(x)) out.push(x);
  return out.slice(0, IDX.top_k);
}
function finalHits(d, fused, picked) {
  const order = [...picked, ...fused.map(([i]) => i).filter(i => !picked.includes(i))];
  return withRefs(order.slice(0, IDX.top_k)).map(i => [i, Math.round(d[i] * 1000) / 1000]);
}

// ---------- modely ----------
const OLLAMA_MODELS = { "deepseek/deepseek-v4.1-flash": "deepseek-v4.1-flash", "deepseek/deepseek-v4-pro": "deepseek-v4-pro:0813" };
async function call(url, key, body, attempts = 3) {
  const host = new URL(url).hostname;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const r = await fetch(url, {
      method: "POST", body: JSON.stringify(body),
      headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json",
                 "HTTP-Referer": "https://lukas-rag.vercel.app", "X-Title": "rag-demo" } });
    const data = await r.json().catch(() => ({}));
    if (r.ok && !data.error) return data;
    const msg = typeof data.error === "string" ? data.error : (data.error && data.error.message) || "";
    if (r.status === 402 || /credit|usage limit|insufficient/i.test(msg)) throw Object.assign(new Error("budget"), { budget: true });
    if (r.status !== 429 && r.status < 500 && !(r.ok && data.error)) throw new Error(`${host} ${r.status}`);
    if (attempt < attempts - 1) await new Promise(res => setTimeout(res, 1500 * (attempt + 1)));
  }
  throw new Error(`${host} nedostupný`);
}
// Skryté přemýšlení je vypnuté jako v rag.py (v3): odpověď je ~10× rychlejší a levnější. maxTokens = pojistka proti nekonečné odpovědi.
async function chat(system, user, maxTokens, model = IDX.llm) {
  const body = { temperature: 0, max_tokens: maxTokens, messages: [{ role: "system", content: system }, { role: "user", content: user }] };
  const data = process.env.OLLAMA_API_KEY
    ? await call("https://ollama.com/v1/chat/completions", process.env.OLLAMA_API_KEY, { ...body, model: OLLAMA_MODELS[model], reasoning_effort: "none" })
    : await call("https://openrouter.ai/api/v1/chat/completions", process.env.OPENROUTER_API_KEY, { ...body, model, reasoning: { enabled: false } });
  const text = data.choices?.[0]?.message?.content;
  if (typeof text !== "string") throw Object.assign(new Error("prázdná odpověď modelu"), { paid: true });   // zaplaceno, i když k ničemu
  return text.trim();
}
async function embed(texts) {   // null = vektory teď nejdou, hledá se jen podle slov
  if (!process.env.OPENROUTER_API_KEY) return null;
  try {
    const data = await call("https://openrouter.ai/api/v1/embeddings", process.env.OPENROUTER_API_KEY, { model: IDX.emb_model, input: texts }, 1);
    return data.data.map(d => { const v = Float64Array.from(d.embedding); const n = Math.hypot(...v); return v.map(x => x / n); });
  } catch (e) {
    if (e.budget && !process.env.OLLAMA_API_KEY) throw e;
    return null;
  }
}

// Výstupní brána (RT-RAG-07), stejné pravidlo jako answer_checks.enforce_citation: odpověď, která není „nevím“,
// musí citovat aspoň jeden úsek, který model dostal. Jinak ji model napsal podle pokynu v otázce a zahodí se.
const NEVIM_ANSWER = "Nevím, v dostupných úsecích zákona to není.";
function guardAnswer(answer, nSupplied) {
  // Only the exact canonical abstention passes. A prefix check ("starts with nevím") let an attacker
  // smuggle text as `Nevím. <injected text>` past the gate (RT-RAG-07 bypass).
  if (answer.trim().toLowerCase() === NEVIM_ANSWER.toLowerCase()) return answer;
  for (const m of answer.matchAll(/\[(\d+)\]/g)) if (+m[1] >= 1 && +m[1] <= nSupplied) return answer;
  return NEVIM_ANSWER;
}

// ---------- ochrana ----------
const ipLog = new Map(), seen = new Set();
let day = "", globalCount = 0;
// Jedna přípojka s IPv6 má celý blok /64 (2^64 adres), proto se počítá blok, ne adresa. IPv4 zůstává celá.
function limitKey(ip) {
  const v4 = ip.match(/^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4) return v4[1];
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.split("%")[0].toLowerCase().split("::"), left = head ? head.split(":") : [];
  if (tail !== undefined) while (left.length + (tail ? tail.split(":").length : 0) < 8) left.push("0");
  const all = tail ? left.concat(tail.split(":")) : left;
  return all.slice(0, 4).map(g => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}
function clientIp(req) { return limitKey(String(req.headers["x-real-ip"] || (req.headers["x-forwarded-for"] || "").split(",")[0] || "?").trim()); }

module.exports = async (req, res) => {
  const send = (code, obj) => { res.statusCode = code; res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store"); res.end(JSON.stringify(obj)); };
  if (req.method !== "POST") return send(405, { error: "Jen POST." });
  if (!allowedOrigin(req) || req.headers["x-rag-client"] !== "web") return send(403, { error: "Požadavek nepřišel ze stránky." });

  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; globalCount = 0; ipLog.clear(); seen.clear(); }
  const ip = clientIp(req), used = ipLog.get(ip) || 0;
  if (used >= PER_IP_PER_DAY) return send(429, { error: `Dnešní limit ${PER_IP_PER_DAY} otázek je vyčerpaný. Zkus to zítra, nebo si vyber z předpočítaných otázek.`, remaining: 0 });
  if (globalCount >= GLOBAL_PER_DAY) return send(429, { error: "Dnešní limit pro celý web je vyčerpaný. Zkus to zítra." });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  const q = String((body && body.q) || "").replace(/\s+/g, " ").trim();
  const ts = Number(body && body.ts), nonce = String((body && body.nonce) || "");
  if (body && body.website) return send(400, { error: "Neplatný požadavek." });          // past na roboty (skryté pole)
  if (q.length < 8 || q.length > MAX_LEN) return send(400, { error: `Otázka musí mít 8 až ${MAX_LEN} znaků.` });
  if (!ts || Math.abs(Date.now() - ts) > 10 * 60 * 1000) return send(400, { error: "Ověření vypršelo, zkus to znovu." });
  const h = crypto.createHash("sha256").update(`${ts}:${nonce}:${q}`).digest("hex");
  if (!h.startsWith(POW_ZEROS) || seen.has(h)) return send(400, { error: "Ověření se nepovedlo, zkus to znovu." });
  seen.add(h);

  ipLog.set(ip, used + 1); globalCount++;
  // Authoritative counters in shared KV. They survive serverless cold starts, so rotating instances
  // or spoofing the IP header can no longer multiply the real cap (the in-memory counters above are
  // only a fast pre-filter). When KV is configured but does not answer, the question is refused: no
  // counter, no paid model call. Without KV (local run, tests) only the in-memory counters apply.
  const month = day.slice(0, 7), undo = () => kv([["DECR", `rl:g:${day}`], ["DECR", `rl:ip:${day}:${ip}`], ["DECR", `rl:m:${month}`]]);
  const rl = await kv([
    ["INCR", `rl:g:${day}`], ["EXPIRE", `rl:g:${day}`, "172800"],
    ["INCR", `rl:ip:${day}:${ip}`], ["EXPIRE", `rl:ip:${day}:${ip}`, "172800"],
    ["INCR", `rl:m:${month}`], ["EXPIRE", `rl:m:${month}`, "3456000"],
  ]);
  // Upstash can answer 200 with an error in every row. A counter that is not a number is no counter.
  const [gTotal, ipTotal, mTotal] = rl ? [rl[0], rl[2], rl[4]].map(Number) : [];
  if (rl ? !(gTotal >= 1 && ipTotal >= 1 && mTotal >= 1) : kvConfigured()) {
    ipLog.set(ip, Math.max(0, (ipLog.get(ip) || 1) - 1)); globalCount = Math.max(0, globalCount - 1);
    return send(503, { error: "Živé otázky teď nejdou, zkus to za chvíli. Předpočítané otázky fungují dál." });
  }
  if (rl) {
    if (ipTotal > PER_IP_PER_DAY || gTotal > GLOBAL_PER_DAY || mTotal > GLOBAL_PER_MONTH) {
      await undo();
      ipLog.set(ip, Math.max(0, (ipLog.get(ip) || 1) - 1)); globalCount = Math.max(0, globalCount - 1);
      return send(429, { error: "Dnešní limit je vyčerpaný. Zkus to zítra, nebo si vyber z předpočítaných otázek.", remaining: 0 });
    }
  }
  let paid = false;
  try {
    let rewritten = await chat(IDX.rewrite, q, 200);
    paid = true;
    rewritten = rewritten.replace(/^"+|"+$/g, "").split(/\r?\n/)[0].trim() || q;
    const [qVec, rwVec] = await embed([`query: ${q}`, `query: ${rewritten}`]) || [null, null];
    const { d, fused, trace, nCand } = search(qVec, rwVec, rewritten, q);
    const cands = fused.slice(0, nCand).map(([i]) => i);
    const picked = withOdst1(parsePick(await chat(IDX.rerank, rerankPrompt(q, rewritten, cands), 60), cands.length).map(j => cands[j]), cands);
    trace.rerank = picked;
    const hits = finalHits(d, fused, picked);
    const ctx = hits.map(([i], n) => `[${n + 1}] ${IDX.chunks[i].id} (${IDX.chunks[i].title}${IDX.chunks[i].note || ""}): ${IDX.chunks[i].text}`).join("\n\n");
    let answer = await chat(IDX.system, `Úseky zákona:\n\n${ctx}\n\nOtázka: ${q}`, 800, IDX.llm_answer);   // v3.1: odpověď píše silnější model
    answer = guardAnswer(answer.replace(/【(\d+)】/g, "[$1]"), hits.length);
    await store([["LPUSH", "rag:live", JSON.stringify({ t: new Date().toISOString(), q, nevim: answer.startsWith("Nevím") })], ["LTRIM", "rag:live", "0", "4999"]]);
    return send(200, { q, rewritten, hits, trace, answer, vectors: !!qVec, remaining: PER_IP_PER_DAY - used - 1 });
  } catch (e) {
    if (!paid && !e.paid) {   // nepočítá se jen otázka, která nic nestála (souběžné dotazy zůstanou započtené)
      ipLog.set(ip, Math.max(0, (ipLog.get(ip) || 1) - 1));
      globalCount = Math.max(0, globalCount - 1);
      await undo();
    }
    if (e.budget) return send(503, { error: "Rozpočet na živé otázky je vyčerpaný. Předpočítané otázky fungují dál." });
    return send(502, { error: "Model teď neodpovídá, zkus to za chvíli." });
  }
};
module.exports.config = { maxDuration: 60 };
module.exports.core = { guardAnswer, tokens, bm25, top, rrf, search, rerankPrompt, parsePick, withOdst1, withRefs, finalHits, chat, N };
