import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import { networkInterfaces, hostname, freemem, totalmem, cpus, uptime, platform, arch, release } from "node:os";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC = join(__dirname, "public");
const DATA_DIR = join(__dirname, "data");
const VISITORS_FILE = join(DATA_DIR, "visitors.json");
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const GEO_TIMEOUT_MS = 2800;
const DNS_TIMEOUT_MS = 2000;
const MAX_VISITORS = 500;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

const sessions = new Map();
/** @type {Map<string, object>} */
const visitors = new Map();

function nowIso() {
  return new Date().toISOString();
}

function hr() {
  return "─".repeat(72);
}

function banner(title) {
  return `\n${hr()}\n  ${title}\n${hr()}`;
}

function dump(label, value, indent = 2) {
  const pad = " ".repeat(indent);
  if (value === undefined || value === null || value === "") {
    console.log(`${pad}${label}: —`);
    return;
  }
  if (typeof value === "object") {
    console.log(`${pad}${label}:`);
    console.log(
      JSON.stringify(value, null, 2)
        .split("\n")
        .map((l) => pad + "  " + l)
        .join("\n")
    );
    return;
  }
  console.log(`${pad}${label}: ${value}`);
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(payload);
}

async function loadVisitors() {
  try {
    await mkdir(DATA_DIR, { recursive: true });
    if (!existsSync(VISITORS_FILE)) return;
    const raw = await readFile(VISITORS_FILE, "utf8");
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return;
    for (const v of list) {
      if (v?.visitId) visitors.set(v.visitId, v);
    }
    console.log(`[endian] loaded ${visitors.size} visitors from disk`);
  } catch (err) {
    console.warn("[endian] visitor load failed", err.message);
  }
}

let persistTimer = null;
function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    try {
      await mkdir(DATA_DIR, { recursive: true });
      const list = [...visitors.values()]
        .sort((a, b) => String(b.updatedAt || b.ts).localeCompare(String(a.updatedAt || a.ts)))
        .slice(0, MAX_VISITORS);
      await writeFile(VISITORS_FILE, JSON.stringify(list, null, 2));
    } catch (err) {
      console.warn("[endian] persist failed", err.message);
    }
  }, 400);
}

function upsertVisitor(record) {
  const prev = visitors.get(record.visitId) || {};
  const merged = {
    ...prev,
    ...record,
    client: record.client ?? prev.client,
    geo: record.geo ?? prev.geo,
    reverseDns: record.reverseDns ?? prev.reverseDns,
    hostDns: record.hostDns ?? prev.hostDns,
    location: {
      ...(prev.location || {}),
      ...(record.location || {}),
    },
    updatedAt: nowIso(),
  };
  visitors.set(record.visitId, merged);
  // Cap size
  if (visitors.size > MAX_VISITORS) {
    const sorted = [...visitors.entries()].sort((a, b) =>
      String(a[1].updatedAt || "").localeCompare(String(b[1].updatedAt || ""))
    );
    while (visitors.size > MAX_VISITORS) {
      visitors.delete(sorted.shift()[0]);
    }
  }
  schedulePersist();
  return merged;
}

function summarizeVisitor(v) {
  const device = v.location?.device;
  const network = v.location?.network;
  const client = v.client || {};
  return {
    visitId: v.visitId,
    updatedAt: v.updatedAt || v.ts,
    phase: v.phase,
    clientIp: v.clientIp,
    userAgent: v.userAgent || client.userAgent || null,
    platform: client.platform || client.userAgentData?.platform || null,
    language: client.language || v.acceptLanguage || null,
    timezone: client.timezone?.timeZone || null,
    deviceLocation: device
      ? {
          lat: device.lat,
          lon: device.lon,
          accuracyM: device.accuracyM,
          address: device.address?.display || device.address?.label || null,
          source: device.source,
          granted: device.granted,
        }
      : null,
    networkLocation: network
      ? {
          lat: network.lat,
          lon: network.lon,
          city: network.city,
          region: network.region,
          country: network.country,
          isp: network.isp,
          as: network.as,
          proxy: network.proxy,
          hosting: network.hosting,
          label: "network-exit (IP) — not device GPS",
        }
      : null,
    reverseDns: v.reverseDns?.ptr || null,
    latencyHint: v.location?.latencyMesh?.estimate || null,
    webrtcIps: client.webrtc?.candidates?.filter((c) => /^\d+\.\d+\.\d+\.\d+$/.test(c)) || [],
  };
}

function extractClientIp(req) {
  const h = req.headers;
  const candidates = [
    h["cf-connecting-ip"],
    h["true-client-ip"],
    h["x-real-ip"],
    ...(String(h["x-forwarded-for"] || "").split(",").map((s) => s.trim())),
    h["x-client-ip"],
    h["fastly-client-ip"],
    h["x-cluster-client-ip"],
    h["forwarded"]?.match(/for="?\[?([^;",\]]+)/i)?.[1],
    req.socket?.remoteAddress,
  ].filter(Boolean);

  for (const raw of candidates) {
    let ip = String(raw).trim().replace(/^\[|\]$/g, "");
    if (ip.startsWith("::ffff:")) ip = ip.slice(7);
    if (ip === "::1") return "127.0.0.1";
    if (ip) return ip;
  }
  return "unknown";
}

function normalizeHeaders(req) {
  const out = {};
  for (const [k, v] of Object.entries(req.headers)) {
    out[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

function parseCookies(header) {
  if (!header) return {};
  const out = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function parseAccept(header) {
  if (!header) return [];
  return header.split(",").map((p) => {
    const [value, ...params] = p.trim().split(";");
    const q = params.find((x) => x.trim().startsWith("q="));
    return { value: value.trim(), q: q ? Number(q.split("=")[1]) : 1 };
  });
}

function socketIntel(req) {
  const s = req.socket;
  return {
    remoteAddress: s.remoteAddress,
    remoteFamily: s.remoteFamily,
    remotePort: s.remotePort,
    localAddress: s.localAddress,
    localPort: s.localPort,
    bytesRead: s.bytesRead,
    bytesWritten: s.bytesWritten,
    encrypted: Boolean(s.encrypted),
    alpnProtocol: s.alpnProtocol || null,
    authorized: s.authorized ?? null,
    servername: s.servername || null,
  };
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timeout ${ms}ms`)), ms)),
  ]);
}

async function reverseDns(ip) {
  if (
    !ip ||
    ip === "unknown" ||
    ip === "127.0.0.1" ||
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
  ) {
    return { ptr: null, note: "skipped (local/private/unknown)" };
  }
  try {
    const names = await withTimeout(dns.reverse(ip), DNS_TIMEOUT_MS, "rdns");
    return { ptr: names, note: "ok" };
  } catch (err) {
    return { ptr: null, note: err.message || String(err) };
  }
}

async function dnsLookups(hostnameHint) {
  if (!hostnameHint) return null;
  const host = hostnameHint.split(":")[0];
  if (!host || host === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;
  const out = {};
  for (const type of ["A", "AAAA", "CNAME", "MX", "TXT", "NS"]) {
    try {
      out[type] = await withTimeout(dns.resolve(host, type), DNS_TIMEOUT_MS, `dns-${type}`);
    } catch (err) {
      out[type] = { error: err.code || err.message };
    }
  }
  try {
    out.any = await withTimeout(dns.resolveAny(host), DNS_TIMEOUT_MS, "dns-any");
  } catch (err) {
    out.any = { error: err.code || err.message };
  }
  return out;
}

function httpGetJson(url, timeoutMs, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;
    const req = lib.get(
      url,
      {
        timeout: timeoutMs,
        headers: {
          Accept: "application/json",
          "User-Agent": "endian-probe/1.1 (visitor-intel; contact: github.com/edisonrees/endian)",
          ...extraHeaders,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data), headers: res.headers });
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("request timeout"));
    });
    req.on("error", reject);
  });
}

function httpGetText(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;
    const req = lib.get(
      url,
      {
        timeout: timeoutMs,
        headers: { "User-Agent": "endian-probe/1.1" },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("request timeout"));
    });
    req.on("error", reject);
  });
}

async function geoLookup(ip) {
  if (!ip || ip === "unknown" || ip === "127.0.0.1") {
    return { skipped: true, reason: "local/unknown ip" };
  }
  const sources = {};
  try {
    const fields =
      "status,message,continent,continentCode,country,countryCode,region,regionName,city,district,zip,lat,lon,timezone,offset,currency,isp,org,as,asname,reverse,mobile,proxy,hosting,query";
    const r = await httpGetJson(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=${fields}`, GEO_TIMEOUT_MS);
    sources.ipApi = r.body;
  } catch (err) {
    sources.ipApi = { error: err.message };
  }
  try {
    const r = await httpGetJson(`https://ipwho.is/${encodeURIComponent(ip)}`, GEO_TIMEOUT_MS);
    sources.ipwho = r.body;
  } catch (err) {
    sources.ipwho = { error: err.message };
  }
  // Cloudflare /cdn-cgi/trace — network colo hint (not device)
  try {
    const r = await httpGetText("https://www.cloudflare.com/cdn-cgi/trace", GEO_TIMEOUT_MS);
    const trace = {};
    for (const line of r.body.split("\n")) {
      const i = line.indexOf("=");
      if (i > 0) trace[line.slice(0, i)] = line.slice(i + 1).trim();
    }
    sources.cloudflareTrace = trace;
  } catch (err) {
    sources.cloudflareTrace = { error: err.message };
  }
  return sources;
}

function networkLocationFromGeo(geo, reverseDnsResult) {
  if (!geo || geo.skipped) return null;
  const a = geo.ipApi && geo.ipApi.status === "success" ? geo.ipApi : null;
  const b = geo.ipwho && geo.ipwho.success !== false ? geo.ipwho : null;
  const lat = a?.lat ?? b?.latitude ?? null;
  const lon = a?.lon ?? b?.longitude ?? null;
  return {
    source: "ip-geolocation",
    note: "This is the NETWORK EXIT (VPN/proxy/CGNAT/ISP edge) — NOT the user's physical device position.",
    lat,
    lon,
    city: a?.city || b?.city || null,
    region: a?.regionName || b?.region || null,
    country: a?.country || b?.country || null,
    countryCode: a?.countryCode || b?.country_code || null,
    zip: a?.zip || b?.postal || null,
    timezone: a?.timezone || b?.timezone || null,
    isp: a?.isp || b?.connection?.isp || null,
    org: a?.org || b?.connection?.org || null,
    as: a?.as || b?.connection?.asn || null,
    asname: a?.asname || null,
    proxy: a?.proxy ?? b?.security?.proxy ?? null,
    hosting: a?.hosting ?? b?.security?.hosting ?? null,
    mobile: a?.mobile ?? null,
    ptr: reverseDnsResult?.ptr || a?.reverse || null,
    cloudflareColo: geo.cloudflareTrace?.colo || null,
  };
}

/** Reverse-geocode GPS coords → street address (Nominatim + BigDataCloud) */
async function reverseGeocode(lat, lon) {
  const out = { lat, lon, sources: {} };
  try {
    const url =
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}` +
      `&lon=${encodeURIComponent(lon)}&addressdetails=1&zoom=18&extratags=1`;
    const r = await httpGetJson(url, 4000);
    out.sources.nominatim = r.body;
    out.display = r.body?.display_name || null;
    out.address = r.body?.address || null;
  } catch (err) {
    out.sources.nominatim = { error: err.message };
  }
  try {
    const url =
      `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(lat)}` +
      `&longitude=${encodeURIComponent(lon)}&localityLanguage=en`;
    const r = await httpGetJson(url, 4000);
    out.sources.bigDataCloud = r.body;
    if (!out.display) {
      out.display = [
        r.body?.locality,
        r.body?.principalSubdivision,
        r.body?.countryName,
      ]
        .filter(Boolean)
        .join(", ");
    }
    out.plusCode = r.body?.plusCode || null;
    out.localityInfo = r.body?.localityInfo || null;
  } catch (err) {
    out.sources.bigDataCloud = { error: err.message };
  }
  out.label = out.display || `${lat}, ${lon}`;
  return out;
}

/**
 * Weighted multilateration from latency mesh (RTT → rough geo estimate).
 * Anchors are regional edge coords; RTT treated as soft distance proxy.
 */
function estimateFromLatencyMesh(samples) {
  if (!Array.isArray(samples) || samples.length < 3) return null;
  const usable = samples.filter((s) => Number.isFinite(s.rttMs) && s.rttMs > 0 && Number.isFinite(s.lat) && Number.isFinite(s.lon));
  if (usable.length < 3) return null;

  // Convert RTT to soft weight: lower RTT = higher weight
  const scored = usable.map((s) => {
    const weight = 1 / Math.max(s.rttMs, 5);
    return { ...s, weight };
  });
  const sumW = scored.reduce((a, s) => a + s.weight, 0);
  const lat = scored.reduce((a, s) => a + s.lat * s.weight, 0) / sumW;
  const lon = scored.reduce((a, s) => a + s.lon * s.weight, 0) / sumW;
  const nearest = [...scored].sort((a, b) => a.rttMs - b.rttMs)[0];
  return {
    method: "latency-mesh-weighted",
    note: "Coarse RTT triangulation — NOT GPS. Useful when device location denied.",
    lat: Number(lat.toFixed(4)),
    lon: Number(lon.toFixed(4)),
    nearestAnchor: nearest.id,
    nearestRttMs: nearest.rttMs,
    sampleCount: scored.length,
    accuracyM: 80_000 + nearest.rttMs * 400, // honest: tens–hundreds of km
  };
}

function buildLocationBundle({ geo, reverseDns, client }) {
  const network = networkLocationFromGeo(geo, reverseDns);
  const deviceRaw = client?.deviceLocation || null;
  let device = null;
  if (deviceRaw?.granted && Number.isFinite(deviceRaw.lat) && Number.isFinite(deviceRaw.lon)) {
    device = {
      source: "browser-geolocation-high-accuracy",
      note: "DEVICE position (GPS / Wi-Fi / cell). This is the real user location when permission is granted.",
      granted: true,
      lat: deviceRaw.lat,
      lon: deviceRaw.lon,
      accuracyM: deviceRaw.accuracyM ?? null,
      altitude: deviceRaw.altitude ?? null,
      altitudeAccuracy: deviceRaw.altitudeAccuracy ?? null,
      heading: deviceRaw.heading ?? null,
      speed: deviceRaw.speed ?? null,
      timestamp: deviceRaw.timestamp ?? null,
      address: deviceRaw.address || null,
    };
  } else if (deviceRaw) {
    device = {
      source: "browser-geolocation",
      granted: false,
      error: deviceRaw.error || "denied-or-unavailable",
      note: "User denied location or browser blocked it. Falling back to network exit + latency mesh.",
    };
  }

  const latencyMesh = client?.latencyMesh
    ? {
        samples: client.latencyMesh.samples || client.latencyMesh,
        estimate: estimateFromLatencyMesh(client.latencyMesh.samples || client.latencyMesh),
      }
    : null;

  return { network, device, latencyMesh };
}

function serverSelfIntel() {
  const ifaces = {};
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    ifaces[name] = (addrs || []).map((a) => ({
      address: a.address,
      family: a.family,
      internal: a.internal,
      mac: a.mac,
      cidr: a.cidr,
      netmask: a.netmask,
      scopeid: a.scopeid,
    }));
  }
  return {
    hostname: hostname(),
    platform: platform(),
    arch: arch(),
    release: release(),
    uptimeSec: Math.round(uptime()),
    freemem,
    totalmem,
    cpuCount: cpus().length,
    cpuModel: cpus()[0]?.model,
    node: process.version,
    pid: process.pid,
    cwd: process.cwd(),
    envHints: {
      RAILWAY_ENVIRONMENT: process.env.RAILWAY_ENVIRONMENT || null,
      RAILWAY_SERVICE_NAME: process.env.RAILWAY_SERVICE_NAME || null,
      RAILWAY_PUBLIC_DOMAIN: process.env.RAILWAY_PUBLIC_DOMAIN || null,
      RAILWAY_REGION: process.env.RAILWAY_REGION || null,
    },
    interfaces: ifaces,
  };
}

function fingerprintHash(parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

function printDossier(dossier) {
  console.log(banner(`ENDIAN HIT  ·  ${dossier.visitId}  ·  ${dossier.ts}`));
  dump("phase", dossier.phase);
  dump("clientIp", dossier.clientIp);
  dump("userAgent", dossier.userAgent);
  dump("reverseDns", dossier.reverseDns);
  dump("location.device", dossier.location?.device);
  dump("location.network", dossier.location?.network);
  dump("location.latencyMesh.estimate", dossier.location?.latencyMesh?.estimate);
  dump("geo", dossier.geo);
  dump("proxyTrail", dossier.proxyTrail);
  dump("allHeaders", dossier.headers);
  if (dossier.client) dump("clientBeacon", dossier.client);
  console.log(hr() + "\n");
}

async function buildServerDossier(req, visitId) {
  const headers = normalizeHeaders(req);
  const clientIp = extractClientIp(req);
  const url = new URL(req.url || "/", `http://${headers.host || "localhost"}`);
  const cookies = parseCookies(headers.cookie);

  const base = {
    visitId,
    phase: "hit",
    ts: nowIso(),
    method: req.method,
    url: req.url,
    pathname: url.pathname,
    query: Object.fromEntries(url.searchParams),
    httpVersion: req.httpVersion,
    userAgent: headers["user-agent"] || null,
    referer: headers.referer || headers.referrer || null,
    origin: headers.origin || null,
    host: headers.host || null,
    acceptLanguage: headers["accept-language"] || null,
    acceptEncoding: headers["accept-encoding"] || null,
    accept: headers.accept || null,
    contentType: headers["content-type"] || null,
    contentLength: headers["content-length"] || null,
    cookies,
    parsedAcceptLanguage: parseAccept(headers["accept-language"]),
    parsedAccept: parseAccept(headers.accept),
    headers,
    proxyTrail: {
      "x-forwarded-for": headers["x-forwarded-for"] || null,
      "x-forwarded-proto": headers["x-forwarded-proto"] || null,
      "x-forwarded-host": headers["x-forwarded-host"] || null,
      "x-real-ip": headers["x-real-ip"] || null,
      "cf-connecting-ip": headers["cf-connecting-ip"] || null,
      "cf-ipcountry": headers["cf-ipcountry"] || null,
      "cf-ray": headers["cf-ray"] || null,
      "fly-client-ip": headers["fly-client-ip"] || null,
      forwarded: headers.forwarded || null,
    },
    socket: socketIntel(req),
    clientIp,
  };

  base.serverSideHash = fingerprintHash({
    ip: clientIp,
    ua: base.userAgent,
    al: base.acceptLanguage,
    ae: base.acceptEncoding,
  });

  const [reverseDnsResult, geo, hostDns] = await Promise.all([
    reverseDns(clientIp),
    geoLookup(clientIp),
    dnsLookups(headers.host),
  ]);

  base.reverseDns = reverseDnsResult;
  base.geo = geo;
  base.hostDns = hostDns;
  base.location = buildLocationBundle({ geo, reverseDns: reverseDnsResult, client: null });
  return base;
}

function readBody(req, limit = 2_500_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function serveStatic(pathname, res) {
  let filePath = pathname === "/" ? "/index.html" : pathname;
  filePath = join(PUBLIC, filePath.replace(/^\/+/, ""));
  if (!filePath.startsWith(PUBLIC)) {
    res.writeHead(403).end("forbidden");
    return;
  }
  try {
    const data = await readFile(filePath);
    const type = MIME[extname(filePath)] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Endian": "probe",
    });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("not found");
  }
}

await loadVisitors();

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const pathOnly = (req.url || "/").split("?")[0];
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (pathOnly === "/health" || pathOnly === "/healthz") {
    json(res, 200, { ok: true, ts: nowIso(), visitors: visitors.size });
    return;
  }

  // Reverse-geocode proxy (client GPS → street address)
  if (pathOnly === "/api/revgeo" && req.method === "GET") {
    const lat = Number(url.searchParams.get("lat"));
    const lon = Number(url.searchParams.get("lon"));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      json(res, 400, { error: "lat/lon required" });
      return;
    }
    try {
      const geo = await reverseGeocode(lat, lon);
      json(res, 200, geo);
    } catch (err) {
      json(res, 502, { error: err.message });
    }
    return;
  }

  // Latency mesh anchors for client reverse-ping
  if (pathOnly === "/api/ping-targets" && req.method === "GET") {
    json(res, 200, {
      anchors: [
        { id: "cf-global", url: "https://www.cloudflare.com/cdn-cgi/trace", lat: 37.77, lon: -122.39, region: "anycast" },
        { id: "aws-us-east", url: "https://s3.amazonaws.com/", lat: 39.04, lon: -77.49, region: "us-east" },
        { id: "aws-ap-se", url: "https://s3.ap-southeast-1.amazonaws.com/", lat: 1.35, lon: 103.82, region: "singapore" },
        { id: "aws-eu-west", url: "https://s3.eu-west-1.amazonaws.com/", lat: 53.35, lon: -6.26, region: "ireland" },
        { id: "aws-ap-ne", url: "https://s3.ap-northeast-1.amazonaws.com/", lat: 35.68, lon: 139.69, region: "tokyo" },
        { id: "aws-sa-east", url: "https://s3.sa-east-1.amazonaws.com/", lat: -23.55, lon: -46.63, region: "sao-paulo" },
        { id: "gcp-storage", url: "https://storage.googleapis.com/", lat: 39.0, lon: -77.5, region: "us" },
        { id: "fastly", url: "https://www.fastly.com/", lat: 37.78, lon: -122.4, region: "anycast" },
      ],
      self: "/api/ping",
    });
    return;
  }

  // Same-origin ping for RTT to this Railway region
  if (pathOnly === "/api/ping" && req.method === "GET") {
    res.writeHead(204, {
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "X-Endian-Pong": String(Date.now()),
      "X-Endian-Region": process.env.RAILWAY_REGION || "unknown",
    });
    res.end();
    return;
  }

  if (pathOnly === "/api/visitors" && req.method === "GET") {
    const list = [...visitors.values()]
      .sort((a, b) => String(b.updatedAt || b.ts).localeCompare(String(a.updatedAt || a.ts)))
      .map(summarizeVisitor);
    json(res, 200, { count: list.length, visitors: list });
    return;
  }

  if (pathOnly.startsWith("/api/visitors/") && req.method === "GET") {
    const id = decodeURIComponent(pathOnly.slice("/api/visitors/".length));
    const v = visitors.get(id);
    if (!v) {
      json(res, 404, { error: "not found" });
      return;
    }
    json(res, 200, v);
    return;
  }

  if ((pathOnly === "/results" || pathOnly === "/results/") && (req.method === "GET" || req.method === "HEAD")) {
    if (req.method === "HEAD") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end();
      return;
    }
    await serveStatic("/results.html", res);
    return;
  }

  if (pathOnly === "/collect" && req.method === "POST") {
    try {
      const raw = await readBody(req);
      let client;
      try {
        client = JSON.parse(raw.toString("utf8"));
      } catch {
        client = { parseError: true, rawPreview: raw.toString("utf8").slice(0, 500) };
      }
      const visitId = client?.visitId || randomUUID();
      const prior = sessions.get(visitId) || visitors.get(visitId);
      const headers = normalizeHeaders(req);
      const clientIp = extractClientIp(req);

      let geo = prior?.geo;
      let reverseDnsResult = prior?.reverseDns;
      if (!geo || !reverseDnsResult) {
        const [rd, g] = await Promise.all([reverseDns(clientIp), geoLookup(clientIp)]);
        reverseDnsResult = reverseDnsResult || rd;
        geo = geo || g;
      }

      // If client sent GPS without address, reverse-geocode server-side
      if (client?.deviceLocation?.granted && client.deviceLocation.lat != null && !client.deviceLocation.address) {
        try {
          client.deviceLocation.address = await reverseGeocode(client.deviceLocation.lat, client.deviceLocation.lon);
        } catch {
          /* ignore */
        }
      }

      const location = buildLocationBundle({ geo, reverseDns: reverseDnsResult, client });

      const dossier = {
        ...(prior || {}),
        visitId,
        phase: "beacon",
        ts: nowIso(),
        clientIp,
        method: req.method,
        url: req.url,
        httpVersion: req.httpVersion,
        userAgent: headers["user-agent"] || prior?.userAgent || null,
        headers,
        socket: socketIntel(req),
        reverseDns: reverseDnsResult,
        geo,
        location,
        client,
        rawBodyMeta: { bytes: raw.length, ms: Date.now() - started },
        combinedHash: fingerprintHash({
          prior: prior?.serverSideHash,
          client,
          ip: clientIp,
        }),
      };

      if (!prior?.proxyTrail) {
        dossier.referer = headers.referer || null;
        dossier.host = headers.host || null;
        dossier.acceptLanguage = headers["accept-language"] || null;
        dossier.cookies = parseCookies(headers.cookie);
        dossier.proxyTrail = {
          "x-forwarded-for": headers["x-forwarded-for"] || null,
          "x-real-ip": headers["x-real-ip"] || null,
          "cf-connecting-ip": headers["cf-connecting-ip"] || null,
        };
      }

      printDossier(dossier);
      upsertVisitor(dossier);
      sessions.delete(visitId);

      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
      });
      res.end();
    } catch (err) {
      console.error("[endian] /collect error", err);
      res.writeHead(400).end("bad");
    }
    return;
  }

  if (req.method === "OPTIONS" && (pathOnly === "/collect" || pathOnly.startsWith("/api/"))) {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    }).end();
    return;
  }

  if (req.method === "GET" || req.method === "HEAD") {
    const visitId = randomUUID();
    const isPage = pathOnly === "/" || pathOnly === "/index.html" || pathOnly === "/probe";

    if (isPage) {
      try {
        const dossier = await buildServerDossier(req, visitId);
        dossier.timingMs = Date.now() - started;
        sessions.set(visitId, dossier);
        setTimeout(() => sessions.delete(visitId), 180_000);
        printDossier(dossier);
        upsertVisitor({ ...dossier, phase: "hit-pending-beacon" });

        if (req.method === "HEAD") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Visit-Id": visitId }).end();
          return;
        }

        let html = await readFile(join(PUBLIC, "index.html"), "utf8");
        html = html.replaceAll("__VISIT_ID__", visitId);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Visit-Id": visitId,
          "X-Endian": "probe",
        });
        res.end(html);
      } catch (err) {
        console.error("[endian] page error", err);
        res.writeHead(500).end("error");
      }
      return;
    }

    if (req.method === "HEAD") {
      res.writeHead(200).end();
      return;
    }
    await serveStatic(pathOnly, res);
    return;
  }

  res.writeHead(404).end("not found");
});

server.listen(PORT, HOST, () => {
  console.log(banner("ENDIAN ONLINE"));
  dump("listen", `${HOST}:${PORT}`);
  dump("results", `http://${HOST}:${PORT}/results`);
  dump("self", serverSelfIntel());
  console.log(hr() + "\n");
});

process.on("SIGTERM", () => {
  console.log("[endian] SIGTERM — shutting down");
  schedulePersist();
  server.close(() => process.exit(0));
});
