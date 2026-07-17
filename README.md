# endian

Lightweight visitor-intel probe for Railway. Hit `:8080` (or your Railway URL) and the server dumps a full connection dossier to **stdout** (Railway deploy logs).

## What it captures

**Server-side (immediate)**
- Client IP (honours `X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP`, etc.)
- Full request headers, cookies, Accept / Accept-Language parsing
- Socket remote/local addresses & ports
- Reverse DNS (PTR)
- DNS records for the Host header (A/AAAA/CNAME/MX/TXT/NS)
- Geo / ISP / ASN / proxy / hosting flags via ip-api.com + ipwho.is
- Proxy trail + Railway env hints on boot

**Client-side (beacon → `/collect`)**
- UA + Client Hints high-entropy values
- Screen / window / DPR / timezone / locales
- WebGL vendor/renderer + extensions
- Canvas + audio fingerprints
- WebRTC ICE candidates (local/public IPs when exposed)
- Connection RTT/downlink, battery, permissions, media devices
- Fonts, storage, plugins, CSS media prefs, performance timing

Honest limit: you cannot magically get ISP internal routing tables or “every bit” of a device — this maxes out what HTTP + a browser will voluntarily expose, plus free geo/DNS APIs.

## Run locally

```bash
node server.js
# → http://127.0.0.1:8080
```

Watch the terminal — two dumps per visit: `hit` then `beacon`.

## Deploy on Railway

1. Push this repo to GitHub (`edisonrees/endian`).
2. New Railway project → Deploy from GitHub → select `endian`.
3. Railway sets `PORT` automatically; `railway.toml` targets `8080` internally.
4. Open the public URL → check **Deployments → View Logs**.

No API keys required. Geo lookups are best-effort and rate-limited by the free providers.

## Endpoints

| Path | Purpose |
|------|---------|
| `GET /` | Probe page + log server dossier (requests device GPS) |
| `GET /results` | Visitor map + list (device vs network vs latency mesh) |
| `GET /api/visitors` | Visitor summaries JSON |
| `GET /api/visitors/:id` | Full dossier |
| `GET /api/revgeo?lat=&lon=` | Reverse-geocode proxy (Nominatim + BigDataCloud) |
| `GET /api/ping-targets` | Latency-mesh anchors |
| `GET /api/ping` | Same-origin RTT pong |
| `POST /collect` | Client fingerprint + location beacon |
| `GET /health` | Liveness |

## Location model

| Layer | What it is | Accuracy |
|-------|------------|----------|
| **Device GPS** | `navigator.geolocation` high-accuracy + reverse-geocode | meters (needs Allow) |
| **Network exit** | IP geo + reverse DNS + CF colo | city / ISP edge — VPN fools this |
| **Latency mesh** | reverse-ping RTT to multi-region anchors | tens–hundreds of km |

## Stack

Zero npm dependencies. Node ≥ 20. Plain `node:http`.
