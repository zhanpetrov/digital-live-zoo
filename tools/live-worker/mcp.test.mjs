// node --test tools/live-worker/mcp.test.mjs   (uses the repo's own data files, no network)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mcp, search, sky, words, TOOLS, forget } from "./mcp.js";

const read = p => JSON.parse(readFileSync(new URL("../.." + p, import.meta.url)));
const index = read("/data/mcp-index.json"), kids = new Set(read("/mfk.json").ids);
let act, down = false;
globalThis.fetch = async u => {
  if (down) throw new Error("offline");
  const p = new URL(u).pathname;
  return Response.json(p === "/activity.json" ? act : read(p));
};
const reset = () => { forget(); down = false; act = { ...read("/activity.json"), updated: new Date().toISOString() }; };
const V = "2026-07-28", M = "io.modelcontextprotocol/";
const post = (body, headers = {}) => new Request("https://w.dev/mcp", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const modern = (method, params = {}, h = {}, env = {}) => mcp(post(
  { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { [M + "protocolVersion"]: V, [M + "clientCapabilities"]: {} } } },
  { "MCP-Protocol-Version": V, "Mcp-Method": method, ...(params.name ? { "Mcp-Name": params.name } : {}), ...h }), env, async () => ({ top: [{ id: index.cams[0].id }, { id: "gone-gone-g" }] }));
const use = async (name, args = {}, env) => (await (await modern("tools/call", { name, arguments: args }, {}, env)).json()).result;

test("discover, list and caching fields", async () => {
  const d = (await (await modern("server/discover")).json()).result;
  assert.ok(d.supportedVersions.includes(V)); assert.equal(d.resultType, "complete"); assert.equal(d.cacheScope, "public"); assert.ok(d.ttlMs > 0);
  assert.equal(d._meta[M + "serverInfo"].name, "digital-live-zoo");
  const l = (await (await modern("tools/list")).json()).result;
  assert.equal(l.tools.length, 6); assert.ok(l.tools.every(t => t.annotations.readOnlyHint));
});
test("protocol errors", async () => {
  const is = async (r, status, code) => { r = await r; assert.equal(r.status, status); assert.equal((await r.json()).error.code, code); };
  await is(modern("nope"), 404, -32601);
  await is(modern("tools/list", {}, { "Mcp-Method": "tools/call" }), 400, -32020);
  await is(modern("tools/call", { name: "find_cams" }, { "Mcp-Name": "awake_now" }), 400, -32020);
  await is(modern("tools/call", { name: "constructor" }), 400, -32602);
  await is(mcp(post("{"), {}), 400, -32700);
  await is(mcp(post([]), {}), 400, -32600);
  await is(mcp(post("x".repeat(70000)), {}), 413, -32600);
  await is(mcp(post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { [M + "protocolVersion"]: "1900-01-01" } } }, { "MCP-Protocol-Version": "1900-01-01" }), {}), 400, -32022);
  assert.equal((await mcp(new Request("https://w.dev/mcp"), {})).status, 405);
  assert.equal((await mcp(post({ jsonrpc: "2.0", method: "notifications/initialized" }), {})).status, 202);
  assert.equal((await modern("tools/list", {}, {}, { MCP_OFF: "1" })).status, 503);
});
test("older clients", async () => {
  const r = async (method, params) => (await (await mcp(post({ jsonrpc: "2.0", id: 1, method, params }), {}, async () => null)).json()).result;
  assert.equal((await r("initialize", { protocolVersion: "2025-06-18" })).protocolVersion, "2025-06-18");
  assert.equal((await r("initialize", { protocolVersion: "1999-01-01" })).protocolVersion, "2025-11-25");
  assert.deepEqual(await r("ping"), {});
  assert.equal((await r("tools/list")).resultType, undefined);
});
test("search", () => {
  const f = q => search(index.cams, q);
  assert.ok(f("penguins in South Africa").length && f("penguins in South Africa").every(c => c.k === "South Africa"));
  assert.ok(f("wolves").length && f("live bald eagles").length && f("United States owls").every(c => c.k === "USA"));
  assert.equal(f("unicorn").length, 0);
  assert.deepEqual(words("Sea Lions, foxes & Wolves"), ["sealion", "fox", "wolf"]);
  assert.ok(!f("bat").some(c => /bath/i.test(c.n) && !c.a.includes("bats")));
});
test("tools answer, and never leak viewer counts, scores or kids' cams", async () => {
  reset();
  const byslug = Object.fromEntries(index.cams.map(c => [c.s, c]));
  for (const t of TOOLS) {
    const r = await use(t.name, t.name === "cam_weather" ? { cam: index.cams[0].s } : t.name.match(/popular|surprise/) ? {} : { limit: 20 });
    assert.ok(!r.isError, t.name + JSON.stringify(r)); assert.doesNotMatch(r.content[0].text, /"(viewers|score|w|act|people)":/);
    for (const c of r.structuredContent.cams || []) { assert.ok(byslug[c.id] && !kids.has(byslug[c.id].id)); assert.ok(c.watch.startsWith("https://digitallivezoo.com/live/")); }
  }
  assert.ok((await use("whats_happening")).structuredContent.cams.every(c => c.seen_at_last_look));
  assert.ok((await use("awake_now")).structuredContent.cams.every(c => c.daytime));
  assert.equal((await use("popular_now")).structuredContent.cams.length, 1);
});
test("bad arguments, stale data, no data", async () => {
  reset();
  for (const a of [{ limit: 0 }, { limit: 2.5 }, { continent: "Atlantis" }, { query: 5 }, { toString: "x" }, { query: "x".repeat(101) }]) assert.ok((await use("find_cams", a)).isError, JSON.stringify(a));
  assert.ok((await use("cam_weather")).isError); assert.ok((await use("cam_weather", { cam: "the" })).isError);
  act.updated = "2026-01-01T00:00:00Z"; forget();
  assert.equal((await use("whats_happening")).structuredContent.cams.length, 0);
  assert.ok((await use("find_cams")).structuredContent.cams.every(c => !c.seen_at_last_look));
  forget(); down = true;
  assert.ok((await use("find_cams")).isError); reset();
});
test("weather", async () => {
  reset();
  const c = index.cams.find(x => x.g && !x.g[2]);
  const env = { WX: { get: async () => ({ w: { [c.g[0].toFixed(2) + "," + c.g[1].toFixed(2)]: { t: 20, s: "lightrainshowers_day", ws: 3, h: 50, got: Date.now() } } }) } };
  const w = (await use("cam_weather", { cam: c.s }, env)).structuredContent;
  assert.equal(w.temperature_f, 68); assert.equal(w.conditions, "light rain showers"); assert.match(w.credit, /MET Norway/);
  assert.equal(sky("lightssleetshowersandthunder_night"), "light sleet showers and thunder"); assert.equal(sky("partlycloudy_day"), "partly cloudy"); assert.equal(sky("heavysnow"), "heavy snow");
});
