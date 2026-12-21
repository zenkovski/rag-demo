// Shared counters for site/api/ask.js (Cloudflare Worker + D1, free plan).
// Speaks the part of the Upstash REST protocol that ask.js needs: INCR, DECR, EXPIRE on "rl:" keys.
// Anything else (for example question texts) is ignored. IP addresses are stored only as a keyed hash.
// Only the SHA-256 of the 320-bit random access token is here. The token itself lives in the Vercel settings.
const TOKEN_SHA256 = "ef80f2047561a5369de58dcd3461a47efd2d6132a80245f68c8a65ba7ec2024b";
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const sha = async t => hex(await crypto.subtle.digest("SHA-256", enc.encode(t)));

export default {
async fetch(request, env) {
const reply = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
if (request.method !== "POST" || new URL(request.url).pathname !== "/pipeline") return reply({ error: "not found" }, 404);
const token = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
if (await sha(token) !== TOKEN_SHA256) return reply({ error: "unauthorized" }, 401);
const cmds = await request.json().catch(() => null);
if (!Array.isArray(cmds) || cmds.length > 20) return reply({ error: "bad request" }, 400);
const now = Math.floor(Date.now() / 1000);
const batch = [env.DB.prepare("DELETE FROM counters WHERE exp < ?").bind(now)];
const slot = [];
for (const cmd of cmds) {
const [op, key, arg] = Array.isArray(cmd) ? cmd : [];
if (typeof key !== "string" || !/^rl:(g|m|ip):/.test(key) || !["INCR", "DECR", "EXPIRE"].includes(op)) { slot.push(-1); continue; }
const k = key.startsWith("rl:ip:") ? "rl:ip:" + (await sha(token + key)).slice(0, 32) : key;
slot.push(batch.length);
if (op === "EXPIRE") batch.push(env.DB.prepare("UPDATE counters SET exp = ? WHERE k = ? RETURNING 1 AS n").bind(now + (Number(arg) || 1), k));
else batch.push(env.DB.prepare("INSERT INTO counters (k, n, exp) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET n = n + ?2 RETURNING n").bind(k, op === "INCR" ? 1 : -1, now + 172800));
}
const out = await env.DB.batch(batch); // one transaction: two questions at once can never read the same number
return reply(slot.map(i => ({ result: i < 0 ? null : out[i].results[0]?.n ?? 0 })));
},
};
