/* endian client probe — max browser surface, then POST /collect */
(function () {
  "use strict";

  const statusEl = document.getElementById("status");
  const visitId = window.__ENDIAN_VISIT__ || crypto.randomUUID();

  function setStatus(msg, err) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.classList.toggle("err", !!err);
  }

  function safe(fn, fallback = null) {
    try {
      return fn();
    } catch {
      return fallback;
    }
  }

  async function canvasFingerprint() {
    return safe(() => {
      const c = document.createElement("canvas");
      c.width = 240;
      c.height = 60;
      const ctx = c.getContext("2d");
      ctx.textBaseline = "top";
      ctx.font = "14px 'Arial'";
      ctx.fillStyle = "#f60";
      ctx.fillRect(0, 0, 120, 60);
      ctx.fillStyle = "#069";
      ctx.fillText("endian·probe☕", 2, 2);
      ctx.fillStyle = "rgba(102,204,0,0.7)";
      ctx.fillText("endian·probe☕", 4, 18);
      ctx.beginPath();
      ctx.arc(180, 30, 20, 0, Math.PI * 2);
      ctx.fill();
      return {
        dataUrlHead: c.toDataURL().slice(0, 120),
        hashHint: c.toDataURL().length,
      };
    });
  }

  function webglInfo() {
    return safe(() => {
      const c = document.createElement("canvas");
      const gl =
        c.getContext("webgl") ||
        c.getContext("experimental-webgl") ||
        c.getContext("webgl2");
      if (!gl) return { supported: false };
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      const params = [
        "VENDOR",
        "RENDERER",
        "VERSION",
        "SHADING_LANGUAGE_VERSION",
        "MAX_TEXTURE_SIZE",
        "MAX_RENDERBUFFER_SIZE",
        "MAX_VERTEX_ATTRIBS",
        "MAX_VIEWPORT_DIMS",
        "ALIASED_LINE_WIDTH_RANGE",
        "ALIASED_POINT_SIZE_RANGE",
      ];
      const info = { supported: true, contextType: gl.constructor?.name };
      for (const p of params) {
        try {
          info[p] = gl.getParameter(gl[p]);
        } catch {
          /* skip */
        }
      }
      if (dbg) {
        info.UNMASKED_VENDOR = gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL);
        info.UNMASKED_RENDERER = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
      }
      const exts = gl.getSupportedExtensions?.() || [];
      info.extensionsCount = exts.length;
      info.extensions = exts;
      return info;
    }, { supported: false });
  }

  function audioFingerprint() {
    return new Promise((resolve) => {
      try {
        const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        if (!Ctx) return resolve({ supported: false });
        const ctx = new Ctx(1, 44100, 44100);
        const osc = ctx.createOscillator();
        const comp = ctx.createDynamicsCompressor();
        osc.type = "triangle";
        osc.frequency.value = 10000;
        comp.threshold.value = -50;
        comp.knee.value = 40;
        comp.ratio.value = 12;
        comp.attack.value = 0;
        comp.release.value = 0.25;
        osc.connect(comp);
        comp.connect(ctx.destination);
        osc.start(0);
        ctx.startRendering().then((buf) => {
          const data = buf.getChannelData(0);
          let sum = 0;
          for (let i = 4500; i < 5000; i++) sum += Math.abs(data[i]);
          resolve({ supported: true, sum: sum.toFixed(6) });
        }).catch(() => resolve({ supported: false }));
      } catch {
        resolve({ supported: false });
      }
    });
  }

  function webrtcIps() {
    return new Promise((resolve) => {
      const ips = new Set();
      const deadline = setTimeout(() => {
        try { pc.close(); } catch { /* */ }
        resolve([...ips]);
      }, 1500);

      let pc;
      try {
        const RTCPeerConnection = window.RTCPeerConnection || window.webkitRTCPeerConnection;
        if (!RTCPeerConnection) {
          clearTimeout(deadline);
          return resolve([]);
        }
        pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
        pc.createDataChannel("endian");
        pc.onicecandidate = (e) => {
          if (!e.candidate || !e.candidate.candidate) return;
          const c = e.candidate.candidate;
          const m = /([0-9]{1,3}(\.[0-9]{1,3}){3}|[a-f0-9:]{8,})/i.exec(c);
          if (m) ips.add(m[1]);
          ips.add(c);
        };
        pc.createOffer()
          .then((o) => pc.setLocalDescription(o))
          .catch(() => {
            clearTimeout(deadline);
            resolve([...ips]);
          });
      } catch {
        clearTimeout(deadline);
        resolve([]);
      }
    });
  }

  function fontsProbe() {
    const candidates = [
      "Arial", "Arial Black", "Calibri", "Cambria", "Comic Sans MS", "Consolas",
      "Courier New", "Georgia", "Helvetica", "Impact", "Lucida Console",
      "Menlo", "Monaco", "Segoe UI", "Tahoma", "Times New Roman", "Trebuchet MS",
      "Verdana", "Wingdings", "IBM Plex Mono", "Inter", "Roboto", "Ubuntu",
    ];
    return safe(() => {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      const probe = (family) => {
        ctx.font = `72px ${family}`;
        return ctx.measureText("mmmmmmmmmmlli").width;
      };
      const base = {
        monospace: probe("monospace"),
        "sans-serif": probe("sans-serif"),
        serif: probe("serif"),
      };
      const found = [];
      for (const font of candidates) {
        const wMono = probe(`"${font}", monospace`);
        const wSans = probe(`"${font}", sans-serif`);
        const wSerif = probe(`"${font}", serif`);
        if (wMono !== base.monospace || wSans !== base["sans-serif"] || wSerif !== base.serif) {
          found.push(font);
        }
      }
      return { supported: true, detected: found };
    }, { supported: false });
  }

  async function storageProbe() {
    const out = {};
    out.cookieEnabled = navigator.cookieEnabled;
    out.localStorage = safe(() => {
      localStorage.setItem("__e", "1");
      localStorage.removeItem("__e");
      return true;
    }, false);
    out.sessionStorage = safe(() => {
      sessionStorage.setItem("__e", "1");
      sessionStorage.removeItem("__e");
      return true;
    }, false);
    out.indexedDB = typeof indexedDB !== "undefined";
    if (navigator.storage?.estimate) {
      out.estimate = await navigator.storage.estimate().catch(() => null);
    }
    if (navigator.storage?.persisted) {
      out.persisted = await navigator.storage.persisted().catch(() => null);
    }
    return out;
  }

  async function permissionsProbe() {
    if (!navigator.permissions?.query) return null;
    const names = [
      "geolocation", "notifications", "camera", "microphone", "clipboard-read",
      "clipboard-write", "push", "midi", "background-sync", "accelerometer",
      "gyroscope", "magnetometer",
    ];
    const out = {};
    await Promise.all(
      names.map(async (name) => {
        try {
          const r = await navigator.permissions.query({ name });
          out[name] = r.state;
        } catch (e) {
          out[name] = `n/a (${e?.name || "err"})`;
        }
      })
    );
    return out;
  }

  async function batteryProbe() {
    if (!navigator.getBattery) return null;
    try {
      const b = await navigator.getBattery();
      return {
        charging: b.charging,
        level: b.level,
        chargingTime: b.chargingTime,
        dischargingTime: b.dischargingTime,
      };
    } catch {
      return null;
    }
  }

  async function mediaDevicesProbe() {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return null;
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.map((d) => ({
        kind: d.kind,
        label: d.label || null,
        deviceId: d.deviceId ? d.deviceId.slice(0, 12) + "…" : null,
        groupId: d.groupId ? d.groupId.slice(0, 12) + "…" : null,
      }));
    } catch {
      return null;
    }
  }

  function connectionProbe() {
    const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!c) return null;
    return {
      effectiveType: c.effectiveType,
      downlink: c.downlink,
      downlinkMax: c.downlinkMax,
      rtt: c.rtt,
      saveData: c.saveData,
      type: c.type,
    };
  }

  function performanceProbe() {
    const nav = performance.getEntriesByType?.("navigation")?.[0];
    const paint = performance.getEntriesByType?.("paint") || [];
    const mem = performance.memory
      ? {
          jsHeapSizeLimit: performance.memory.jsHeapSizeLimit,
          totalJSHeapSize: performance.memory.totalJSHeapSize,
          usedJSHeapSize: performance.memory.usedJSHeapSize,
        }
      : null;
    return {
      timeOrigin: performance.timeOrigin,
      now: performance.now(),
      navigation: nav
        ? {
            type: nav.type,
            redirectCount: nav.redirectCount,
            transferSize: nav.transferSize,
            encodedBodySize: nav.encodedBodySize,
            decodedBodySize: nav.decodedBodySize,
            duration: nav.duration,
            domContentLoaded: nav.domContentLoadedEventEnd,
            loadEventEnd: nav.loadEventEnd,
            startTime: nav.startTime,
          }
        : null,
      paint: paint.map((p) => ({ name: p.name, startTime: p.startTime })),
      memory: mem,
    };
  }

  /** High-accuracy device GPS / Wi-Fi / cell — NOT IP geo */
  function deviceGeolocation() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) {
        resolve({ granted: false, error: "geolocation-unsupported" });
        return;
      }
      const opts = { enableHighAccuracy: true, maximumAge: 0, timeout: 18000 };
      let best = null;
      let watchId = null;
      let done = false;

      const toPayload = (pos, via) => ({
        granted: true,
        lat: pos.coords.latitude,
        lon: pos.coords.longitude,
        accuracyM: pos.coords.accuracy,
        altitude: pos.coords.altitude,
        altitudeAccuracy: pos.coords.altitudeAccuracy,
        heading: pos.coords.heading,
        speed: pos.coords.speed,
        timestamp: pos.timestamp,
        via,
      });

      const consider = (pos, via) => {
        const next = toPayload(pos, via);
        if (!best || (next.accuracyM ?? 1e9) < (best.accuracyM ?? 1e9)) best = next;
      };

      const finish = (fallback) => {
        if (done) return;
        done = true;
        if (watchId != null) {
          try { navigator.geolocation.clearWatch(watchId); } catch { /* */ }
        }
        resolve(best || fallback);
      };

      navigator.geolocation.getCurrentPosition(
        (pos) => consider(pos, "getCurrentPosition"),
        (err) => {
          if (err.code === 1) {
            finish({ granted: false, error: err.message || "denied", code: err.code });
            return;
          }
          if (!best || best.granted === false) {
            best = { granted: false, error: err.message || "denied", code: err.code };
          }
        },
        opts
      );

      try {
        watchId = navigator.geolocation.watchPosition(
          (pos) => {
            consider(pos, "watchPosition");
            if (pos.coords.accuracy != null && pos.coords.accuracy <= 25) finish(best);
          },
          () => {},
          opts
        );
      } catch {
        /* ignore */
      }

      setTimeout(() => {
        finish(
          best || { granted: false, error: "timeout" }
        );
      }, 16000);
    });
  }

  async function reverseGeocodeClient(lat, lon) {
    try {
      const res = await fetch(`/api/revgeo?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`);
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async function pingUrl(url, mode) {
    const t0 = performance.now();
    try {
      if (mode === "no-cors") {
        await fetch(url, { mode: "no-cors", cache: "no-store", credentials: "omit" });
      } else {
        await fetch(url, { method: "GET", cache: "no-store", credentials: "omit" });
      }
      return Math.round(performance.now() - t0);
    } catch {
      // Still got a network RTT even on error (DNS/TLS/connect)
      return Math.round(performance.now() - t0);
    }
  }

  /** Reverse-ping mesh: RTT to multi-region anchors → coarse location when GPS denied */
  async function latencyMesh() {
    let anchors = [];
    try {
      const res = await fetch("/api/ping-targets");
      const data = await res.json();
      anchors = data.anchors || [];
    } catch {
      anchors = [];
    }

    const samples = [];
    // Same-origin pong (Railway region)
    const selfRtt = await pingUrl("/api/ping", "cors");
    samples.push({
      id: "endian-origin",
      url: "/api/ping",
      rttMs: selfRtt,
      lat: null,
      lon: null,
      region: "origin",
    });

    await Promise.all(
      anchors.map(async (a) => {
        const rttMs = await pingUrl(a.url, "no-cors");
        samples.push({
          id: a.id,
          url: a.url,
          rttMs,
          lat: a.lat,
          lon: a.lon,
          region: a.region,
        });
      })
    );

    return { samples, collectedAt: new Date().toISOString() };
  }

  async function gather() {
    const [canvas, audio, rtc, fonts, storage, permissions, battery, media] = await Promise.all([
      canvasFingerprint(),
      audioFingerprint(),
      webrtcIps(),
      fontsProbe(),
      storageProbe(),
      permissionsProbe(),
      batteryProbe(),
      mediaDevicesProbe(),
    ]);

    const nav = navigator;
    return {
      visitId,
      collectedAt: new Date().toISOString(),
      href: location.href,
      origin: location.origin,
      protocol: location.protocol,
      host: location.host,
      pathname: location.pathname,
      search: location.search,
      hash: location.hash,
      referrer: document.referrer || null,
      title: document.title,
      visibilityState: document.visibilityState,
      characterSet: document.characterSet,
      compatMode: document.compatMode,
      documentURI: document.documentURI,
      userAgent: nav.userAgent,
      appName: nav.appName,
      appCodeName: nav.appCodeName,
      appVersion: nav.appVersion,
      product: nav.product,
      productSub: nav.productSub,
      vendor: nav.vendor,
      vendorSub: nav.vendorSub,
      platform: nav.platform,
      language: nav.language,
      languages: [...(nav.languages || [])],
      onLine: nav.onLine,
      cookieEnabled: nav.cookieEnabled,
      doNotTrack: nav.doNotTrack,
      globalPrivacyControl: nav.globalPrivacyControl ?? null,
      hardwareConcurrency: nav.hardwareConcurrency,
      deviceMemory: nav.deviceMemory ?? null,
      maxTouchPoints: nav.maxTouchPoints,
      pdfViewerEnabled: nav.pdfViewerEnabled ?? null,
      webdriver: nav.webdriver,
      userAgentData: safe(() => {
        const uad = nav.userAgentData;
        if (!uad) return null;
        return {
          brands: uad.brands,
          mobile: uad.mobile,
          platform: uad.platform,
        };
      }),
      userAgentDataHighEntropy: null, // filled below
      screen: {
        width: screen.width,
        height: screen.height,
        availWidth: screen.availWidth,
        availHeight: screen.availHeight,
        colorDepth: screen.colorDepth,
        pixelDepth: screen.pixelDepth,
        orientation: screen.orientation
          ? { type: screen.orientation.type, angle: screen.orientation.angle }
          : null,
      },
      window: {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        outerWidth: window.outerWidth,
        outerHeight: window.outerHeight,
        devicePixelRatio: window.devicePixelRatio,
        screenX: window.screenX,
        screenY: window.screenY,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        isSecureContext: window.isSecureContext,
        crossOriginIsolated: window.crossOriginIsolated,
        originAgentCluster: window.originAgentCluster ?? null,
      },
      timezone: Intl.DateTimeFormat().resolvedOptions(),
      timezoneOffsetMin: new Date().getTimezoneOffset(),
      intl: {
        numberSystem: safe(() => new Intl.NumberFormat().resolvedOptions()),
        collator: safe(() => Intl.Collator().resolvedOptions()),
        pluralRules: safe(() => new Intl.PluralRules().resolvedOptions()),
      },
      touch: {
        ontouchstart: "ontouchstart" in window,
        maxTouchPoints: nav.maxTouchPoints,
      },
      plugins: safe(() =>
        [...(nav.plugins || [])].map((p) => ({
          name: p.name,
          filename: p.filename,
          description: p.description,
        }))
      , []),
      mimeTypes: safe(() =>
        [...(nav.mimeTypes || [])].map((m) => ({
          type: m.type,
          description: m.description,
          suffixes: m.suffixes,
        }))
      , []),
      connection: connectionProbe(),
      performance: performanceProbe(),
      canvas,
      webgl: webglInfo(),
      audio,
      webrtc: { candidates: rtc },
      fonts,
      storage,
      permissions,
      battery,
      mediaDevices: media,
      css: {
        prefersColorScheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
        prefersReducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
        prefersContrast: matchMedia("(prefers-contrast: more)").matches ? "more" : "no-preference",
        hover: matchMedia("(hover: hover)").matches,
        pointerFine: matchMedia("(pointer: fine)").matches,
        anyPointerCoarse: matchMedia("(any-pointer: coarse)").matches,
        colorGamutP3: matchMedia("(color-gamut: p3)").matches,
        forcedColors: matchMedia("(forced-colors: active)").matches,
      },
      historyLength: history.length,
    };
  }

  async function highEntropy() {
    try {
      if (!navigator.userAgentData?.getHighEntropyValues) return null;
      return await navigator.userAgentData.getHighEntropyValues([
        "architecture",
        "bitness",
        "model",
        "platformVersion",
        "uaFullVersion",
        "fullVersionList",
        "wow64",
        "formFactors",
      ]);
    } catch {
      return null;
    }
  }

  async function run() {
    setStatus("requesting device GPS (allow location)…");
    const deviceLocation = await deviceGeolocation();

    if (deviceLocation.granted) {
      setStatus(`GPS ±${Math.round(deviceLocation.accuracyM || 0)}m — reverse-geocoding…`);
      deviceLocation.address = await reverseGeocodeClient(deviceLocation.lat, deviceLocation.lon);
    } else {
      setStatus("GPS denied — reverse-ping latency mesh…");
    }

    setStatus("fingerprinting + reverse-ping mesh…");
    const [payload, mesh, entropy] = await Promise.all([gather(), latencyMesh(), highEntropy()]);
    payload.userAgentDataHighEntropy = entropy;
    payload.deviceLocation = deviceLocation;
    payload.latencyMesh = mesh;

    setStatus("sending beacon…");
    const body = JSON.stringify(payload);

    let ok = false;
    try {
      const res = await fetch("/collect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
      });
      ok = res.ok || res.status === 204;
    } catch (e) {
      setStatus("beacon failed: " + (e.message || e), true);
      return;
    }

    if (ok) {
      const loc = deviceLocation.granted
        ? `device ${deviceLocation.lat.toFixed(5)},${deviceLocation.lon.toFixed(5)} ±${Math.round(deviceLocation.accuracyM || 0)}m`
        : "network/latency only";
      setStatus(`done · ${loc} · view /results`);
    } else {
      setStatus("beacon rejected", true);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", run);
  } else {
    run();
  }
})();
