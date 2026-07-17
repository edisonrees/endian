/* endian /results UI */
(function () {
  "use strict";

  const listEl = document.getElementById("list");
  const countEl = document.getElementById("count");
  const clockEl = document.getElementById("clock");
  const detailEl = document.getElementById("detail");

  const map = L.map("map", { zoomControl: true, attributionControl: true }).setView([20, 0], 2);
  L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
    attribution: "&copy; OSM &copy; CARTO",
    maxZoom: 19,
  }).addTo(map);

  const layers = L.layerGroup().addTo(map);
  let selectedId = null;
  let visitors = [];

  function ago(iso) {
    if (!iso) return "—";
    const ms = Date.now() - new Date(iso).getTime();
    if (ms < 60_000) return Math.round(ms / 1000) + "s ago";
    if (ms < 3600_000) return Math.round(ms / 60_000) + "m ago";
    if (ms < 86400_000) return Math.round(ms / 3600_000) + "h ago";
    return new Date(iso).toLocaleString();
  }

  function trunc(s, n) {
    if (!s) return "—";
    s = String(s);
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  }

  function markerIcon(color) {
    return L.divIcon({
      className: "",
      html: `<div style="width:14px;height:14px;border-radius:50%;background:${color};box-shadow:0 0 0 3px rgba(0,0,0,.35),0 0 12px ${color}88"></div>`,
      iconSize: [14, 14],
      iconAnchor: [7, 7],
    });
  }

  function renderMap(focusId) {
    layers.clearLayers();
    const bounds = [];

    for (const v of visitors) {
      const active = v.visitId === focusId;
      if (v.deviceLocation?.lat != null) {
        const m = L.marker([v.deviceLocation.lat, v.deviceLocation.lon], {
          icon: markerIcon(active ? "#3dffa8" : "#2bb87a"),
        }).addTo(layers);
        m.bindPopup(`<b>device GPS</b><br>${v.clientIp}<br>±${Math.round(v.deviceLocation.accuracyM || 0)}m`);
        if (v.deviceLocation.accuracyM) {
          L.circle([v.deviceLocation.lat, v.deviceLocation.lon], {
            radius: v.deviceLocation.accuracyM,
            color: "#3dffa8",
            weight: active ? 2 : 1,
            fillOpacity: active ? 0.12 : 0.05,
          }).addTo(layers);
        }
        bounds.push([v.deviceLocation.lat, v.deviceLocation.lon]);
      }
      if (v.networkLocation?.lat != null) {
        const m = L.marker([v.networkLocation.lat, v.networkLocation.lon], {
          icon: markerIcon(active ? "#6ea8ff" : "#3d6fbf"),
        }).addTo(layers);
        m.bindPopup(
          `<b>network exit</b><br>${v.networkLocation.city || "?"} · ${v.networkLocation.country || "?"}<br>${v.networkLocation.isp || ""}`
        );
        bounds.push([v.networkLocation.lat, v.networkLocation.lon]);
      }
      if (v.latencyHint?.lat != null) {
        const m = L.marker([v.latencyHint.lat, v.latencyHint.lon], {
          icon: markerIcon(active ? "#ffc857" : "#b89030"),
        }).addTo(layers);
        m.bindPopup(`<b>latency mesh</b><br>~${Math.round((v.latencyHint.accuracyM || 0) / 1000)}km uncertainty`);
        bounds.push([v.latencyHint.lat, v.latencyHint.lon]);
      }
    }

    if (bounds.length) {
      map.fitBounds(bounds, { padding: [40, 40], maxZoom: 14 });
    }
  }

  async function showDetail(id) {
    selectedId = id;
    renderList();
    renderMap(id);
    try {
      const res = await fetch(`/api/visitors/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error("not found");
      const v = await res.json();
      const d = v.location?.device;
      const n = v.location?.network;
      const mesh = v.location?.latencyMesh?.estimate;
      detailEl.style.display = "block";
      detailEl.innerHTML = `
        <h2>${v.clientIp || "unknown"}</h2>
        <div class="row"><b>visit</b> ${v.visitId}</div>
        <div class="row"><b>ua</b> ${trunc(v.userAgent || v.client?.userAgent, 90)}</div>
        <div class="row"><b>rdns</b> ${(v.reverseDns?.ptr || []).join(", ") || "—"}</div>
        <div class="row"><b>device</b> ${
          d?.granted
            ? `${d.lat.toFixed(6)}, ${d.lon.toFixed(6)} ±${Math.round(d.accuracyM || 0)}m · ${trunc(d.address?.display || d.address?.label, 80)}`
            : d?.error || "no GPS"
        }</div>
        <div class="row"><b>network</b> ${
          n
            ? `${n.city || "?"}, ${n.region || "?"} ${n.country || ""} · ${n.isp || ""} ${n.proxy ? "(proxy)" : ""} ${n.hosting ? "(hosting)" : ""}`
            : "—"
        }</div>
        <div class="row"><b>mesh</b> ${
          mesh ? `${mesh.lat}, ${mesh.lon} via ${mesh.nearestAnchor} (${mesh.nearestRttMs}ms)` : "—"
        }</div>
      `;
    } catch (e) {
      detailEl.style.display = "block";
      detailEl.textContent = "failed to load visitor: " + e.message;
    }
  }

  function renderList() {
    countEl.textContent = String(visitors.length);
    if (!visitors.length) {
      listEl.innerHTML = `<div class="empty">no visitors yet — <a href="/" style="color:#3dffa8">hit the probe</a></div>`;
      return;
    }
    listEl.innerHTML = "";
    for (const v of visitors) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "card" + (v.visitId === selectedId ? " active" : "");
      const locLine = v.deviceLocation?.address
        || (v.deviceLocation?.lat != null
          ? `${v.deviceLocation.lat.toFixed(4)}, ${v.deviceLocation.lon.toFixed(4)}`
          : v.networkLocation
            ? `${v.networkLocation.city || "?"}, ${v.networkLocation.country || "?"}`
            : "no location yet");
      const pills = [];
      if (v.deviceLocation?.lat != null) pills.push(`<span class="pill device">GPS ±${Math.round(v.deviceLocation.accuracyM || 0)}m</span>`);
      else pills.push(`<span class="pill denied">no GPS</span>`);
      if (v.networkLocation) pills.push(`<span class="pill network">IP exit</span>`);
      if (v.latencyHint) pills.push(`<span class="pill mesh">mesh</span>`);
      btn.innerHTML = `
        <div class="top"><span class="ip">${v.clientIp || "?"}</span><span class="when">${ago(v.updatedAt)}</span></div>
        <div class="loc">${trunc(locLine, 70)}</div>
        <div>${pills.join("")}</div>
      `;
      btn.addEventListener("click", () => showDetail(v.visitId));
      listEl.appendChild(btn);
    }
  }

  async function refresh() {
    clockEl.textContent = new Date().toLocaleTimeString();
    try {
      const res = await fetch("/api/visitors");
      const data = await res.json();
      visitors = data.visitors || [];
      renderList();
      renderMap(selectedId);
      if (selectedId) {
        /* keep detail */
      } else if (visitors[0]) {
        showDetail(visitors[0].visitId);
      }
    } catch (e) {
      listEl.innerHTML = `<div class="empty">failed to load: ${e.message}</div>`;
    }
  }

  refresh();
  setInterval(refresh, 5000);
})();
