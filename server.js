import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import { networkInterfaces, hostname, freemem, totalmem, cpus, uptime, platform, arch, release } from "node:os";
import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC = join(__dirname, "public");
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const GEO_TIMEOUT_MS = 2500;
const DNS_TIMEOUT_MS = 2000;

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

const sessions = new Map(); // visitId -> partial dossier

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
    const json = JSON.stringify(value, null, 2)
      .split("\n")
      .map((l) => pad + "  " + l)
      .join("\n");
    console.log(json);
    return;
  }
  console.log(`${pad}${label}: ${value}`);
}

/** Prefer real client IP behind Railway / proxies */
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
  if (!ip || ip === "unknown" || ip === "127.0.0.1" || ip.startsWith("10.") || ip.startsWith("192.168.") || ip.startsWith("172.")) {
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

function httpGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;
    const req = lib.get(url, { timeout: timeoutMs, headers: { Accept: "application/json", "User-Agent": "endian/1.0" } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("geo timeout"));
    });
    req.on("error", reject);
  });
}

async function geoLookup(ip) {
  if (!ip || ip === "unknown" || ip === "127.0.0.1") {
    return { skipped: true, reason: "local/unknown ip" };
  }
  const sources = {};
  // ip-api.com — free, no key, fields=all-ish
  try {
    const fields =
      "status,message,continent,continentCode,country,countryCode,region,regionName,city,district,zip,lat,lon,timezone,offset,currency,isp,org,as,asname,reverse,mobile,proxy,hosting,query";
    const r = await httpGetJson(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=${fields}`, GEO_TIMEOUT_MS);
    sources.ipApi = r.body;
  } catch (err) {
    sources.ipApi = { error: err.message };
  }
  // ipwho.is — backup free geo
  try {
    const r = await httpGetJson(`https://ipwho.is/${encodeURIComponent(ip)}`, GEO_TIMEOUT_MS);
    sources.ipwho = r.body;
  } catch (err) {
    sources.ipwho = { error: err.message };
  }
  return sources;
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
      RAILWAY_PRIVATE_DOMAIN: process.env.RAILWAY_PRIVATE_DOMAIN || null,
      RAILWAY_PROJECT_ID: process.env.RAILWAY_PROJECT_ID || null,
      RAILWAY_REGION: process.env.RAILWAY_REGION || null,
      RAILWAY_REPLICA_ID: process.env.RAILWAY_REPLICA_ID || null,
      RAILWAY_DEPLOYMENT_ID: process.env.RAILWAY_DEPLOYMENT_ID || null,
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
  dump("method", dossier.method);
  dump("url", dossier.url);
  dump("httpVersion", dossier.httpVersion);
  dump("userAgent", dossier.userAgent);
  dump("referer", dossier.referer);
  dump("origin", dossier.origin);
  dump("host", dossier.host);
  dump("acceptLanguage", dossier.acceptLanguage);
  dump("acceptEncoding", dossier.acceptEncoding);
  dump("accept", dossier.accept);
  dump("contentType", dossier.contentType);
  dump("contentLength", dossier.contentLength);
  dump("cookies", dossier.cookies);
  dump("parsedAcceptLanguage", dossier.parsedAcceptLanguage);
  dump("parsedAccept", dossier.parsedAccept);
  dump("query", dossier.query);
  dump("socket", dossier.socket);
  dump("allHeaders", dossier.headers);
  dump("proxyTrail", dossier.proxyTrail);
  dump("reverseDns", dossier.reverseDns);
  dump("hostDns", dossier.hostDns);
  dump("geo", dossier.geo);
  dump("serverSideHash", dossier.serverSideHash);
  if (dossier.client) {
    dump("clientBeacon", dossier.client);
    dump("combinedHash", dossier.combinedHash);
  }
  if (dossier.rawBodyMeta) dump("rawBodyMeta", dossier.rawBodyMeta);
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
  return base;
}

function readBody(req, limit = 2_000_000) {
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

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const pathOnly = (req.url || "/").split("?")[0];

  // Health for Railway
  if (pathOnly === "/health" || pathOnly === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, ts: nowIso() }));
    return;
  }

  // Client beacon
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
      const prior = sessions.get(visitId);
      const headers = normalizeHeaders(req);
      const clientIp = extractClientIp(req);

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
        client,
        rawBodyMeta: { bytes: raw.length, ms: Date.now() - started },
        combinedHash: fingerprintHash({
          prior: prior?.serverSideHash,
          client,
          ip: clientIp,
        }),
      };

      // Enrich geo/dns if first time (direct POST without page hit)
      if (!prior) {
        const [reverseDnsResult, geo] = await Promise.all([reverseDns(clientIp), geoLookup(clientIp)]);
        dossier.reverseDns = reverseDnsResult;
        dossier.geo = geo;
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

  if (req.method === "OPTIONS" && pathOnly === "/collect") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    }).end();
    return;
  }

  // Any other GET — log + serve page (or static)
  if (req.method === "GET" || req.method === "HEAD") {
    const visitId = randomUUID();
    const isPage = pathOnly === "/" || pathOnly === "/index.html";

    if (isPage || pathOnly === "/probe") {
      try {
        const dossier = await buildServerDossier(req, visitId);
        dossier.timingMs = Date.now() - started;
        sessions.set(visitId, dossier);
        // Expire unfinished sessions
        setTimeout(() => sessions.delete(visitId), 120_000);
        printDossier(dossier);

        if (req.method === "HEAD") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Visit-Id": visitId }).end();
          return;
        }

        // Inject visitId into HTML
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

    // Static assets (probe.js etc.) — still log lightly
    console.log(`[endian] static ${req.method} ${req.url} ip=${extractClientIp(req)} ua=${req.headers["user-agent"] || "?"}`);
    if (req.method === "HEAD") {
      res.writeHead(200).end();
      return;
    }
    await serveStatic(pathOnly, res);
    return;
  }

  // Catch-all: log weird methods/paths
  try {
    const visitId = randomUUID();
    const dossier = await buildServerDossier(req, visitId);
    let bodyPreview = null;
    try {
      const raw = await readBody(req, 64_000);
      bodyPreview = raw.toString("utf8").slice(0, 2000);
    } catch {
      /* ignore */
    }
    dossier.phase = "odd-request";
    dossier.bodyPreview = bodyPreview;
    printDossier(dossier);
  } catch (err) {
    console.error(err);
  }
  res.writeHead(404).end("not found");
});

server.listen(PORT, HOST, () => {
  console.log(banner("ENDIAN ONLINE"));
  dump("listen", `${HOST}:${PORT}`);
  dump("self", serverSelfIntel());
  console.log(hr() + "\n");
});

process.on("SIGTERM", () => {
  console.log("[endian] SIGTERM — shutting down");
  server.close(() => process.exit(0));
});
