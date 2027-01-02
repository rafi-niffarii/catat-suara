/* Catat Suara - Aplikasi Transkrip & Catatan Suara 100% Offline (TinyASR) */
(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));

  const MODEL_CACHE = "catat-suara-models-v1";
  const SHARE_CACHE = "catat-suara-shared-v1";
  const NOTES_KEY = "catat_suara_notes_v1";
  const THEME_KEY = "catat_suara_theme";
  const FONTSIZE_KEY = "catat_suara_fontsize";
  const HAPTIC_KEY = "catat_suara_haptic";
  const GUIDE_OPEN_KEY = "catat_suara_guide_open";

  const PACK_FILES = [
    { id: "id-ms.tzf", url: "models/id-ms.tzf.gz", label: "Bahasa Indonesia (+ kata Inggris)", bytes: 31307751 },
    { id: "en-ru-uk.tzf", url: "models/en-ru-uk.tzf.gz", label: "Bahasa Inggris", bytes: 33400935 },
    { id: "tinylid.bin", url: "models/tinylid.bin.gz", label: "Deteksi Otomatis Bahasa", bytes: 3878012 },
    { id: "silero_vad.onnx", url: "models/silero_vad.onnx.gz", label: "Pendeteksi Suara / Hening", bytes: 1936861 },
    { id: "tinypar.tpar", url: "models/tinypar.tpar.gz", label: "Pemisah Paragraf Otomatis", bytes: 714848 }
  ];
  const TOTAL_PACK_BYTES = PACK_FILES.reduce((s, f) => s + f.bytes, 0);

  const LANG_MODELS = {
    id: { file: "id-ms.tzf", url: "models/id-ms.tzf.gz", code: "id", label: "Bahasa Indonesia" },
    en: { file: "en-ru-uk.tzf", url: "models/en-ru-uk.tzf.gz", code: "en", label: "Bahasa Inggris" }
  };

  const LID_AT = [[1, 0.82], [2, 0.72], [5, 0.6], [10, 0.6], [20, 0.6]];
  const LID_MOVE = 0.4;
  const SPEED_STEPS = [1, 1.25, 1.5, 2];

  // App state
  let langMode = "id";          // "id" | "en" | "auto"
  let activeCategory = "Catatan";
  let activeFormat = "plain";   // "plain" | "journal" | "meeting" | "todo"
  let showTimestamps = false;
  let editMode = false;
  let currentNoteId = null;
  let historyFilter = "Semua";
  let historySort = "newest";
  let deferredInstallPrompt = null;
  let hapticEnabled = true;
  let playbackSpeedIdx = 0;

  // Engine state
  const threads = self.crossOriginIsolated && typeof SharedArrayBuffer === "function"
    ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
  let worker = null, lid = null, lidLangs = null, lidSeq = 0;
  const lidWait = {};
  let engineReady = false;
  let isBusy = false;
  let isDownloadingPack = false;
  let lastAudioFile = null;
  let errorRetryHandler = null;
  const loadedModels = {};
  const loadingModels = {};

  // Recording / transcript state
  let recording = null;
  let isPaused = false;
  let recAudio = [];
  let recStartTime = 0;
  let recAccumulatedMs = 0;
  let recTimerHandle = null;
  let recLongWarned = false;
  let wakeLock = null;
  let fileMode = false;
  let paras = [[]];
  let paraSrc = [null];
  let openW = [];
  let tail = [];
  let rawTextSnapshot = "";

  // ---------- Haptics ----------
  function initHaptic() {
    try {
      const saved = localStorage.getItem(HAPTIC_KEY);
      hapticEnabled = saved === null ? true : saved === "1";
    } catch {
      hapticEnabled = true;
    }
    $("toggle-haptic").checked = hapticEnabled;
  }

  function haptic(pattern = 10) {
    if (!hapticEnabled) return;
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      try { navigator.vibrate(pattern); } catch {}
    }
  }

  // ---------- Accessible Toast Notification (Popover + Fallback + Undo) ----------
  let toastTimer = null;
  let toastActionHandler = null;
  let toastDuration = 2800;
  const supportsPopover = Object.hasOwn(HTMLElement.prototype, "popover");

  function announceSR(text) {
    if (typeof document.ariaNotify === "function") {
      try { document.ariaNotify(text); return; } catch {}
    }
    const sr = $("sr-announcer");
    if (!sr) return;
    sr.textContent = "";
    requestAnimationFrame(() => { sr.textContent = text; });
  }

  function hideToast() {
    clearTimeout(toastTimer);
    const el = $("toast");
    if (!el) return;
    if (supportsPopover) {
      try {
        if (el.matches(":popover-open")) el.hidePopover();
      } catch {}
    }
    el.classList.remove("show");
  }

  function scheduleToastDismiss(ms) {
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      const el = $("toast");
      if (el && (el.matches(":hover") || el.contains(document.activeElement))) {
        scheduleToastDismiss(1200);
        return;
      }
      hideToast();
    }, ms);
  }

  function toast(msg, opts = {}) {
    const dialog = $("confirm-dialog");
    if (dialog && dialog.open) return;

    const el = $("toast");
    const msgEl = $("toast-msg");
    const actEl = $("toast-action");
    msgEl.textContent = msg;

    if (opts.actionLabel && typeof opts.onAction === "function") {
      toastActionHandler = opts.onAction;
      actEl.textContent = opts.actionLabel;
      actEl.classList.remove("hidden");
      toastDuration = opts.duration || 5200;
      announceSR(msg + ". Aksi tersedia.");
    } else {
      toastActionHandler = null;
      actEl.classList.add("hidden");
      toastDuration = opts.duration || 2800;
      announceSR(msg);
    }

    if (supportsPopover) {
      try {
        if (!el.matches(":popover-open")) el.showPopover();
      } catch {
        el.classList.add("show");
      }
    } else {
      el.classList.add("show");
    }
    scheduleToastDismiss(toastDuration);
  }

  // ---------- Native Accessible Confirmation Dialog ----------
  let dialogResolve = null;

  function initConfirmDialog() {
    const dialog = $("confirm-dialog");
    if (!dialog) return;

    // Fallback light dismiss where dialog.closedBy is unsupported
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      const isOutside = e => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", e => { pressedOutside = isOutside(e); });
      dialog.addEventListener("pointerup", e => {
        if (pressedOutside && isOutside(e)) dialog.close("cancel");
      });
    }

    dialog.addEventListener("close", () => {
      const confirmed = dialog.returnValue === "confirm";
      dialog.returnValue = "";
      if (dialogResolve) {
        const fn = dialogResolve;
        dialogResolve = null;
        fn(confirmed);
      }
    });
  }

  function askConfirm({ title, desc, okLabel = "Lanjutkan", cancelLabel = "Batal", danger = true }) {
    const dialog = $("confirm-dialog");
    if (!dialog || typeof dialog.showModal !== "function") {
      return Promise.resolve(window.confirm(desc || title));
    }
    hideToast();
    $("confirm-title").textContent = title;
    $("confirm-desc").textContent = desc;
    $("confirm-cancel").textContent = cancelLabel;
    const okBtn = $("confirm-ok");
    okBtn.textContent = okLabel;
    okBtn.classList.toggle("btn-dialog-danger", Boolean(danger));
    dialog.returnValue = "";
    dialog.showModal();
    return new Promise(resolve => { dialogResolve = resolve; });
  }

  // ---------- Theme (3-State Data Model + 2-State Header Quick Toggle) ----------
  const colorSchemeMQ = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

  function getSystemScheme() {
    return colorSchemeMQ && colorSchemeMQ.matches ? "dark" : "light";
  }

  function getStoredScheme() {
    try {
      const v = localStorage.getItem(THEME_KEY);
      return v === "light" || v === "dark" ? v : null;
    } catch {
      return null;
    }
  }

  function syncThemeUI() {
    const stored = getStoredScheme();
    const effective = stored || getSystemScheme();
    const isDark = effective === "dark";

    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.content = stored || "light dark";

    if (stored) {
      document.documentElement.setAttribute("data-theme", stored);
    } else {
      document.documentElement.removeAttribute("data-theme");
    }

    const themeColorMeta = document.querySelector('meta[name="theme-color"]');
    if (themeColorMeta) {
      themeColorMeta.content = isDark ? "#111312" : "#C84B31";
    }

    $("icon-moon").classList.toggle("hidden", isDark);
    $("icon-sun").classList.toggle("hidden", !isDark);
    $("theme-toggle").setAttribute(
      "aria-label",
      isDark ? "Beralih ke tema terang" : "Beralih ke tema gelap"
    );

    const opt = stored || "system";
    const seg = $("theme-segmented");
    const idx = opt === "system" ? 0 : opt === "light" ? 1 : 2;
    if (seg) {
      seg.style.setProperty("--seg-index", String(idx));
      seg.querySelectorAll(".seg-btn").forEach(btn => {
        const active = btn.dataset.themeOpt === opt;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-checked", String(active));
      });
    }

    const sub = $("theme-setting-sub");
    if (sub) {
      if (opt === "system") {
        sub.textContent = `Mengikuti perangkat (saat ini ${getSystemScheme() === "dark" ? "gelap" : "terang"})`;
      } else if (opt === "dark") {
        sub.textContent = "Tema gelap dikunci secara manual";
      } else {
        sub.textContent = "Tema terang dikunci secara manual";
      }
    }
  }

  function setThemePreference(opt) {
    try {
      if (opt === "light" || opt === "dark") {
        localStorage.setItem(THEME_KEY, opt);
      } else {
        localStorage.removeItem(THEME_KEY);
      }
    } catch {}
    syncThemeUI();
  }

  function toggleHeaderTheme() {
    const stored = getStoredScheme();
    const sys = getSystemScheme();
    const rendered = stored || sys;
    const target = rendered === "dark" ? "light" : "dark";
    if (target === sys) {
      setThemePreference("system");
    } else {
      setThemePreference(target);
    }
    haptic(8);
  }

  // ---------- Font Size Comfort Setting ----------
  function applyFontSize(size) {
    const valid = size === "normal" || size === "large" || size === "xlarge" ? size : "large";
    document.documentElement.setAttribute("data-font-size", valid);
    try { localStorage.setItem(FONTSIZE_KEY, valid); } catch {}

    document.querySelectorAll(".fs-btn").forEach(btn => {
      const active = btn.dataset.fs === valid;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });

    const seg = $("fontsize-segmented");
    if (seg) {
      const idx = valid === "normal" ? 0 : valid === "large" ? 1 : 2;
      seg.style.setProperty("--seg-index", String(idx));
      seg.querySelectorAll(".seg-btn").forEach(btn => {
        const active = btn.dataset.fsOpt === valid;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-checked", String(active));
      });
    }
  }

  function initFontSize() {
    let saved = "large";
    try { saved = localStorage.getItem(FONTSIZE_KEY) || "large"; } catch {}
    applyFontSize(saved);
  }

  // ---------- Status & Helpers ----------
  function setEngineStatus(msg) {
    $("engine-status").textContent = msg;
  }

  function showErrorBanner(msg, retryLabel = "Coba lagi", onRetry = null) {
    const box = $("engine-error-box");
    const textEl = $("engine-error-text");
    const btn = $("btn-engine-retry");
    if (!box || !textEl || !btn) return;
    textEl.textContent = msg;
    if (typeof onRetry === "function") {
      errorRetryHandler = onRetry;
      btn.textContent = retryLabel || "Coba lagi";
      btn.classList.remove("hidden");
    } else {
      errorRetryHandler = null;
      btn.classList.add("hidden");
    }
    box.classList.remove("hidden");
  }

  function clearErrorBanner() {
    errorRetryHandler = null;
    const box = $("engine-error-box");
    if (box) box.classList.add("hidden");
  }

  function setBusy(b) {
    isBusy = b;
    $("btn-upload").disabled = b || !engineReady || Boolean(recording);
    $("btn-mic").disabled = (!recording && b) || !engineReady;
  }

  function formatMMSS(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function formatIndonesianDate(date = new Date()) {
    try {
      return new Intl.DateTimeFormat("id-ID", {
        weekday: "long", day: "numeric", month: "long", year: "numeric"
      }).format(date);
    } catch {
      return date.toLocaleDateString("id-ID");
    }
  }

  function formatIndonesianDateTime(date = new Date()) {
    try {
      return new Intl.DateTimeFormat("id-ID", {
        day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit"
      }).format(date);
    } catch {
      return date.toLocaleString("id-ID");
    }
  }

  function formatMB(bytes) {
    return (bytes / 1e6).toFixed(1).replace(".", ",");
  }

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // ---------- Gzip & Cache Storage ----------
  async function gunzip(buf) {
    const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
    if (b[0] !== 0x1f || b[1] !== 0x8b) return buf;
    return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  }

  async function getCachedBuffer(url) {
    if ("caches" in window) {
      const cache = await caches.open(MODEL_CACHE);
      const hit = await cache.match(url);
      if (hit) return hit.arrayBuffer();
    }
    return null;
  }

  async function fetchAndCache(url, onProgress) {
    const cached = await getCachedBuffer(url);
    if (cached) {
      if (onProgress) onProgress(cached.byteLength, cached.byteLength);
      return cached;
    }
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Gagal mengunduh ${url} (${res.status})`);
    const total = +(res.headers.get("content-length") || 0);
    if (!res.body || !onProgress) {
      const buf = await res.arrayBuffer();
      if ("caches" in window) {
        const cache = await caches.open(MODEL_CACHE);
        await cache.put(url, new Response(buf.slice(0), { headers: { "Content-Type": "application/octet-stream" } }));
      }
      if (onProgress) onProgress(buf.byteLength, total || buf.byteLength);
      return buf;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      onProgress(got, total || got);
    }
    const blob = new Blob(chunks);
    const buf = await blob.arrayBuffer();
    if ("caches" in window) {
      const cache = await caches.open(MODEL_CACHE);
      await cache.put(url, new Response(buf.slice(0), { headers: { "Content-Type": "application/octet-stream" } }));
    }
    return buf;
  }

  async function inspectOfflinePack() {
    const statusMap = {};
    let cachedCount = 0;
    if ("caches" in window) {
      const cache = await caches.open(MODEL_CACHE);
      for (const f of PACK_FILES) {
        const hit = await cache.match(f.url);
        statusMap[f.id] = Boolean(hit);
        if (hit) cachedCount++;
      }
    }
    const allReady = cachedCount === PACK_FILES.length;
    const pill = $("offline-pill");
    const pillText = $("offline-pill-text");
    if (allReady) {
      pill.className = "status-pill ready";
      pillText.textContent = "Siap Offline";
      $("setup-card").classList.add("hidden");
    } else {
      pill.className = "status-pill warn";
      pillText.textContent = cachedCount > 0 ? `Offline ${cachedCount}/${PACK_FILES.length}` : "Belum Offline";
      $("setup-card").classList.remove("hidden");
    }

    const listEl = $("model-status-list");
    listEl.innerHTML = PACK_FILES.map(f => `
      <li>
        <span>${esc(f.label)} <span style="color:var(--text-muted)">(${formatMB(f.bytes)} MB)</span></span>
        <strong style="color:${statusMap[f.id] ? "var(--ok)" : "var(--warn)"}">${statusMap[f.id] ? "Tersimpan" : "Belum"}</strong>
      </li>
    `).join("");

    return { allReady, statusMap };
  }

  async function downloadOfflinePack() {
    if (isDownloadingPack) return;
    isDownloadingPack = true;
    clearErrorBanner();
    $("btn-download-all").disabled = true;
    $("btn-redownload").disabled = true;
    $("btn-download-all-label").textContent = "Mengunduh paket offline…";
    $("setup-card").classList.remove("hidden");
    $("setup-progress").classList.remove("hidden");
    $("setup-progress-label").classList.remove("is-error");
    $("setup-progress-fill").classList.remove("is-error");

    let completedBase = 0;
    try {
      for (const f of PACK_FILES) {
        const already = await getCachedBuffer(f.url);
        if (already) {
          completedBase += f.bytes;
          const pct = Math.min(100, (completedBase / TOTAL_PACK_BYTES) * 100);
          $("setup-progress-fill").style.width = pct.toFixed(1) + "%";
          $("setup-progress-mb").textContent = `${formatMB(completedBase)} / ${formatMB(TOTAL_PACK_BYTES)} MB`;
          continue;
        }
        $("setup-progress-label").textContent = `Mengunduh ${f.label}…`;
        await fetchAndCache(f.url, (got) => {
          const cur = completedBase + Math.min(got, f.bytes);
          const pct = Math.min(100, (cur / TOTAL_PACK_BYTES) * 100);
          $("setup-progress-fill").style.width = pct.toFixed(1) + "%";
          $("setup-progress-mb").textContent = `${formatMB(cur)} / ${formatMB(TOTAL_PACK_BYTES)} MB`;
        });
        completedBase += f.bytes;
      }
      $("setup-progress-fill").style.width = "100%";
      $("setup-progress-label").textContent = "Selesai! Menyiapkan mesin offline…";
      $("btn-download-all-label").textContent = "Unduh paket offline (~71 MB)";
      await inspectOfflinePack();
      if (!engineReady) await bootEngine();
      if (!lid) lidBoot().catch(() => {});
      haptic([12, 40, 14]);
      toast("Paket offline siap! Bisa dipakai tanpa internet.");
    } catch (err) {
      console.warn("Gagal mengunduh paket offline:", err);
      const msg = !navigator.onLine
        ? "Unduhan terhenti karena perangkat sedang offline. Sambungkan internet lalu coba lagi."
        : "Unduhan paket offline terganggu. Periksa koneksi internet lalu coba lagi.";
      $("setup-progress-label").textContent = msg;
      $("setup-progress-label").classList.add("is-error");
      $("setup-progress-fill").classList.add("is-error");
      $("btn-download-all-label").textContent = "Coba unduh lagi (~71 MB)";
      toast(msg, {
        actionLabel: "Coba lagi",
        onAction: () => downloadOfflinePack(),
        duration: 6000
      });
    } finally {
      isDownloadingPack = false;
      $("btn-download-all").disabled = false;
      $("btn-redownload").disabled = false;
    }
  }

  // ---------- WASM Workers ----------
  const fetchArrayBuffer = f => fetch(f).then(r => {
    if (!r.ok) throw new Error(`${f}: ${r.status}`);
    return r.arrayBuffer();
  });

  const pickWasm = name =>
    fetchArrayBuffer(`wasm/${name}-relaxed.wasm`)
      .catch(() => null)
      .then(b => (b && WebAssembly.validate(b) ? b : fetchArrayBuffer(`wasm/${name}.wasm`)));

  function createEngineWorker(scriptId) {
    const src = URL.createObjectURL(
      new Blob([$("threads-src").textContent, $(scriptId).textContent], { type: "text/javascript" })
    );
    const w = new Worker(src);
    const release = () => URL.revokeObjectURL(src);
    w.addEventListener("message", release, { once: true });
    w.addEventListener("error", release, { once: true });
    return w;
  }

  async function bootEngine() {
    clearErrorBanner();
    try {
      setEngineStatus("Menyiapkan mesin suara di perangkat…");
      const [wasm, vadGz, paraGz, mt] = await Promise.all([
        pickWasm("tinyasr"),
        fetchAndCache("models/silero_vad.onnx.gz"),
        fetchAndCache("models/tinypar.tpar.gz").catch(() => null),
        threads > 1 ? pickWasm("tinyasr-mt").catch(() => null) : null
      ]);
      const vad = await gunzip(vadGz);
      const para = paraGz ? await gunzip(paraGz) : null;

      if (worker) {
        try { worker.terminate(); } catch {}
      }
      worker = createEngineWorker("worker-src");
      worker.onmessage = onWorkerMessage;
      worker.onerror = err => {
        console.error("Worker error:", err);
        const msg = "Mesin suara mengalami kendala di browser. Tekan Coba lagi.";
        setEngineStatus(msg);
        showErrorBanner(msg, "Coba lagi", () => bootEngine());
        setBusy(false);
      };
      worker.postMessage(
        { type: "init", wasm, vad, para, mt, threads, helper: $("helper-src").textContent },
        [wasm, vad].concat(para ? [para] : []).concat(mt ? [mt] : [])
      );
      lidBoot().catch(err => console.warn("tinylid:", err));
    } catch (err) {
      console.warn("bootEngine gagal:", err);
      const msg = !navigator.onLine
        ? "Mesin suara belum siap karena perangkat sedang offline. Sambungkan internet sebentar lalu tekan Coba lagi."
        : "Mesin suara gagal disiapkan di perangkat. Periksa koneksi atau tekan Coba lagi.";
      setEngineStatus(msg);
      showErrorBanner(msg, "Coba lagi", () => bootEngine());
      toast(msg, { actionLabel: "Coba lagi", onAction: () => bootEngine(), duration: 6000 });
    }
  }

  async function lidBoot() {
    const [wasm, modelGz, mt] = await Promise.all([
      pickWasm("tinyasr"),
      fetchAndCache("models/tinylid.bin.gz"),
      threads > 1 ? pickWasm("tinyasr-mt").catch(() => null) : null
    ]);
    const model = await gunzip(modelGz);
    lid = createEngineWorker("lid-src");
    lid.onmessage = ev => {
      const m = ev.data;
      if (m.type === "ready") lidLangs = m.langs;
      else if (m.type === "probs") {
        lidWait[m.id]?.(m.probs);
        delete lidWait[m.id];
      }
    };
    lid.postMessage(
      { type: "init", wasm, model, mt, threads, helper: $("helper-src").textContent },
      [wasm, model].concat(mt ? [mt] : [])
    );
  }

  function ensureModelLoaded(langKey) {
    const info = LANG_MODELS[langKey] || LANG_MODELS.id;
    if (loadedModels[info.file]) return Promise.resolve();
    if (loadingModels[info.file]) return loadingModels[info.file].p;
    let resolveFn, rejectFn;
    const p = new Promise((res, rej) => { resolveFn = res; rejectFn = rej; });
    loadingModels[info.file] = { p, resolve: resolveFn, reject: rejectFn };
    (async () => {
      try {
        const cached = await getCachedBuffer(info.url);
        if (!cached) {
          setEngineStatus(`Mengunduh model ${info.label}…`);
        } else {
          setEngineStatus(`Memuat model ${info.label} ke memori…`);
        }
        const gz = await fetchAndCache(info.url, (got, tot) => {
          if (!cached && tot) {
            setEngineStatus(`Mengunduh ${info.label}: ${formatMB(got)} / ${formatMB(tot)} MB…`);
          }
        });
        const buf = await gunzip(gz);
        worker.postMessage({ type: "model", file: info.file, buf }, [buf]);
        inspectOfflinePack();
      } catch (err) {
        delete loadingModels[info.file];
        rejectFn(err);
      }
    })();
    return p;
  }

  // ---------- Spoken Language Detection (ID vs EN) ----------
  function detectLanguage(x) {
    if (!lid || !lidLangs) return Promise.resolve(null);
    const id = ++lidSeq;
    return new Promise(res => {
      lidWait[id] = probs => {
        if (!probs) return res(null);
        const top = [...probs]
          .map((p, i) => ({ lang: lidLangs[i], p }))
          .sort((a, b) => b.p - a.p)
          .slice(0, 5);
        res({ lang: top[0].lang, p: top[0].p, top });
      };
      lid.postMessage({ type: "predict", id, x }, [x.buffer]);
    });
  }

  function speechOnly(a) {
    const hop = 480, nf = Math.floor(a.length / hop);
    if (!nf) return a.subarray(0, 0);
    const db = new Float32Array(nf);
    for (let f = 0; f < nf; f++) {
      let e = 0;
      for (let i = f * hop; i < (f + 1) * hop; i++) e += a[i] * a[i];
      db[f] = 10 * Math.log10(e / hop + 1e-12);
    }
    const floor = [...db].sort((x, y) => x - y)[Math.floor(nf * 0.1)];
    const thr = Math.max(floor + 12, -55);
    const pad = Math.round(0.2 / 0.03);
    const keep = new Uint8Array(nf);
    for (let f = 0; f < nf; f++) {
      if (db[f] > thr) {
        for (let g = Math.max(0, f - pad); g <= Math.min(nf - 1, f + pad); g++) keep[g] = 1;
      }
    }
    const out = new Float32Array(keep.reduce((s, k) => s + k, 0) * hop);
    let o = 0;
    for (let f = 0; f < nf; f++) {
      if (keep[f]) {
        out.set(a.subarray(f * hop, (f + 1) * hop), o);
        o += hop;
      }
    }
    return out;
  }

  function mapLidToSupported(rawLang) {
    if (rawLang === "en") return "en";
    if (rawLang === "id" || rawLang === "ms") return "id";
    return null;
  }

  async function lidVerdict(x, sec, minP) {
    const sp = speechOnly(x);
    if (sp.length < sec * 16000) return undefined;
    const r = await detectLanguage(sp.slice(0, Math.floor(sec * 16000)));
    if (!r) return null;
    const mapped = mapLidToSupported(r.lang);
    return {
      lang: mapped || r.lang,
      supported: Boolean(mapped),
      p: r.p,
      sure: r.p >= minP && Boolean(mapped),
      top: r.top
    };
  }

  // ---------- Rendering Words, Stats, Cleanup & Formatting ----------
  function buildPlainTextFromParas(withTs) {
    const blocks = [];
    for (const p of paras) {
      if (!p.length) continue;
      let buf = "";
      let lastTs = -999;
      let atLineStart = true;
      for (let i = 0; i < p.length; i++) {
        const w = p[i];
        if (w.text === "\n" || w.text === "\n\n") {
          buf += w.text;
          atLineStart = true;
          continue;
        }
        const needTs = withTs && (atLineStart || (typeof w.start === "number" && w.start - lastTs >= 20 && /[.!?]$/.test(buf.trim())));
        if (needTs && typeof w.start === "number") {
          if (!atLineStart && !buf.endsWith("\n")) buf += "\n";
          buf += `[${formatMMSS(w.start)}] `;
          lastTs = w.start;
          atLineStart = false;
        } else if (!atLineStart && !w.join) {
          buf += " ";
        }
        buf += w.text;
        atLineStart = false;
      }
      if (buf.trim()) blocks.push(buf.trim());
    }
    return blocks.join("\n\n");
  }

  function applyQuickFormat(baseText, fmt) {
    const clean = (baseText || "").trim();
    if (!clean) return "";
    if (fmt === "plain") return clean;

    const today = formatIndonesianDate(new Date());
    const nowTime = new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
    const paragraphs = clean.split(/\n{2,}/).map(s => s.trim()).filter(Boolean);

    if (fmt === "journal") {
      return `Jurnal Harian - ${today} (${nowTime})\n\n${paragraphs.join("\n\n")}`;
    }

    if (fmt === "meeting") {
      const bullets = paragraphs.map(p => `- ${p}`).join("\n");
      return `Notulen Rapat - ${today}, ${nowTime}\n\nRingkasan Pembahasan:\n${bullets}\n\nTindak Lanjut:\n- [ ] `;
    }

    if (fmt === "todo") {
      const items = clean
        .split(/\n+|(?<=[.!?])\s+/)
        .map(s => s.replace(/^[-•*\[\]\sx]+/i, "").trim())
        .filter(s => s.length > 1);
      return `Daftar To-Do - ${today}\n\n` + items.map(it => `- [ ] ${it}`).join("\n");
    }

    return clean;
  }

  function tidyIndonesianText(text) {
    if (!text) return "";
    let out = text
      .replace(/[ \t]+/g, " ")
      .replace(/[ \t]+([.,!?;:])/g, "$1")
      .replace(/([.,!?;:])(?=[A-Za-zÀ-ÿ])/g, "$1 ")
      .replace(/\n{3,}/g, "\n\n")
      .split("\n")
      .map(line => line.trim())
      .join("\n")
      .trim();

    // Capitalize first letter of text, new lines, and after sentence-ending punctuation
    out = out.replace(/(^|[.!?]\s+|\n+)([a-zà-ÿ])/g, (_, pre, ch) => pre + ch.toUpperCase());
    return out;
  }

  function renderSpans(ws, pi) {
    const clickable = pi !== undefined && paraSrc[pi];
    let html = "";
    let lastTs = -999;
    let atLineStart = true;
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i];
      if (w.text === "\n" || w.text === "\n\n") {
        html += w.text;
        atLineStart = true;
        continue;
      }
      const needTs = showTimestamps && (atLineStart || (typeof w.start === "number" && w.start - lastTs >= 20 && i > 0 && /[.!?]$/.test(ws[i - 1].text || "")));
      if (needTs && typeof w.start === "number") {
        if (!atLineStart) html += "\n";
        html += `<span class="ts-badge">${formatMMSS(w.start)}</span>`;
        lastTs = w.start;
        atLineStart = false;
      } else if (!atLineStart && !w.join) {
        html += " ";
      }
      if (clickable && typeof w.start === "number") {
        html += `<button type="button" class="w click" data-t="${w.start.toFixed(2)}" data-p="${pi}">${esc(w.text)}</button>`;
      } else {
        html += esc(w.text);
      }
      atLineStart = false;
    }
    return html;
  }

  function getActiveText() {
    if (editMode || activeFormat !== "plain") {
      return $("transcript-editor").value.trim();
    }
    return (buildPlainTextFromParas(showTimestamps) || rawTextSnapshot).trim();
  }

  function updateWordStats() {
    const text = getActiveText();
    const el = $("word-stats");
    if (!el) return;
    if (!text) {
      el.textContent = "0 kata";
      return;
    }
    const words = text.split(/\s+/).filter(Boolean).length;
    const chars = text.length;
    const mins = Math.max(1, Math.round(words / 180));
    el.textContent = `${words} kata · ${chars} kar · ~${mins} mnt`;
  }

  function syncAudioSubgridLayout() {
    const hasAudioBtn = !$("btn-save-audio").classList.contains("hidden");
    $("action-subgrid").classList.toggle("has-audio", hasAudioBtn);
  }

  function updateActionButtons() {
    const hasText = Boolean(getActiveText());
    const isRec = Boolean(recording);
    $("btn-copy").disabled = !hasText;
    $("btn-share").disabled = !hasText;
    $("btn-wa").disabled = !hasText;
    $("btn-tg").disabled = !hasText;
    $("btn-save-note").disabled = !hasText;
    $("btn-export-txt").disabled = !hasText;
    $("btn-export-md").disabled = !hasText;
    $("btn-clear").disabled = !hasText || isRec;

    $("btn-toggle-edit").classList.toggle("hidden", !hasText || isRec);
    $("btn-cleanup").classList.toggle("hidden", !hasText || isRec);
    $("btn-find-toggle").classList.toggle("hidden", !hasText || isRec);
    if (!hasText || isRec) {
      $("find-bar").classList.add("hidden");
      $("btn-find-toggle").classList.remove("active");
    }

    syncAudioSubgridLayout();
    updateWordStats();
  }

  const EMPTY_PLACEHOLDER_HTML = `
    <div class="transcript-empty">
      <div class="transcript-empty-icon" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
          <rect x="9" y="2" width="6" height="11" rx="3"/>
          <path d="M5 10a7 7 0 0 0 14 0"/>
          <line x1="12" y1="17" x2="12" y2="21"/>
          <line x1="9" y1="21" x2="15" y2="21"/>
        </svg>
      </div>
      <p class="transcript-empty-title">Siap mencatat suara Anda</p>
      <p class="transcript-empty-desc">Tekan tombol <strong>Rekam</strong> di bawah, atau pilih/tarik file voice note WhatsApp &amp; Telegram langsung ke sini.</p>
    </div>
  `;

  function renderTranscriptView() {
    const liveEl = $("transcript-live");
    const editorEl = $("transcript-editor");
    const hasWords = paras.some(p => p.length > 0) || openW.length > 0 || tail.length > 0;

    if (editMode || (activeFormat !== "plain" && !recording)) {
      liveEl.classList.add("hidden");
      editorEl.classList.remove("hidden");
      $("btn-toggle-edit").classList.add("active");
      $("btn-toggle-edit-label").textContent = "Selesai";
      updateActionButtons();
      return;
    }

    liveEl.classList.remove("hidden");
    editorEl.classList.add("hidden");
    $("btn-toggle-edit").classList.remove("active");
    $("btn-toggle-edit-label").textContent = "Edit";

    if (!hasWords && !rawTextSnapshot) {
      liveEl.innerHTML = EMPTY_PLACEHOLDER_HTML;
      updateActionButtons();
      return;
    }

    if (!hasWords && rawTextSnapshot) {
      liveEl.textContent = rawTextSnapshot;
      updateActionButtons();
      return;
    }

    const frozenHtml = paras
      .map((p, i) => (p.length ? renderSpans(p, i) : null))
      .filter(Boolean)
      .join("\n\n");
    const hasFrozen = Boolean(frozenHtml);
    const openHtml = openW.length
      ? ((hasFrozen && !openW[0].join ? " " : "") + renderSpans(openW))
      : "";
    const tailHtml = tail.length
      ? `<span class="tail">${((hasFrozen || openW.length) && !tail[0].join ? " " : "") + renderSpans(tail)}</span>`
      : "";

    liveEl.innerHTML = frozenHtml + openHtml + tailHtml;
    liveEl.scrollTop = liveEl.scrollHeight;
    rawTextSnapshot = buildPlainTextFromParas(showTimestamps);
    editorEl.value = applyQuickFormat(rawTextSnapshot, activeFormat);
    updateActionButtons();
  }

  let pendingRevokeUrls = [];
  let pendingRevokeTimer = null;
  let autoSaveTimer = null;

  function scheduleAutoSave() {
    clearTimeout(autoSaveTimer);
    const text = getActiveText();
    if (!text) return;
    if (currentNoteId) {
      autoSaveTimer = setTimeout(() => {
        if (currentNoteId && getActiveText()) {
          saveCurrentNote(true);
          setEngineStatus("Perubahan tersimpan otomatis.");
        }
      }, 1200);
    } else if (!recording) {
      setEngineStatus("Suntingan belum disimpan. Tekan Simpan agar masuk ke Riwayat.");
    }
  }

  function flushPendingRevokes() {
    clearTimeout(pendingRevokeTimer);
    pendingRevokeTimer = null;
    pendingRevokeUrls.forEach(u => u && u.startsWith("blob:") && URL.revokeObjectURL(u));
    pendingRevokeUrls = [];
  }

  function clearWorkspace(allowUndo = false) {
    clearTimeout(autoSaveTimer);
    flushPendingRevokes();
    const prevText = getActiveText();
    const prevTitle = $("note-title").value;
    const prevCat = activeCategory;
    const prevFmt = activeFormat;
    const prevEdit = editMode;
    const prevNoteId = currentNoteId;
    const prevParas = paras;
    const prevParaSrc = paraSrc;
    const prevRecAudio = recAudio;
    const prevAudioWrapHidden = $("audio-wrap").classList.contains("hidden");
    const prevAudioSrc = $("audio-player").getAttribute("src");
    const prevAudioDatasetP = $("audio-player").dataset.p;
    const prevHasAudioBtn = !$("btn-save-audio").classList.contains("hidden");

    if (recording?.rec) recording.rec.cleared = true;
    const canRestore = Boolean(allowUndo && prevText);
    if (canRestore) {
      pendingRevokeUrls = prevParaSrc.filter(u => u && u.startsWith("blob:"));
      pendingRevokeTimer = setTimeout(flushPendingRevokes, 8000);
    } else {
      prevParaSrc.forEach(u => u && u.startsWith("blob:") && URL.revokeObjectURL(u));
    }

    paras = [[]];
    paraSrc = [null];
    recAudio = [];
    openW = [];
    tail = [];
    rawTextSnapshot = "";
    currentNoteId = null;
    editMode = false;
    activeFormat = "plain";
    updateFormatChips();
    $("note-title").value = "";
    $("transcript-editor").value = "";
    $("audio-wrap").classList.add("hidden");
    $("audio-player").removeAttribute("src");
    $("btn-save-audio").classList.add("hidden");
    $("find-bar").classList.add("hidden");
    $("btn-find-toggle").classList.remove("active");
    renderTranscriptView();

    if (canRestore) {
      haptic(8);
      toast("Area catatan dibersihkan.", {
        actionLabel: "Urungkan",
        onAction: () => {
          clearTimeout(pendingRevokeTimer);
          pendingRevokeTimer = null;
          pendingRevokeUrls = [];
          currentNoteId = prevNoteId;
          setCategory(prevCat);
          activeFormat = prevFmt;
          updateFormatChips();
          $("note-title").value = prevTitle;
          paras = prevParas;
          paraSrc = prevParaSrc;
          recAudio = prevRecAudio;
          rawTextSnapshot = prevText;
          $("transcript-editor").value = prevText;
          editMode = prevEdit || prevFmt !== "plain";
          if (!prevAudioWrapHidden && prevAudioSrc) {
            const pl = $("audio-player");
            pl.src = prevAudioSrc;
            if (prevAudioDatasetP !== undefined) pl.dataset.p = prevAudioDatasetP;
            pl.playbackRate = SPEED_STEPS[playbackSpeedIdx];
            $("audio-wrap").classList.remove("hidden");
          }
          $("btn-save-audio").classList.toggle("hidden", !prevHasAudioBtn);
          renderTranscriptView();
          toast("Catatan dikembalikan.");
        }
      });
    }
  }

  // ---------- Worker Events ----------
  function onWorkerMessage(ev) {
    const m = ev.data;
    if (m.type === "ready") {
      engineReady = true;
      clearErrorBanner();
      setBusy(false);
      setEngineStatus(`Siap di perangkat (${m.threads > 1 ? m.threads + " inti cepat" : "mode standar"}).`);
      consumePendingSharedAudio();
    } else if (m.type === "loaded") {
      loadedModels[m.file] = true;
      if (loadingModels[m.file]) {
        loadingModels[m.file].resolve();
        delete loadingModels[m.file];
      }
    } else if (m.type === "error") {
      console.error("TinyASR worker error:", m.text);
      const pendingFiles = Object.keys(loadingModels);
      for (const f of pendingFiles) {
        loadingModels[f].reject(new Error("Gagal memuat paket bahasa di mesin suara."));
        delete loadingModels[f];
      }
      setBusy(false);
      const msg = "Terjadi kendala saat memproses suara di perangkat. Silakan coba lagi.";
      setEngineStatus(msg);
      const retryFn = !engineReady
        ? () => bootEngine()
        : (fileMode && lastAudioFile ? () => transcribeFile(lastAudioFile) : () => startRecording());
      showErrorBanner(msg, "Coba lagi", retryFn);
      toast(msg, { actionLabel: "Coba lagi", onAction: retryFn, duration: 6000 });
    } else if (m.type === "events") {
      if (m.reset) {
        paras[paras.length - 1].length = 0;
        openW = [];
        tail = [];
      }
      for (const e of m.ev) {
        if (e.type === "commit") {
          paras[paras.length - 1].push(...e.words);
          openW = [];
          tail = [];
        } else if (e.type === "replace") {
          const cur = paras[paras.length - 1];
          cur.splice(0, cur.length, ...e.words);
          openW = [];
          tail = [];
        } else if (e.type === "partial") {
          openW = e.open;
          tail = e.tail;
        }
      }
      renderTranscriptView();
    } else if (m.type === "stopped") {
      rawTextSnapshot = buildPlainTextFromParas(showTimestamps);
      $("transcript-editor").value = applyQuickFormat(rawTextSnapshot, activeFormat);
      renderTranscriptView();
      if (getActiveText()) {
        saveCurrentNote(true);
      }
    } else if (m.type === "progress") {
      setEngineStatus(`Mentranskrip voice note… ${Math.round(100 * m.done)}%`);
    } else if (m.type === "filedone") {
      const speed = m.rtf > 0 ? (1 / m.rtf).toFixed(1) : "-";
      const langLabel = m.lang === "en" ? "Bahasa Inggris" : "Bahasa Indonesia";
      setEngineStatus(`Selesai (${langLabel}) · ${speed}× lebih cepat. Ketuk kata untuk memutar.`);
      setBusy(false);
      rawTextSnapshot = buildPlainTextFromParas(showTimestamps);
      $("transcript-editor").value = applyQuickFormat(rawTextSnapshot, activeFormat);
      renderTranscriptView();
      haptic([10, 35, 12]);
      if (getActiveText()) {
        saveCurrentNote(true);
      }
    }
  }

  // ---------- Wake Lock ----------
  async function acquireWakeLock() {
    if (!("wakeLock" in navigator)) {
      $("wakelock-hint").textContent = "Rekaman aktif di perangkat";
      return;
    }
    try {
      wakeLock = await navigator.wakeLock.request("screen");
      $("wakelock-hint").textContent = "Layar dijaga tetap menyala";
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    } catch {
      $("wakelock-hint").textContent = "Rekaman aktif di perangkat";
    }
  }

  function releaseWakeLock() {
    if (wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && recording && !wakeLock) {
      acquireWakeLock();
    }
  });

  // ---------- Live Microphone Recording (with Pause/Resume) ----------
  async function openMic(raw, onChunk) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: raw ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : true
    });
    const ctx = new AudioContext();
    const proc = `class P extends AudioWorkletProcessor{constructor(){super();this.r=sampleRate/16000;this.t=0;this.p=0;this.q=0;this.o=[]}
process(i){const c=i[0][0];if(!c)return true;const r=this.r,n=c.length,x=new Float32Array(n);
for(let j=0;j<n;j++){const a=j>0?c[j-1]:this.p,b=c[j],d=j+1<n?c[j+1]:c[j];x[j]=r>=2?(a+b+d)/3:b}
let t=this.t;while(t<n-1){const k=Math.floor(t),f=t-k,a=k<0?this.q:x[k];this.o.push(a+(x[k+1]-a)*f);t+=r}
this.t=t-n;this.p=c[n-1];this.q=x[n-1];
if(this.o.length>=640){const o=Float32Array.from(this.o);this.o=[];this.port.postMessage(o,[o.buffer])}return true}}
registerProcessor("p",P)`;
    const url = URL.createObjectURL(new Blob([proc], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const src = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, "p");
    node.port.onmessage = ev => onChunk(ev.data);
    src.connect(node);
    if (ctx.state === "suspended") await ctx.resume();
    return { stream, ctx };
  }

  function closeMic(m) {
    m.stream.getTracks().forEach(t => t.stop());
    m.ctx.close();
  }

  // Organic 16-bar studio level meter (compositor scaleY only)
  const BAR_ENVELOPE = [0.32, 0.48, 0.65, 0.8, 0.92, 1.0, 0.88, 1.05, 0.96, 0.82, 0.98, 0.86, 0.72, 0.56, 0.42, 0.3];
  function updateLevelBars(chunk) {
    let sum = 0;
    for (let i = 0; i < chunk.length; i += 4) sum += chunk[i] * chunk[i];
    const rms = Math.sqrt(sum / (chunk.length / 4));
    const level = Math.min(1, rms * 11);
    const bars = $("level-bars").children;
    const t = performance.now() * 0.008;
    for (let i = 0; i < bars.length; i++) {
      const wave = 0.82 + 0.18 * Math.sin(t + i * 0.9);
      const scale = Math.max(0.16, Math.min(1, 0.16 + level * 0.84 * BAR_ENVELOPE[i] * wave));
      bars[i].style.transform = `scaleY(${scale.toFixed(3)})`;
    }
  }

  function resetLevelBars() {
    const bars = $("level-bars").children;
    for (let i = 0; i < bars.length; i++) {
      bars[i].style.transform = "scaleY(0.16)";
    }
  }

  function newPara() {
    if (paras[paras.length - 1].length) {
      paras.push([]);
      paraSrc.push(null);
    }
  }

  function updateRecTimerDisplay() {
    const activeMs = isPaused ? recAccumulatedMs : recAccumulatedMs + (Date.now() - recStartTime);
    $("rec-timer").textContent = formatMMSS(activeMs / 1000);
    // Gentle safety reminder at 45 minutes so mobile users can save before tab RAM limits
    if (!recLongWarned && activeMs >= 45 * 60 * 1000) {
      recLongWarned = true;
      toast("Rekaman sudah 45 menit. Disarankan tekan Berhenti dulu agar teks tersimpan aman, lalu mulai sesi baru.", { duration: 6500 });
    }
  }

  async function startRecording() {
    if (!engineReady || recording) return;
    fileMode = false;
    editMode = false;
    isPaused = false;
    $("audio-wrap").classList.add("hidden");
    $("btn-save-audio").classList.add("hidden");
    syncAudioSubgridLayout();

    const startLang = langMode === "auto" ? "id" : langMode;
    const modelInfo = LANG_MODELS[startLang];
    clearErrorBanner();
    setBusy(true);

    let stage = "model";
    try {
      await ensureModelLoaded(startLang);
      stage = "mic";
      recAudio = [];
      newPara();
      const rec = {
        lang: startLang,
        file: modelInfo.file,
        step: 0,
        busy: false,
        done: false,
        confirmed: false,
        para: paras[paras.length - 1]
      };
      let peak = 0, heard = 0, raw = true;

      const onChunk = x => {
        if (isPaused) return;
        for (const v of x) peak = Math.max(peak, Math.abs(v));
        heard += x.length;
        updateLevelBars(x);

        if (heard >= 2 * 16000 && peak < 0.001 && recording?.rec === rec) {
          if (raw) {
            raw = false;
            heard = 0;
            closeMic(recording);
            openMic(false, onChunk)
              .then(m => { if (recording?.rec === rec) Object.assign(recording, m); else closeMic(m); })
              .catch(err => {
                console.warn("Fallback mikrofon gagal:", err);
                if (recording?.rec === rec) stopRecording();
                const msg = "Koneksi mikrofon terputus saat merekam. Tekan Coba lagi untuk memulai sesi baru.";
                setEngineStatus(msg);
                showErrorBanner(msg, "Coba lagi", () => startRecording());
                toast(msg, { actionLabel: "Coba lagi", onAction: () => startRecording(), duration: 6000 });
              });
          } else if (heard < 2 * 16000 + x.length) {
            setEngineStatus("Suara mikrofon belum terdengar. Pastikan mikrofon tidak dibisukan.");
          }
        }
        recAudio.push(x.slice());
        worker.postMessage({ type: "audio", x }, [x.buffer]);
        if (langMode === "auto") autoStep(rec);
      };

      const { stream, ctx } = await openMic(true, onChunk);
      worker.postMessage({ type: "start", file: modelInfo.file, lang: modelInfo.code });
      recording = { stream, ctx, rec };

      recAccumulatedMs = 0;
      recLongWarned = false;
      recStartTime = Date.now();
      $("rec-timer").textContent = "00:00";
      recTimerHandle = setInterval(updateRecTimerDisplay, 400);

      await acquireWakeLock();
      haptic(14);

      $("rec-banner").classList.remove("hidden", "paused");
      $("rec-state-label").textContent = "Sedang merekam";
      $("btn-upload").classList.add("hidden");
      $("btn-pause").classList.remove("hidden", "is-paused");
      $("pause-icon-pause").classList.remove("hidden");
      $("pause-icon-resume").classList.add("hidden");
      $("pause-label").textContent = "Jeda";

      $("btn-mic").disabled = false;
      $("btn-mic").classList.add("recording");
      $("btn-mic").classList.remove("paused");
      $("mic-icon-start").classList.add("hidden");
      $("mic-icon-stop").classList.remove("hidden");
      $("mic-label").textContent = "Berhenti";

      setEngineStatus(langMode === "auto" ? "Mendengarkan… (deteksi bahasa otomatis)" : `Mendengarkan (${modelInfo.label})…`);
      renderTranscriptView();
    } catch (err) {
      console.warn("startRecording gagal:", stage, err);
      setBusy(false);
      if (stage === "model") {
        const offline = !navigator.onLine;
        const msg = offline
          ? `Paket ${modelInfo.label} belum tersimpan offline. Sambungkan internet untuk mengunduh paket offline terlebih dahulu.`
          : `Gagal memuat paket ${modelInfo.label}. Periksa koneksi internet lalu coba lagi.`;
        const retryLabel = offline ? "Unduh paket offline" : "Coba lagi";
        const retryFn = offline ? () => downloadOfflinePack() : () => startRecording();
        setEngineStatus(msg);
        showErrorBanner(msg, retryLabel, retryFn);
        toast(msg, { actionLabel: retryLabel, onAction: retryFn, duration: 6000 });
      } else {
        let msg = "Tidak dapat mengakses mikrofon. Pastikan mikrofon tidak dipakai aplikasi lain, lalu coba lagi.";
        if (err && (err.name === "NotAllowedError" || err.name === "PermissionDeniedError")) {
          msg = "Izin mikrofon ditolak. Aktifkan izin mikrofon di pengaturan browser, lalu tekan Coba lagi.";
        } else if (err && (err.name === "NotFoundError" || err.name === "DevicesNotFoundError")) {
          msg = "Mikrofon tidak ditemukan di perangkat ini.";
        }
        setEngineStatus(msg);
        showErrorBanner(msg, "Coba lagi", () => startRecording());
        toast(msg, { actionLabel: "Coba lagi", onAction: () => startRecording(), duration: 6000 });
      }
    }
  }

  function togglePauseRecording() {
    if (!recording) return;
    isPaused = !isPaused;
    haptic(10);

    if (isPaused) {
      recAccumulatedMs += Date.now() - recStartTime;
      updateRecTimerDisplay();
      resetLevelBars();
      $("rec-banner").classList.add("paused");
      $("rec-state-label").textContent = "Rekaman dijeda";
      $("btn-mic").classList.add("paused");
      $("btn-pause").classList.add("is-paused");
      $("pause-icon-pause").classList.add("hidden");
      $("pause-icon-resume").classList.remove("hidden");
      $("pause-label").textContent = "Lanjut";
      setEngineStatus("Rekaman dijeda. Tekan Lanjut untuk meneruskan.");
    } else {
      recStartTime = Date.now();
      $("rec-banner").classList.remove("paused");
      $("rec-state-label").textContent = "Sedang merekam";
      $("btn-mic").classList.remove("paused");
      $("btn-pause").classList.remove("is-paused");
      $("pause-icon-pause").classList.remove("hidden");
      $("pause-icon-resume").classList.add("hidden");
      $("pause-label").textContent = "Jeda";
      const label = LANG_MODELS[recording.rec?.lang || "id"]?.label || "Bahasa Indonesia";
      setEngineStatus(`Melanjutkan rekaman (${label})…`);
    }
  }

  function autoStep(rec) {
    if (rec.busy || rec.done || rec.step >= LID_AT.length) return;
    const [sec, minP] = LID_AT[rec.step];
    const n = recAudio.reduce((a, c) => a + c.length, 0);
    if (n < sec * 16000) return;
    rec.busy = true;
    const x = new Float32Array(n);
    let k = 0;
    for (const c of recAudio) { x.set(c, k); k += c.length; }
    lidVerdict(x, sec, minP).then(r => {
      rec.busy = false;
      if (r !== undefined) rec.step++;
      if (!r || !r.sure) return;
      if (r.lang === rec.lang) {
        rec.confirmed = true;
        if (recording?.rec === rec) {
          setEngineStatus(`Mendengarkan (${LANG_MODELS[r.lang].label} terdeteksi)…`);
        }
        return;
      }
      if (rec.confirmed && r.p < 0.8) return;
      rec.confirmed = true;
      switchLiveLang(rec, r.lang);
    });
  }

  async function finalAutoCheck(rec) {
    if (rec.confirmed || !recAudio.length) return;
    const n = recAudio.reduce((a, c) => a + c.length, 0);
    const x = new Float32Array(n);
    let k = 0;
    for (const c of recAudio) { x.set(c, k); k += c.length; }
    const sec = speechOnly(x).length / 16000;
    if (sec < 0.5 || sec > 30) return;
    const r = await lidVerdict(x, sec, 0.6);
    if (!r) return;
    if (r.sure && r.lang !== rec.lang) {
      switchLiveLang(rec, r.lang);
    } else if (!r.sure && r.supported && r.p >= LID_MOVE && r.lang !== rec.lang) {
      switchLiveLang(rec, r.lang);
    }
  }

  async function switchLiveLang(rec, newLang) {
    const info = LANG_MODELS[newLang];
    if (!info) return;
    await ensureModelLoaded(newLang);
    if ((recording && recording.rec !== rec) || fileMode || rec.cleared || (rec.done && paras[paras.length - 1] !== rec.para)) return;
    rec.lang = newLang;
    rec.file = info.file;
    const live = recording?.rec === rec;
    worker.postMessage({
      type: "replay",
      file: info.file,
      lang: info.code,
      chunks: recAudio.map(c => c.slice()),
      finish: !live
    });
    setEngineStatus(live ? `Mendengarkan (${info.label} terdeteksi)…` : `Selesai (${info.label}).`);
  }

  function stopRecording() {
    if (!recording) return;
    const r = recording;
    recording = null;
    isPaused = false;
    if (r.rec) r.rec.done = true;
    closeMic(r);
    clearInterval(recTimerHandle);
    releaseWakeLock();
    resetLevelBars();
    haptic([10, 30, 10]);

    if (langMode === "auto" && r.rec && !r.rec.cleared) {
      finalAutoCheck(r.rec);
    }
    worker.postMessage({ type: "stop" });

    $("rec-banner").classList.add("hidden");
    $("rec-banner").classList.remove("paused");
    $("btn-pause").classList.add("hidden");
    $("btn-upload").classList.remove("hidden");

    $("btn-mic").classList.remove("recording", "paused");
    $("mic-icon-start").classList.remove("hidden");
    $("mic-icon-stop").classList.add("hidden");
    $("mic-label").textContent = "Rekam";
    setBusy(false);
    setEngineStatus("Rekaman selesai dan teks otomatis dirapikan.");

    const pi = r.rec ? paras.indexOf(r.rec.para) : -1;
    if (recAudio.length && pi >= 0) {
      paraSrc[pi] = URL.createObjectURL(encodeWav(recAudio));
      const pl = $("audio-player");
      pl.src = paraSrc[pi];
      pl.dataset.p = String(pi);
      pl.playbackRate = SPEED_STEPS[playbackSpeedIdx];
      $("audio-wrap").classList.remove("hidden");
      $("btn-save-audio").classList.remove("hidden");
      renderTranscriptView();
    }
  }

  function encodeWav(chunks) {
    const n = chunks.reduce((a, c) => a + c.length, 0);
    const b = new DataView(new ArrayBuffer(44 + 2 * n));
    const putStr = (o, t) => [...t].forEach((ch, i) => b.setUint8(o + i, ch.charCodeAt(0)));
    putStr(0, "RIFF");
    b.setUint32(4, 36 + 2 * n, true);
    putStr(8, "WAVEfmt ");
    b.setUint32(16, 16, true);
    b.setUint16(20, 1, true);
    b.setUint16(22, 1, true);
    b.setUint32(24, 16000, true);
    b.setUint32(28, 32000, true);
    b.setUint16(32, 2, true);
    b.setUint16(34, 16, true);
    putStr(36, "data");
    b.setUint32(40, 2 * n, true);
    let o = 44;
    for (const c of chunks) {
      for (const v of c) {
        b.setInt16(o, Math.max(-1, Math.min(1, v)) * 32767, true);
        o += 2;
      }
    }
    return new Blob([b], { type: "audio/wav" });
  }

  // ---------- File / Voice Note Transcription ----------
  async function transcribeFile(file) {
    if (!engineReady) {
      toast("Mesin suara masih disiapkan, tunggu sebentar…");
      return;
    }
    if (recording) stopRecording();
    switchTab("record");
    clearWorkspace(false);
    clearErrorBanner();
    fileMode = true;
    lastAudioFile = file;
    setCategory("Voice Note");
    $("note-title").value = file.name.replace(/\.[^.]+$/, "");

    const pl = $("audio-player");
    pl.src = URL.createObjectURL(file);
    pl.dataset.p = "0";
    pl.playbackRate = SPEED_STEPS[playbackSpeedIdx];
    paraSrc[0] = pl.src;
    $("audio-wrap").classList.remove("hidden");

    setBusy(true);
    let stage = "decode";
    try {
      setEngineStatus(`Membaca file ${file.name}…`);
      const tmp = new AudioContext();
      let dec;
      try {
        dec = await tmp.decodeAudioData(await file.arrayBuffer());
      } finally {
        tmp.close().catch(() => {});
      }

      const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(dec.duration * 16000)), 16000);
      const src = off.createBufferSource();
      src.buffer = dec;
      src.connect(off.destination);
      src.start();
      const pcm = (await off.startRendering()).getChannelData(0).slice();

      let targetLang = langMode === "auto" ? "id" : langMode;
      if (langMode === "auto") {
        setEngineStatus("Mendeteksi bahasa voice note…");
        const spSec = speechOnly(pcm).length / 16000;
        let detected = null;
        for (const [sec, minP] of [[Math.min(30, spSec), 0.6], ...[...LID_AT].reverse()]) {
          if (sec < 0.5) continue;
          const r = await lidVerdict(pcm, sec, minP);
          if (r?.sure) { detected = r.lang; break; }
          if (!detected && r?.supported && r.p >= LID_MOVE) detected = r.lang;
        }
        targetLang = detected || "id";
      }

      stage = "model";
      const info = LANG_MODELS[targetLang];
      await ensureModelLoaded(targetLang);
      setEngineStatus(`Mentranskrip (${info.label})…`);
      worker.postMessage({ type: "file", file: info.file, x: pcm, lang: info.code }, [pcm.buffer]);
    } catch (err) {
      console.warn("transcribeFile gagal:", stage, err);
      setBusy(false);
      if (stage === "model") {
        const offline = !navigator.onLine;
        const msg = offline
          ? "Paket bahasa belum tersimpan offline sehingga voice note belum bisa ditranskrip. Sambungkan internet lalu unduh paket offline."
          : "Gagal memuat paket bahasa untuk mentranskrip voice note. Periksa koneksi lalu coba lagi.";
        const retryLabel = offline ? "Unduh paket offline" : "Coba lagi";
        const retryFn = offline ? () => downloadOfflinePack() : () => transcribeFile(file);
        setEngineStatus(msg);
        showErrorBanner(msg, retryLabel, retryFn);
        toast(msg, { actionLabel: retryLabel, onAction: retryFn, duration: 6000 });
      } else {
        $("audio-wrap").classList.add("hidden");
        const msg = "File audio ini tidak dapat dibaca browser. Pastikan file tidak rusak atau coba pilih file audio lain (.ogg, .m4a, .mp3, .wav).";
        setEngineStatus(msg);
        showErrorBanner(msg, "Pilih file lain", () => $("file-input").click());
        toast("File audio tidak bisa dibaca.", {
          actionLabel: "Pilih file lain",
          onAction: () => $("file-input").click(),
          duration: 6000
        });
      }
    }
  }

  // ---------- Android Web Share Target Receiver ----------
  async function consumePendingSharedAudio() {
    const params = new URLSearchParams(location.search);
    if (params.get("shared") !== "1" || !("caches" in window)) return;
    history.replaceState({}, "", "./");
    try {
      const cache = await caches.open(SHARE_CACHE);
      const res = await cache.match("./shared-audio-payload");
      if (!res) {
        const msg = "Voice note yang dibagikan tidak ditemukan. Silakan pilih file secara manual lewat tombol Voice Note.";
        showErrorBanner(msg, "Pilih file", () => $("file-input").click());
        toast(msg, { actionLabel: "Pilih file", onAction: () => $("file-input").click(), duration: 6000 });
        return;
      }
      const filename = decodeURIComponent(res.headers.get("X-Shared-Filename") || "voice-note.ogg");
      const type = res.headers.get("Content-Type") || "audio/ogg";
      const blob = await res.blob();
      await cache.delete("./shared-audio-payload");
      const sharedFile = new File([blob], filename, { type });
      toast("Voice note diterima! Memulai transkrip…");
      transcribeFile(sharedFile);
    } catch (err) {
      console.warn("Gagal membaca file Share:", err);
      const msg = "Voice note dari aplikasi lain gagal dibuka. Anda tetap bisa memilih file secara manual.";
      showErrorBanner(msg, "Pilih file", () => $("file-input").click());
      toast(msg, { actionLabel: "Pilih file", onAction: () => $("file-input").click(), duration: 6000 });
    }
  }

  // ---------- Local Notes History (Pin, Sort, Undo Delete, JSON Backup/Restore) ----------
  function loadNotes() {
    try {
      const parsed = JSON.parse(localStorage.getItem(NOTES_KEY) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function persistNotes(notes) {
    try {
      localStorage.setItem(NOTES_KEY, JSON.stringify(notes));
      updateNavHistoryBadge(notes.length);
      return true;
    } catch {
      const msg = "Memori penyimpanan browser penuh sehingga catatan gagal disimpan. Cadangkan ke JSON lalu hapus catatan lama di Riwayat.";
      showErrorBanner(msg, "Cadangkan JSON", () => exportAllBackup("json"));
      toast("Memori penyimpanan penuh. Cadangkan lalu hapus catatan lama.", {
        actionLabel: "Cadangkan",
        onAction: () => exportAllBackup("json"),
        duration: 6500
      });
      return false;
    }
  }

  function updateNavHistoryBadge(count) {
    const el = $("nav-history-count");
    if (!el) return;
    if (count > 0) {
      el.textContent = count > 99 ? "99+" : String(count);
      el.classList.remove("hidden");
    } else {
      el.classList.add("hidden");
    }
  }

  function saveCurrentNote(silent = false) {
    const text = getActiveText();
    if (!text) return;
    const notes = loadNotes();
    const now = Date.now();
    const titleInput = $("note-title").value.trim();
    const autoTitle = text.split("\n")[0].slice(0, 56).trim() || `Catatan ${formatIndonesianDateTime(new Date(now))}`;
    const title = titleInput || autoTitle;

    if (currentNoteId) {
      const idx = notes.findIndex(n => n.id === currentNoteId);
      if (idx >= 0) {
        notes[idx] = { ...notes[idx], title, text, category: activeCategory, updatedAt: now };
        if (!persistNotes(notes)) return;
        renderHistory();
        if (!silent) {
          haptic(10);
          toast("Perubahan catatan disimpan.");
        }
        return;
      }
    }

    const newNote = {
      id: "n_" + now + "_" + Math.random().toString(36).slice(2, 6),
      title,
      text,
      category: activeCategory,
      pinned: false,
      createdAt: now,
      updatedAt: now
    };
    notes.unshift(newNote);
    if (!persistNotes(notes)) return;
    currentNoteId = newNote.id;
    renderHistory();
    if (!silent) {
      haptic(12);
      toast("Catatan tersimpan di Riwayat.");
    }
  }

  function togglePinNote(id) {
    const notes = loadNotes();
    const idx = notes.findIndex(n => n.id === id);
    if (idx < 0) return;
    notes[idx].pinned = !notes[idx].pinned;
    if (!persistNotes(notes)) return;
    renderHistory();
    haptic(8);
    toast(notes[idx].pinned ? "Catatan disematkan di atas." : "Sematkan dilepas.");
  }

  function deleteNoteWithUndo(id) {
    const notes = loadNotes();
    const idx = notes.findIndex(n => n.id === id);
    if (idx < 0) return;
    const removed = notes[idx];
    const remaining = notes.filter(n => n.id !== id);
    if (!persistNotes(remaining)) return;
    if (currentNoteId === id) currentNoteId = null;
    renderHistory();
    haptic(10);

    toast("Catatan dihapus.", {
      actionLabel: "Urungkan",
      onAction: () => {
        const cur = loadNotes();
        if (!cur.some(n => n.id === removed.id)) {
          cur.splice(Math.min(idx, cur.length), 0, removed);
          if (!persistNotes(cur)) return;
          renderHistory();
        }
        toast("Catatan dikembalikan.");
      }
    });
  }

  function openNoteInEditor(note) {
    clearWorkspace(false);
    currentNoteId = note.id;
    setCategory(note.category || "Catatan");
    $("note-title").value = note.title || "";
    rawTextSnapshot = note.text || "";
    $("transcript-editor").value = note.text || "";
    editMode = true;
    renderTranscriptView();
    switchTab("record");
    toast("Catatan dibuka untuk dibaca atau diedit.");
  }

  function renderHistory() {
    const notes = loadNotes();
    updateNavHistoryBadge(notes.length);

    const q = ($("history-search").value || "").trim().toLowerCase();
    $("btn-clear-search").classList.toggle("hidden", !q);

    const filtered = notes.filter(n => {
      const catOk = historyFilter === "Semua" || n.category === historyFilter;
      const qOk = !q || (n.title || "").toLowerCase().includes(q) || (n.text || "").toLowerCase().includes(q);
      return catOk && qOk;
    });

    filtered.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      const ta = a.updatedAt || a.createdAt || 0;
      const tb = b.updatedAt || b.createdAt || 0;
      if (historySort === "oldest") return ta - tb;
      if (historySort === "title") return (a.title || "").localeCompare(b.title || "", "id");
      return tb - ta;
    });

    $("history-count").textContent = `${filtered.length} dari ${notes.length} catatan tersimpan lokal`;
    const listEl = $("history-list");

    if (!filtered.length) {
      listEl.innerHTML = `
        <div class="empty-state">
          <p class="empty-state-title">${notes.length ? "Tidak ada catatan yang cocok" : "Belum ada catatan tersimpan"}</p>
          <p class="empty-state-sub">${notes.length ? "Coba ubah kata kunci pencarian atau kategori filter." : "Rekam suara atau pilih voice note di tab Rekam untuk mulai menyimpan."}</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = filtered.map(n => `
      <article class="note-card${n.pinned ? " pinned" : ""}" data-id="${esc(n.id)}">
        <div class="note-top">
          <h3 class="note-title">
            <button class="note-title-btn" type="button" data-act="open" data-id="${esc(n.id)}">${n.pinned ? "★ " : ""}${esc(n.title || "Tanpa judul")}</button>
          </h3>
          <span class="note-meta-cat">${esc(n.category || "Catatan")}</span>
        </div>
        <p class="note-preview">${esc(n.text || "")}</p>
        <div class="note-meta">
          <span class="tabular">${esc(formatIndonesianDateTime(new Date(n.updatedAt || n.createdAt)))}</span>
          <div class="note-actions">
            <button class="note-act-btn${n.pinned ? " active" : ""}" type="button" data-act="pin" data-id="${esc(n.id)}" aria-label="${n.pinned ? "Lepas sematkan" : "Sematkan catatan"}">${n.pinned ? "Disematkan" : "Sematkan"}</button>
            <button class="note-act-btn" type="button" data-act="copy" data-id="${esc(n.id)}">Salin</button>
            <button class="note-act-btn danger" type="button" data-act="del" data-id="${esc(n.id)}">Hapus</button>
          </div>
        </div>
      </article>
    `).join("");
  }

  // ---------- Export, Backup JSON & Share ----------
  function downloadTextFile(filename, content, mime = "text/plain;charset=utf-8") {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportSingleNote(ext) {
    const text = getActiveText();
    if (!text) return;
    const title = ($("note-title").value || "catatan-suara").trim();
    const safeName = title.toLowerCase().replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "catatan-suara";
    const body = ext === "md" ? `# ${title}\n\n${text}\n` : `${title}\n\n${text}\n`;
    downloadTextFile(`${safeName}.${ext}`, body);
    haptic(8);
    toast(`File ${safeName}.${ext} diunduh.`);
  }

  function exportAllBackup(ext) {
    const notes = loadNotes();
    if (!notes.length) {
      toast("Belum ada catatan untuk dicadangkan.");
      return;
    }
    const stamp = new Date().toISOString().slice(0, 10);
    if (ext === "json") {
      const payload = JSON.stringify({ app: "catat-suara", version: 1, exportedAt: new Date().toISOString(), notes }, null, 2);
      downloadTextFile(`cadangan-catat-suara-${stamp}.json`, payload, "application/json;charset=utf-8");
      haptic(10);
      toast(`Cadangan JSON (${notes.length} catatan) diunduh.`);
      return;
    }
    const content = notes.map(n => {
      const dt = formatIndonesianDateTime(new Date(n.updatedAt || n.createdAt));
      return ext === "md"
        ? `## ${n.title}\n*Kategori: ${n.category} · ${dt}*\n\n${n.text}\n`
        : `${n.title}\n[${n.category} · ${dt}]\n${n.text}\n`;
    }).join("\n========================================\n\n");
    downloadTextFile(`cadangan-catat-suara-${stamp}.${ext}`, content);
    haptic(10);
    toast(`Cadangan ${notes.length} catatan (.${ext}) diunduh.`);
  }

  async function importJsonBackup(file) {
    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw);
      const incoming = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.notes) ? parsed.notes : null);
      if (!incoming) throw new Error("Format berkas cadangan tidak dikenali.");

      const existing = loadNotes();
      const byId = new Map(existing.map(n => [n.id, n]));
      let added = 0;

      for (const item of incoming) {
        if (!item || typeof item.text !== "string" || !item.text.trim()) continue;
        const id = typeof item.id === "string" && item.id ? item.id : ("n_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6));
        const normalized = {
          id,
          title: String(item.title || item.text.split("\n")[0].slice(0, 56) || "Catatan"),
          text: item.text,
          category: ["Catatan", "Voice Note", "Rapat", "To-Do"].includes(item.category) ? item.category : "Catatan",
          pinned: Boolean(item.pinned),
          createdAt: Number(item.createdAt) || Date.now(),
          updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now()
        };
        const prev = byId.get(id);
        if (!prev) {
          byId.set(id, normalized);
          added++;
        } else if (normalized.updatedAt > (prev.updatedAt || 0)) {
          byId.set(id, normalized);
        }
      }

      const merged = [...byId.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      if (!persistNotes(merged)) return;
      renderHistory();
      haptic([10, 30, 12]);
      toast(added > 0 ? `${added} catatan baru berhasil dipulihkan.` : "Semua catatan dari cadangan sudah ada.");
    } catch (err) {
      console.warn("importJsonBackup gagal:", err);
      toast("File cadangan tidak bisa dibaca. Pastikan memilih file .json dari Catat Suara.", {
        actionLabel: "Pilih file lain",
        onAction: () => $("import-json-input").click(),
        duration: 6000
      });
    }
  }

  let copyResetTimer = null;
  async function copyText(text, morphMainBtn = false) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    haptic(10);

    if (morphMainBtn) {
      const btn = $("btn-copy");
      btn.classList.add("copied");
      $("copy-icon-default").classList.add("hidden");
      $("copy-icon-done").classList.remove("hidden");
      $("copy-btn-label").textContent = "Tersalin!";
      clearTimeout(copyResetTimer);
      copyResetTimer = setTimeout(() => {
        btn.classList.remove("copied");
        $("copy-icon-default").classList.remove("hidden");
        $("copy-icon-done").classList.add("hidden");
        $("copy-btn-label").textContent = "Salin teks";
      }, 1700);
    }
    toast("Teks disalin ke clipboard!");
  }

  async function shareToOtherApp() {
    const text = getActiveText();
    if (!text) return;
    const title = $("note-title").value.trim() || "Catatan Suara";
    if (navigator.share) {
      try {
        await navigator.share({ title, text });
        return;
      } catch (err) {
        if (err && err.name === "AbortError") return;
      }
    }
    await copyText(text, true);
    toast("Teks disalin. Silakan tempel di aplikasi tujuan.");
  }

  // ---------- UI Navigation & Bindings ----------
  function switchTab(name) {
    document.querySelectorAll(".tab-panel").forEach(p => p.classList.remove("active"));
    $("tab-" + name).classList.add("active");
    document.querySelectorAll(".nav-btn").forEach(b => {
      const active = b.dataset.tab === name;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", String(active));
    });
    $("record-dock").classList.toggle("hidden", name !== "record");
    if (name === "history") renderHistory();
    if (name === "settings") inspectOfflinePack();
  }

  function setCategory(cat) {
    activeCategory = cat;
    document.querySelectorAll("#category-chips .option-btn").forEach(c => {
      const active = c.dataset.cat === cat;
      c.classList.toggle("active", active);
      c.setAttribute("aria-checked", String(active));
    });
  }

  function updateFormatChips() {
    document.querySelectorAll("#format-chips .option-btn").forEach(c => {
      const active = c.dataset.fmt === activeFormat;
      c.classList.toggle("active", active);
      c.setAttribute("aria-checked", String(active));
    });
  }

  function bindEvents() {
    // Header actions
    $("theme-toggle").onclick = toggleHeaderTheme;
    $("btn-header-guide").onclick = () => {
      switchTab("record");
      const guide = $("home-guide");
      if (!guide) return;
      guide.open = !guide.open;
      try { localStorage.setItem(GUIDE_OPEN_KEY, guide.open ? "1" : "0"); } catch {}
      if (guide.open) {
        guide.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
      haptic(6);
    };
    const homeGuideEl = $("home-guide");
    if (homeGuideEl) {
      homeGuideEl.addEventListener("toggle", () => {
        try { localStorage.setItem(GUIDE_OPEN_KEY, homeGuideEl.open ? "1" : "0"); } catch {}
      });
    }
    $("offline-pill").onclick = () => {
      const isReady = $("offline-pill").classList.contains("ready");
      if (isReady) {
        switchTab("settings");
      } else {
        switchTab("record");
        $("setup-card").scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    };

    // Theme 3-state segmented control in Settings
    document.querySelectorAll("#theme-segmented .seg-btn").forEach(btn => {
      btn.onclick = () => {
        setThemePreference(btn.dataset.themeOpt);
        haptic(8);
      };
    });

    if (colorSchemeMQ) {
      colorSchemeMQ.addEventListener("change", syncThemeUI);
    }
    window.addEventListener("storage", ev => {
      if (ev.key === THEME_KEY) syncThemeUI();
      if (ev.key === FONTSIZE_KEY) initFontSize();
      if (ev.key === NOTES_KEY) renderHistory();
    });

    // Font size steppers (workspace & settings)
    document.querySelectorAll(".fs-btn").forEach(btn => {
      btn.onclick = () => {
        applyFontSize(btn.dataset.fs);
        haptic(6);
      };
    });
    document.querySelectorAll("#fontsize-segmented .seg-btn").forEach(btn => {
      btn.onclick = () => {
        applyFontSize(btn.dataset.fsOpt);
        haptic(8);
      };
    });

    // Haptic toggle
    $("toggle-haptic").onchange = () => {
      hapticEnabled = $("toggle-haptic").checked;
      try { localStorage.setItem(HAPTIC_KEY, hapticEnabled ? "1" : "0"); } catch {}
      if (hapticEnabled) haptic(12);
    };

    // Toast & inline error retry buttons
    $("toast-close").onclick = hideToast;
    $("toast-action").onclick = () => {
      const fn = toastActionHandler;
      hideToast();
      if (fn) fn();
    };
    $("btn-engine-retry").onclick = () => {
      const fn = errorRetryHandler;
      clearErrorBanner();
      if (fn) fn();
    };

    // Bottom navigation
    document.querySelectorAll(".nav-btn").forEach(btn => {
      btn.onclick = () => {
        haptic(6);
        switchTab(btn.dataset.tab);
      };
    });

    // Language sliding segmented selector
    const hints = {
      id: "Cocok untuk campur Inggris",
      en: "Optimal untuk full Bahasa Inggris",
      auto: "Otomatis pilih Indonesia / Inggris"
    };
    const langSeg = $("lang-segmented");
    langSeg.querySelectorAll(".seg-btn").forEach(btn => {
      btn.onclick = () => {
        langMode = btn.dataset.lang;
        langSeg.style.setProperty("--seg-index", btn.dataset.index || "0");
        langSeg.querySelectorAll(".seg-btn").forEach(b => {
          const active = b === btn;
          b.classList.toggle("active", active);
          b.setAttribute("aria-checked", String(active));
        });
        $("lang-hint").textContent = hints[langMode];
        haptic(6);
      };
    });

    // Category selector
    document.querySelectorAll("#category-chips .option-btn").forEach(btn => {
      btn.onclick = () => {
        setCategory(btn.dataset.cat);
        haptic(6);
      };
    });

    // Format 1-click chips
    document.querySelectorAll("#format-chips .option-btn").forEach(btn => {
      btn.onclick = () => {
        const base = paras.some(p => p.length)
          ? buildPlainTextFromParas(showTimestamps)
          : (rawTextSnapshot || $("transcript-editor").value);
        if (!base.trim()) {
          toast("Rekam atau pilih voice note terlebih dahulu.");
          return;
        }
        if (!rawTextSnapshot) rawTextSnapshot = base;
        activeFormat = btn.dataset.fmt;
        updateFormatChips();
        $("transcript-editor").value = applyQuickFormat(base, activeFormat);
        if (activeFormat === "meeting") setCategory("Rapat");
        if (activeFormat === "todo") setCategory("To-Do");
        haptic(8);
        renderTranscriptView();
      };
    });

    // Timestamp switch
    $("toggle-timestamp").onchange = () => {
      showTimestamps = $("toggle-timestamp").checked;
      if (paras.some(p => p.length)) {
        rawTextSnapshot = buildPlainTextFromParas(showTimestamps);
        $("transcript-editor").value = applyQuickFormat(rawTextSnapshot, activeFormat);
      }
      haptic(6);
      renderTranscriptView();
    };

    // Smart text cleanup button
    $("btn-cleanup").onclick = () => {
      const before = getActiveText();
      if (!before) return;
      const after = tidyIndonesianText(before);
      if (after === before) {
        toast("Teks sudah rapi.");
        return;
      }
      rawTextSnapshot = after;
      $("transcript-editor").value = after;
      editMode = true;
      renderTranscriptView();
      scheduleAutoSave();
      haptic(10);
      toast("Huruf kapital dan spasi dirapikan.", {
        actionLabel: "Urungkan",
        onAction: () => {
          rawTextSnapshot = before;
          $("transcript-editor").value = before;
          renderTranscriptView();
          scheduleAutoSave();
          toast("Perapihan dibatalkan.");
        }
      });
    };

    // Find & Replace controls
    function setFindStatus(msg, isError = false) {
      const el = $("find-status");
      if (!el) return;
      if (!msg) {
        el.textContent = "";
        el.classList.add("hidden");
        el.classList.remove("is-error");
        return;
      }
      el.textContent = msg;
      el.classList.remove("hidden");
      el.classList.toggle("is-error", isError);
    }

    function updateFindMatchStatus() {
      const findVal = $("find-input").value;
      if (!findVal) {
        setFindStatus("");
        return;
      }
      const text = $("transcript-editor").value || getActiveText();
      const re = new RegExp(escapeRegex(findVal), "gi");
      const matches = text.match(re);
      if (matches && matches.length) {
        setFindStatus(`Ditemukan ${matches.length} kecocokan di catatan.`);
      } else {
        setFindStatus(`Kata "${findVal}" tidak ditemukan.`, true);
      }
    }

    function closeFindBar(restoreFocus = true) {
      $("find-bar").classList.add("hidden");
      $("btn-find-toggle").classList.remove("active");
      setFindStatus("");
      if (restoreFocus && !$("btn-find-toggle").classList.contains("hidden")) {
        $("btn-find-toggle").focus();
      }
    }

    $("btn-find-toggle").onclick = () => {
      const bar = $("find-bar");
      const opening = bar.classList.contains("hidden");
      if (!opening) {
        closeFindBar(false);
        return;
      }
      bar.classList.remove("hidden");
      $("btn-find-toggle").classList.add("active");
      if (!editMode) {
        $("transcript-editor").value = getActiveText();
        editMode = true;
        renderTranscriptView();
      }
      updateFindMatchStatus();
      $("find-input").focus();
    };

    $("btn-find-close").onclick = () => closeFindBar(true);
    $("find-input").addEventListener("input", updateFindMatchStatus);

    $("find-bar").addEventListener("submit", ev => {
      ev.preventDefault();
      const findVal = $("find-input").value;
      const replaceVal = $("replace-input").value;
      if (!findVal) {
        setFindStatus("Ketik kata yang ingin dicari terlebih dahulu.", true);
        $("find-input").focus();
        return;
      }
      const before = $("transcript-editor").value || getActiveText();
      const re = new RegExp(escapeRegex(findVal), "gi");
      const matches = before.match(re);
      if (!matches || !matches.length) {
        setFindStatus(`Kata "${findVal}" tidak ditemukan di catatan.`, true);
        $("find-input").focus();
        return;
      }
      const after = before.replace(re, replaceVal);
      rawTextSnapshot = after;
      $("transcript-editor").value = after;
      editMode = true;
      renderTranscriptView();
      scheduleAutoSave();
      setFindStatus(`${matches.length} kemunculan berhasil diganti.`);
      haptic(10);
      toast(`${matches.length} kemunculan diganti.`, {
        actionLabel: "Urungkan",
        onAction: () => {
          rawTextSnapshot = before;
          $("transcript-editor").value = before;
          renderTranscriptView();
          scheduleAutoSave();
          updateFindMatchStatus();
          toast("Penggantian kata dibatalkan.");
        }
      });
    });

    // Edit toggle
    $("btn-toggle-edit").onclick = () => {
      if (!editMode) {
        if (!$("transcript-editor").value.trim()) {
          $("transcript-editor").value = getActiveText();
        }
        editMode = true;
      } else {
        rawTextSnapshot = $("transcript-editor").value;
        editMode = false;
      }
      haptic(6);
      renderTranscriptView();
    };

    $("transcript-editor").addEventListener("input", () => {
      rawTextSnapshot = $("transcript-editor").value;
      updateActionButtons();
      if (!$("find-bar").classList.contains("hidden")) updateFindMatchStatus();
      scheduleAutoSave();
    });

    $("note-title").addEventListener("input", () => {
      scheduleAutoSave();
    });

    // Click word to jump audio
    $("transcript-live").addEventListener("click", ev => {
      const w = ev.target.closest(".w.click");
      if (!w) return;
      const pl = $("audio-player");
      const t = +w.dataset.t;
      if (pl.dataset.p !== w.dataset.p) {
        pl.src = paraSrc[+w.dataset.p];
        pl.dataset.p = w.dataset.p;
        pl.playbackRate = SPEED_STEPS[playbackSpeedIdx];
        $("audio-wrap").classList.remove("hidden");
        pl.addEventListener("loadedmetadata", () => { pl.currentTime = t; pl.play(); }, { once: true });
      } else {
        pl.currentTime = t;
        pl.play();
      }
    });

    $("audio-player").addEventListener("timeupdate", () => {
      const pl = $("audio-player");
      const t = pl.currentTime;
      let cur = null;
      document.querySelectorAll(".w.click").forEach(w => {
        w.classList.remove("now");
        if (w.dataset.p === pl.dataset.p && +w.dataset.t <= t) cur = w;
      });
      if (cur) cur.classList.add("now");
    });

    // Audio helper controls (-5s, speed, +5s)
    $("btn-audio-back").onclick = () => {
      const pl = $("audio-player");
      pl.currentTime = Math.max(0, (pl.currentTime || 0) - 5);
    };
    $("btn-audio-fwd").onclick = () => {
      const pl = $("audio-player");
      const dur = Number.isFinite(pl.duration) ? pl.duration : (pl.currentTime || 0) + 5;
      pl.currentTime = Math.min(dur, (pl.currentTime || 0) + 5);
    };
    $("btn-audio-speed").onclick = () => {
      playbackSpeedIdx = (playbackSpeedIdx + 1) % SPEED_STEPS.length;
      const rate = SPEED_STEPS[playbackSpeedIdx];
      $("audio-player").playbackRate = rate;
      $("btn-audio-speed").textContent = `${String(rate).replace(".", ",")}× Kecepatan`;
      haptic(6);
    };

    // Main record, pause & upload buttons
    $("btn-mic").onclick = () => (recording ? stopRecording() : startRecording());
    $("btn-pause").onclick = togglePauseRecording;
    $("btn-upload").onclick = () => $("file-input").click();
    $("file-input").onchange = () => {
      const f = $("file-input").files[0];
      if (f) transcribeFile(f);
      $("file-input").value = "";
    };
    $("btn-clear").onclick = () => clearWorkspace(true);

    // Share & export actions
    $("btn-copy").onclick = () => copyText(getActiveText(), true);
    $("btn-share").onclick = shareToOtherApp;
    $("btn-wa").onclick = () => {
      const text = getActiveText();
      if (text) window.open("https://wa.me/?text=" + encodeURIComponent(text), "_blank", "noopener");
    };
    $("btn-tg").onclick = () => {
      const text = getActiveText();
      if (text) window.open("https://t.me/share/url?url=&text=" + encodeURIComponent(text), "_blank", "noopener");
    };
    $("btn-save-note").onclick = () => saveCurrentNote(false);
    $("btn-export-txt").onclick = () => exportSingleNote("txt");
    $("btn-export-md").onclick = () => exportSingleNote("md");
    $("btn-save-audio").onclick = () => {
      if (!recAudio.length) return;
      const d = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(encodeWav(recAudio));
      a.download = `catat-suara-${d}.wav`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      haptic(8);
      toast("Audio .wav diunduh.");
    };

    // Offline pack buttons
    $("btn-download-all").onclick = downloadOfflinePack;
    $("btn-redownload").onclick = () => {
      switchTab("record");
      downloadOfflinePack();
    };
    $("btn-clear-models").onclick = async () => {
      const ok = await askConfirm({
        title: "Hapus cache model offline?",
        desc: "Paket bahasa (~71 MB) akan dihapus dari memori browser. Anda perlu mengunduhnya kembali saat online untuk memakai Mode Pesawat.",
        okLabel: "Hapus cache",
        danger: true
      });
      if (!ok) return;
      if ("caches" in window) await caches.delete(MODEL_CACHE);
      await inspectOfflinePack();
      toast("Cache model offline dihapus.");
    };

    // History search, filter, sort, list actions, backup & restore
    $("history-search").oninput = renderHistory;
    $("btn-clear-search").onclick = () => {
      $("history-search").value = "";
      renderHistory();
      $("history-search").focus();
    };
    $("history-sort").onchange = () => {
      historySort = $("history-sort").value;
      renderHistory();
    };
    document.querySelectorAll("#history-filter-chips .filter-pill").forEach(pill => {
      pill.onclick = () => {
        historyFilter = pill.dataset.filter;
        document.querySelectorAll("#history-filter-chips .filter-pill").forEach(p => {
          const active = p === pill;
          p.classList.toggle("active", active);
          p.setAttribute("aria-checked", String(active));
        });
        haptic(6);
        renderHistory();
      };
    });

    $("history-list").addEventListener("click", ev => {
      const actBtn = ev.target.closest("button[data-act]");
      if (actBtn) {
        ev.stopPropagation();
        const id = actBtn.dataset.id;
        const note = loadNotes().find(n => n.id === id);
        if (actBtn.dataset.act === "open" && note) openNoteInEditor(note);
        if (actBtn.dataset.act === "pin") togglePinNote(id);
        if (actBtn.dataset.act === "copy" && note) copyText(note.text, false);
        if (actBtn.dataset.act === "del") deleteNoteWithUndo(id);
        return;
      }
      const card = ev.target.closest(".note-card");
      if (card) {
        const note = loadNotes().find(n => n.id === card.dataset.id);
        if (note) openNoteInEditor(note);
      }
    });

    // Keyboard arrow navigation for radiogroup & tablist controls
    document.querySelectorAll('[role="radiogroup"], [role="tablist"]').forEach(group => {
      group.addEventListener("keydown", ev => {
        if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"].includes(ev.key)) return;
        const items = [...group.querySelectorAll('[role="radio"], [role="tab"]')].filter(el => !el.disabled);
        const curIdx = items.indexOf(document.activeElement);
        if (curIdx < 0 || !items.length) return;
        ev.preventDefault();
        let nextIdx = curIdx;
        if (ev.key === "ArrowRight" || ev.key === "ArrowDown") nextIdx = (curIdx + 1) % items.length;
        else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") nextIdx = (curIdx - 1 + items.length) % items.length;
        else if (ev.key === "Home") nextIdx = 0;
        else if (ev.key === "End") nextIdx = items.length - 1;
        items[nextIdx].focus();
        items[nextIdx].click();
      });
    });

    $("btn-backup-txt").onclick = () => exportAllBackup("txt");
    $("btn-backup-md").onclick = () => exportAllBackup("md");
    $("btn-backup-json").onclick = () => exportAllBackup("json");
    $("btn-import-json").onclick = () => $("import-json-input").click();
    $("import-json-input").onchange = () => {
      const f = $("import-json-input").files[0];
      if (f) importJsonBackup(f);
      $("import-json-input").value = "";
    };

    // Keyboard shortcuts (desktop convenience)
    document.addEventListener("keydown", ev => {
      const dialog = $("confirm-dialog");
      if (dialog && dialog.open) return;

      if (ev.key === "Escape" && !$("find-bar").classList.contains("hidden")) {
        closeFindBar(true);
        return;
      }

      if (!ev.altKey || ev.ctrlKey || ev.metaKey) return;
      const k = ev.key.toLowerCase();
      if (k === "r") {
        ev.preventDefault();
        if (engineReady) recording ? stopRecording() : startRecording();
      } else if (k === "p" && recording) {
        ev.preventDefault();
        togglePauseRecording();
      } else if (k === "c" && getActiveText()) {
        ev.preventDefault();
        copyText(getActiveText(), true);
      } else if (k === "s" && getActiveText()) {
        ev.preventDefault();
        saveCurrentNote(false);
      }
    });

    // Drag & drop anywhere on page
    let dragDepth = 0;
    document.addEventListener("dragenter", ev => {
      ev.preventDefault();
      dragDepth++;
      $("drop-overlay").classList.add("show");
    });
    document.addEventListener("dragover", ev => ev.preventDefault());
    document.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) $("drop-overlay").classList.remove("show");
    });
    document.addEventListener("drop", ev => {
      ev.preventDefault();
      dragDepth = 0;
      $("drop-overlay").classList.remove("show");
      const f = ev.dataTransfer?.files?.[0];
      if (f) transcribeFile(f);
    });

    // PWA Install prompt
    window.addEventListener("beforeinstallprompt", ev => {
      ev.preventDefault();
      deferredInstallPrompt = ev;
      $("btn-install-pwa").classList.remove("hidden");
      $("install-hint").classList.add("hidden");
    });
    $("btn-install-pwa").onclick = async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      $("btn-install-pwa").classList.add("hidden");
    };
  }

  function initHomeGuide() {
    const guide = $("home-guide");
    if (!guide) return;
    let saved = null;
    try { saved = localStorage.getItem(GUIDE_OPEN_KEY); } catch {}
    // Default collapsed so mobile users immediately see the transcript workspace
    guide.open = saved === "1";
  }

  // ---------- Service Worker Registration & Boot ----------
  async function init() {
    syncThemeUI();
    initFontSize();
    initHaptic();
    initConfirmDialog();
    initHomeGuide();
    bindEvents();
    renderTranscriptView();
    renderHistory();

    // Register Service Worker for offline mode, Share Target, and COOP/COEP
    if (window.isSecureContext && "serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").then(() => navigator.serviceWorker.ready).then(() => {
        if (!self.crossOriginIsolated) {
          let tried = false;
          try {
            tried = sessionStorage.getItem("catat_suara_coi") === "1";
            sessionStorage.setItem("catat_suara_coi", "1");
          } catch {}
          if (!tried) location.reload();
        }
      }).catch(err => console.warn("SW error:", err));
    }

    await inspectOfflinePack();
    await bootEngine();
  }

  init();
})();
