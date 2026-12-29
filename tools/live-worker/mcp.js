// Digital Live Zoo: MCP server (POST /mcp on the zoo-live Worker).
//
// Lets AI apps such as Claude and ChatGPT look things up in the zoo: which cams there are, where it is daytime,
// what the last look saw, the weather at a cam. Read-only, no login, nothing about the caller is stored.
//
// Speaks MCP 2026-07-28 (stateless: version and capabilities travel in params._meta of every request) and the older
// versions that open with "initialize". Answers are plain JSON, never a stream, and there are no sessions.
//
// Data: /data/mcp-index.json (tools/build_pages.py, made-for-kids cams already left out), /activity.json and the
// weather in the WX KV namespace. YouTube viewer counts and the activity scores are left out on purpose: YouTube's
// API policy does not allow passing its data on through another API. Don't add them here.
//
// Kill switch: a variable MCP_OFF = "1" on the Worker closes this address at once, without a deploy.

const SITE = "https://digitallivezoo.com";
const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const VERSIONS = [MODERN, ...LEGACY];
const SERVER = { name: "digital-live-zoo", title: "Digital Live Zoo", version: "1.0.0", websiteUrl: SITE + "/" };
const META = "io.modelcontextprotocol/";
const INSTRUCTIONS = "Live animal cams from around the world, collected at digitallivezoo.com. Use find_cams for a species, place or zoo; " +
  "awake_now for places in daylight; whats_happening for cams where animals were in the picture at the last look. " +
  "You cannot see the video. 'seen_at_last_look' is an automatic guess from a recent still frame and can be wrong, so say so. " +
  "Always give the person the watch link.";
const MAX_BODY = 64 * 1024, DATA_MS = 5 * 60000, STALE_MS = 3 * 3600000, LIST_TTL_MS = 3600000;

const CONTINENTS = ["Africa", "Asia", "Europe", "North America", "Latin America", "Oceania"];
const HABITATS = { safari: "Safari", zoo: "Zoos & sanctuaries", aqua: "Aquariums & ocean", birds: "Birds & nests", wild: "Forests & rivers", pets: "Farms & rescues" };

const P = {
  query: { type: "string", maxLength: 100, description: "Animal, species, place, country or zoo, in English. Example: 'penguins South Africa'." },
  continent: { type: "string", enum: CONTINENTS },
  habitat: { type: "string", enum: Object.keys(HABITATS), description: "safari, zoo (zoos and sanctuaries), aqua (aquariums and ocean), birds (birds and nests), wild (forests and rivers), pets (farms and rescues)" },
  limit: { type: "integer", minimum: 1, maximum: 20, description: "How many cams to return (default 6)" },
};
const tool = (name, title, description, properties, required) => ({
  name, title, description,
  inputSchema: { type: "object", properties, ...(required ? { required } : {}), additionalProperties: false },
  annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: name !== "surprise_me", openWorldHint: false },
});
export const TOOLS = [
  tool("find_cams", "Find live animal cams", "Search the zoo's live cams by animal, species, place, country or zoo name. Returns names, places, local time and watch links.",
    { query: P.query, continent: P.continent, habitat: P.habitat, daytime_only: { type: "boolean", description: "Only cams where it is between 5 am and 8 pm local time" }, limit: P.limit }),
  tool("awake_now", "Cams in daylight now", "Live cams in places where it is daytime right now (5 am to 8 pm local time).",
    { continent: P.continent, habitat: P.habitat, limit: P.limit }),
  tool("whats_happening", "Cams with animals in view", "Live cams where an automatic check of a recent still frame recognised animals, such as 'Giraffes in view'. The guess can be wrong.",
    { query: P.query, continent: P.continent, habitat: P.habitat, limit: P.limit }),
  tool("cam_weather", "Weather at a cam", "Current weather near one cam, from MET Norway.",
    { cam: { type: "string", maxLength: 120, description: "The cam's 'id' from another tool, or its name" } }, ["cam"]),
  tool("popular_now", "Popular in the zoo today", "The cams most visitors of digitallivezoo.com put on stage in the last 24 hours.", {}),
  tool("surprise_me", "Surprise me", "One random live cam, chosen from places in daylight when possible.", { continent: P.continent, habitat: P.habitat }),
];

// ---------- data ----------
const held = {};   // path -> {at, data}: kept in memory between requests
async function data(path) {
  const h = held[path];
  if (h && Date.now() - h.at < DATA_MS) return h.data;
  try {
    const r = await fetch(SITE + path, { cf: { cacheTtl: 300, cacheEverything: true } });
    if (!r.ok) throw new Error(path + " " + r.status);
    held[path] = { at: Date.now(), data: await r.json() };
  } catch (e) {
    if (!h) throw e;   // nothing older to fall back on
  }
  return held[path].data;
}
export const forget = () => { for (const k of Object.keys(held)) delete held[k]; };   // for tests

async function zoo() {
  const [index, act] = await Promise.all([data("/data/mcp-index.json"), data("/activity.json").catch(() => null)]);
  const age = act ? Date.now() - Date.parse(act.updated) : Infinity;
  const fresh = age < STALE_MS ? act.cams : {};
  const cams = index.cams.map(c => ({ ...c, act: fresh[c.id] || [] })).filter(c => !(c.act[1] || "").includes("x"));
  return { cams, looked: age < STALE_MS ? act.updated : null };
}

const clocks = {};
export function local(tz, now = new Date()) {
  const f = clocks[tz] || (clocks[tz] = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "numeric", minute: "2-digit" }));
  const h24 = clocks[tz + "#"] || (clocks[tz + "#"] = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }));
  const h = +h24.format(now);
  return { time: f.format(now), day: h >= 5 && h < 20 };
}

function show(c, now) {
  const t = local(c.tz, now);
  return {
    id: c.s, name: c.n, place: c.p, habitat: HABITATS[c.ty] || c.ty,
    ...(c.a.length ? { animals: c.a.map(a => a.replace(/-/g, " ")) } : {}),
    local_time: t.time, daytime: t.day,
    ...(c.act[3] ? { seen_at_last_look: c.act[3] } : {}),
    ...(c.note ? { about: c.note } : {}),
    stream_by: c.ch,
    watch: `${SITE}/live/${c.s}/?utm_source=mcp`,
  };
}

// ---------- search ----------
const STOP = new Set("a an the in at of on and or with for from to live cam cams camera cameras webcam webcams stream streams animal animals".split(" "));
const ALIAS = { USA: "united states america us", UK: "united kingdom great britain england" };
const one = w => w.length < 4 ? w : w.endsWith("ies") ? w.slice(0, -3) + "y" : w.endsWith("lves") ? w.slice(0, -3) + "f"
  : /(x|ch|sh|ss)es$/.test(w) ? w.slice(0, -2) : /[^s]s$/.test(w) ? w.slice(0, -1) : w;
export const words = s => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\bsea[ -]lion/g, "sealion")
  .split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(one);
const bags = new WeakMap();   // index row -> its words
function bag(c) {
  const key = c.a;            // the animals array is shared with the index row, so it is a stable key
  let b = bags.get(key);
  if (!b) bags.set(key, b = { main: words([c.n, ...c.a, ...c.sp].join(" ")), all: words([c.n, c.p, c.k, ALIAS[c.k], c.c, c.ch, HABITATS[c.ty], ...c.a, ...c.sp].join(" ")) });
  return b;
}
const hit = (list, w) => list.some(x => x === w || (w.length >= 5 && x.startsWith(w)));
export function search(cams, q) {
  const want = words(q).filter(w => !STOP.has(w));
  if (!want.length) return cams;
  return cams.map(c => ({ c, b: bag(c) })).filter(({ b }) => want.every(w => hit(b.all, w)))
    .map(({ c, b }) => ({ c, n: want.filter(w => hit(b.main, w)).length }))
    .sort((x, y) => y.n - x.n).map(x => x.c);          // stable: ties keep the index order
}
const where = (cams, a) => cams.filter(c => (!a.continent || c.c === a.continent) && (!a.habitat || c.ty === a.habitat));

// ---------- weather ----------
const SKY = { clearsky: "clear sky", fair: "fair", partlycloudy: "partly cloudy", cloudy: "cloudy", fog: "fog" };
export const sky = code => {
  const b = String(code || "").replace(/_(day|night|polartwilight)$/, "");
  return SKY[b] || b.replace(/^lights+leet/, "light sleet").replace(/^lights+now/, "light snow")
    .replace(/(light|heavy|rain|sleet|snow|showers|and|thunder)/g, "$1 ").replace(/\s+/g, " ").trim();
};

// ---------- tools ----------
const LOOK = "seen_at_last_look is an automatic guess from a still frame, not a live view.";
const RUN = {
  async find_cams(a) {
    const z = await zoo(), now = new Date();
    let r = search(where(z.cams, a), a.query);
    if (a.daytime_only) r = r.filter(c => local(c.tz, now).day);
    return list(r, a, z, now, "No cam matches that. Try one animal or one country, or drop a filter.");
  },
  async awake_now(a) {
    const z = await zoo(), now = new Date();
    return list(where(z.cams, a).filter(c => local(c.tz, now).day), a, z, now, "It is night at every cam that fits. Try another continent.");
  },
  async whats_happening(a) {
    const z = await zoo(), now = new Date();
    if (!z.looked) return { cams: [], total: 0, note: "The last check of the cams is too old to trust right now. Use awake_now instead." };
    return list(search(where(z.cams, a), a.query).filter(c => c.act[3]), a, z, now, "No animals were recognised on cams that fit. That doesn't mean there are none: try find_cams.");
  },
  async cam_weather(a, env) {
    const z = await zoo(), q = a.cam.trim();
    const c = z.cams.find(x => x.s === q || x.n.toLowerCase() === q.toLowerCase()) || (words(q).some(w => !STOP.has(w)) ? search(z.cams, q)[0] : null);
    if (!c) throw new Oops("No cam with that id or name. Use find_cams to get an id.");
    const at = { cam: c.n, id: c.s, place: c.p, local_time: local(c.tz).time, watch: show(c).watch };
    if (!c.g) return { ...at, note: "This cam is only known to a wide area, so there is no weather for it." };
    const store = env.WX ? await env.WX.get("wx", "json") : null;
    const w = store && store.w && store.w[c.g[0].toFixed(2) + "," + c.g[1].toFixed(2)];
    if (!w || Date.now() - w.got > STALE_MS) return { ...at, note: "No recent weather for this cam right now." };
    return {
      ...at, conditions: sky(w.s), temperature_c: w.t, temperature_f: Math.round(w.t * 9 / 5 + 32), wind_m_s: w.ws, humidity_percent: w.h,
      ...(c.g[2] ? { note: `This cam is indoors (${c.g[2]}); this is the weather outside.` } : {}),
      forecast_fetched: new Date(w.got).toISOString(), credit: "Weather data from MET Norway (CC BY 4.0)",
    };
  },
  async popular_now(a, env, live) {
    const [z, l] = await Promise.all([zoo(), live()]);
    const top = ((l && l.top) || []).map(t => z.cams.find(c => c.id === t.id)).filter(Boolean);
    return list(top, a, z, new Date(), "No visitor numbers right now. Try awake_now.");
  },
  async surprise_me(a) {
    const z = await zoo(), now = new Date(), all = where(z.cams, a);
    const day = all.filter(c => local(c.tz, now).day), good = day.filter(c => !(c.act[1] || "").includes("e"));
    const from = good.length ? good : day.length ? day : all;
    return list(from.length ? [from[Math.floor(Math.random() * from.length)]] : [], a, z, now, "No cam fits those filters.");
  },
};
class Oops extends Error {}
function list(r, a, z, now, none) {
  const cams = r.slice(0, a.limit || 6).map(c => show(c, now));
  return {
    cams, total: r.length,
    ...(cams.length ? {} : { note: none }),
    ...(cams.some(c => c.seen_at_last_look) ? { note: LOOK, looked_at: z.looked } : {}),
  };
}

export function check(schema, args) {
  if (args === undefined || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
  for (const k of schema.required || []) if (args[k] === undefined) return `'${k}' is required`;
  for (const [k, v] of Object.entries(args)) {
    const p = Object.hasOwn(schema.properties, k) ? schema.properties[k] : null;
    if (!p) return `unknown argument '${k}'`;
    if (p.type === "integer" ? !Number.isInteger(v) : typeof v !== p.type) return `'${k}' must be ${p.type === "integer" ? "a whole number" : "a " + p.type}`;
    if (p.enum && !p.enum.includes(v)) return `'${k}' must be one of: ${p.enum.join(", ")}`;
    if (p.maxLength && v.length > p.maxLength) return `'${k}' is too long`;
    if (p.minimum !== undefined && (v < p.minimum || v > p.maximum)) return `'${k}' must be ${p.minimum} to ${p.maximum}`;
  }
  return "";
}

async function call(params, env, live) {
  const t = TOOLS.find(x => x.name === params.name);
  const bad = check(t.inputSchema, params.arguments);
  if (bad) return failed(bad);
  try {
    const out = await RUN[t.name](params.arguments || {}, env, live);
    return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
  } catch (e) {
    if (e instanceof Oops) return failed(e.message);
    console.log("mcp", t.name, String(e));
    return failed("The zoo's data did not load. Try again in a minute.");
  }
}
const failed = text => ({ content: [{ type: "text", text }], isError: true });

// ---------- protocol ----------
const CORS = {
  "Access-Control-Allow-Origin": "*",          // public and read-only, no cookies: any page may ask
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID, Authorization",
  "Access-Control-Max-Age": "86400",
};
const send = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
const fail = (id, code, message, status = 200, data) => send({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } }, status);

// live: a function that returns the Worker's own visitor totals ({top: [{id}]}), or null
export async function mcp(req, env, live) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return new Response("This is the zoo's MCP address for AI apps. How to connect: " + SITE + "/connect-ai.html\n",
    { status: 405, headers: { Allow: "POST, OPTIONS", "Content-Type": "text/plain; charset=utf-8", ...CORS } });
  if (env.MCP_OFF === "1") return new Response("closed", { status: 503, headers: CORS });

  if (+req.headers.get("Content-Length") > MAX_BODY) return fail(null, -32600, "Request too large", 413);
  const raw = await req.text();
  if (raw.length > MAX_BODY) return fail(null, -32600, "Request too large", 413);
  let m;
  try { m = JSON.parse(raw); } catch (e) { return fail(null, -32700, "Parse error", 400); }
  if (!m || typeof m !== "object" || Array.isArray(m) || m.jsonrpc !== "2.0" || typeof m.method !== "string") return fail(null, -32600, "Invalid request", 400);
  if (m.id === undefined) return new Response(null, { status: 202, headers: CORS });      // a notification: nothing to do
  if (typeof m.id !== "string" && typeof m.id !== "number") return fail(null, -32600, "Invalid request id", 400);

  const params = m.params && typeof m.params === "object" && !Array.isArray(m.params) ? m.params : {};
  const meta = params._meta && typeof params._meta === "object" ? params._meta : {};
  const inHeader = req.headers.get("MCP-Protocol-Version"), inBody = meta[META + "protocolVersion"];
  const modern = inBody !== undefined || inHeader === MODERN || m.method === "server/discover";

  if (modern) {
    if (inBody === undefined) return fail(m.id, -32602, `Missing _meta "${META}protocolVersion"`, 400);
    if (inHeader !== inBody) return fail(m.id, -32020, "MCP-Protocol-Version header does not match the request", 400);
    if (inBody !== MODERN) return fail(m.id, -32022, "Unsupported protocol version", 400, { supported: VERSIONS, requested: inBody });
    if (!meta[META + "clientCapabilities"] || typeof meta[META + "clientCapabilities"] !== "object") return fail(m.id, -32602, `Missing _meta "${META}clientCapabilities"`, 400);
    if (req.headers.get("Mcp-Method") !== m.method) return fail(m.id, -32020, "Mcp-Method header does not match the request", 400);
    if (m.method === "tools/call" && req.headers.get("Mcp-Name") !== params.name) return fail(m.id, -32020, "Mcp-Name header does not match the request", 400);
  } else if (inHeader && m.method !== "initialize" && !LEGACY.includes(inHeader)) {
    return fail(m.id, -32000, "Unsupported protocol version. Supported: " + VERSIONS.join(", "), 400);
  }
  const ok = (result, keep) => send({ jsonrpc: "2.0", id: m.id, result: modern
    ? { resultType: "complete", ...result, ...(keep ? { ttlMs: LIST_TTL_MS, cacheScope: "public" } : {}), _meta: { [META + "serverInfo"]: SERVER } } : result });

  if (modern && m.method === "server/discover") return ok({ supportedVersions: VERSIONS, capabilities: { tools: {} }, instructions: INSTRUCTIONS }, true);
  if (!modern && m.method === "initialize")
    return ok({ protocolVersion: LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0], capabilities: { tools: {} }, serverInfo: SERVER, instructions: INSTRUCTIONS });
  if (!modern && m.method === "ping") return ok({});
  if (m.method === "tools/list") return ok({ tools: TOOLS }, true);
  if (m.method === "tools/call") {
    if (!TOOLS.some(t => t.name === params.name)) return fail(m.id, -32602, "Unknown tool: " + String(params.name).slice(0, 80), modern ? 400 : 200);
    return ok(await call(params, env, live));
  }
  return fail(m.id, -32601, "Method not found", modern ? 404 : 200);
}
