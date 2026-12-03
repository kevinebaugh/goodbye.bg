// Google Search Console, read only: what people searched, which pages they found, and whether each sitemap page is
// indexed. Uses a service account with Restricted access to the domain property (docs/seo.md §6); its key stays outside
// the repo, in ~/.config/goodbye-bg/gsc.json (or GSC_KEY=<path>). No dependencies: signs its own token.
//   node scripts/gsc.mjs              last 28 days: totals, top queries, top pages, by country
//   node scripts/gsc.mjs --days 7     another window (Search Console runs 2 to 3 days behind)
//   node scripts/gsc.mjs --index      also inspect every page in the live sitemap (one request each)
import { readFileSync } from "node:fs";
import { createSign } from "node:crypto";
import { homedir } from "node:os";

const SITE = "sc-domain:goodbye.bg";
const keyPath = process.env.GSC_KEY || `${homedir()}/.config/goodbye-bg/gsc.json`;
const key = JSON.parse(readFileSync(keyPath, "utf8"));
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const days = Number(arg("--days") || 28);

const b64 = (x) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
async function token() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "RS256", typ: "JWT" });
  const claims = b64({ iss: key.client_email, scope: "https://www.googleapis.com/auth/webmasters.readonly", aud: key.token_uri, iat: now, exp: now + 3600 });
  const sig = createSign("RSA-SHA256").update(`${head}.${claims}`).sign(key.private_key, "base64url");
  const r = await fetch(key.token_uri, { method: "POST", body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claims}.${sig}` }) });
  const j = await r.json();
  if (!j.access_token) throw new Error(`token: ${JSON.stringify(j)}`);
  return j.access_token;
}
const auth = { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" };
async function api(url, body) {
  const r = await fetch(url, { method: "POST", headers: auth, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(`${r.status} ${JSON.stringify(j.error?.message || j)}\n(${key.client_email} needs Restricted access to ${SITE})`);
  return j;
}
const day = (d) => new Date(Date.now() - d * 864e5).toISOString().slice(0, 10);
const range = { startDate: day(days + 2), endDate: day(0) };
// The API sorts by clicks; with few clicks that is alphabetical, so take every row and sort by clicks, then times shown.
const query = async (dims, show = 15) => {
  const j = await api(`https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(SITE)}/searchAnalytics/query`, { ...range, dimensions: dims, rowLimit: 5000, dataState: "all" });
  return { rows: (j.rows || []).sort((x, y) => y.clicks - x.clicks || y.impressions - x.impressions).slice(0, show) };
};
const fmt = (r) => `${String(r.clicks).padStart(4)} clicks ${String(r.impressions).padStart(6)} shown  pos ${r.position.toFixed(1).padStart(5)}  ${r.keys?.join(" | ") ?? ""}`;

console.log(`Search Console ${SITE}, ${range.startDate} to ${range.endDate}`);
const [total] = (await query([])).rows || [{ clicks: 0, impressions: 0, position: 0 }];
console.log(`\nTotal: ${total.clicks} clicks, ${total.impressions} times shown, average position ${total.position.toFixed(1)}`);
for (const [title, dims] of [["Queries", ["query"]], ["Pages", ["page"]], ["Countries", ["country"]], ["Days", ["date"]]]) {
  const rows = (await query(dims, dims[0] === "date" ? 60 : 20)).rows || [];
  console.log(`\n${title}:`);
  if (dims[0] === "date") rows.sort((a, b) => a.keys[0].localeCompare(b.keys[0]));
  for (const r of rows) console.log(fmt(r).replace("https://goodbye.bg", ""));
  if (!rows.length) console.log("  (none yet)");
}

if (process.argv.includes("--index")) {
  const xml = await (await fetch("https://goodbye.bg/sitemap.xml")).text();
  const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  console.log(`\nIndex status (${urls.length} sitemap pages):`);
  for (const u of urls) {
    const j = await api("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", { inspectionUrl: u, siteUrl: SITE });
    const s = j.inspectionResult?.indexStatusResult || {};
    console.log(`  ${(s.coverageState || s.verdict || "?").padEnd(42)} ${u.replace("https://goodbye.bg", "")}${s.lastCrawlTime ? `  (crawled ${s.lastCrawlTime.slice(0, 10)})` : ""}`);
  }
}
