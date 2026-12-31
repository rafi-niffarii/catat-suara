/* Catat Suara — Aplikasi Transkrip & Catatan Suara 100% Offline (TinyASR) */
(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));

  const MODEL_CACHE = "catat-suara-models-v1";
  const SHARE_CACHE = "catat-suara-shared-v1";
  const NOTES_KEY = "catat_suara_notes_v1";
  const THEME_KEY = "catat_suara_theme";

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

  // App state
  let langMode = "id";          // "id" | "en" | "auto"
  let activeCategory = "Catatan";
  let activeFormat = "plain";   // "plain" | "journal" | "meeting" | "todo"
  let showTimestamps = false;
  let editMode = false;
  let currentNoteId = null;
  let historyFilter = "Semua";
  let deferredInstallPrompt = null;

  // Engine state
  const threads = self.crossOriginIsolated && typeof SharedArrayBuffer === "function"
    ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
  let worker = null, lid = null, lidLangs = null, lidSeq = 0;
  const lidWait = {};
  let engineReady = false;
  let isBusy = false;
  let isDownloadingPack = false;
  const loadedModels = {};
  const loadingModels = {};

  // Recording / transcript state
  let recording = null;
  let recAudio = [];
  let recStartTime = 0;
  let recTimerHandle = null;
  let wakeLock = null;
  let fileMode = false;
  let paras = [[]];
  let paraSrc = [null];
  let openW = [];
  let tail = [];
  let rawTextSnapshot = "";

  // ---------- Toast & Theme ----------
  let toastTimer = null;
  function toast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    try { localStorage.setItem(THEME_KEY, theme); } catch {}
    const isDark = theme === "dark";
    $("icon-moon").classList.toggle("hidden", isDark);
    $("icon-sun").classList.toggle("hidden", !isDark);
    $("btn-theme-setting").textContent = isDark ? "Nonaktifkan" : "Aktifkan";
  }

  function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem(THEME_KEY); } catch {}
    const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    applyTheme(saved || (prefersDark ? "dark" : "light"));
  }

  // ---------- Status & Helpers ----------
  function setEngineStatus(msg) {
    $("engine-status").textContent = msg;
  }

  function setBusy(b) {
    isBusy = b;
    $("btn-upload").disabled = b || !engineReady;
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
    $("btn-download-all").disabled = true;
    $("btn-redownload").disabled = true;
    $("setup-card").classList.remove("hidden");
    $("setup-progress").classList.remove("hidden");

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
        await fetchAndCache(f.url, (got, tot) => {
          const cur = completedBase + Math.min(got, f.bytes);
          const pct = Math.min(100, (cur / TOTAL_PACK_BYTES) * 100);
          $("setup-progress-fill").style.width = pct.toFixed(1) + "%";
          $("setup-progress-mb").textContent = `${formatMB(cur)} / ${formatMB(TOTAL_PACK_BYTES)} MB`;
        });
        completedBase += f.bytes;
      }
      $("setup-progress-fill").style.width = "100%";
      $("setup-progress-label").textContent = "Selesai! Menyiapkan mesin offline…";
      await inspectOfflinePack();
      if (!engineReady) await bootEngine();
      if (!lid) lidBoot().catch(() => {});
      toast("Paket offline siap! Bisa dipakai tanpa internet.");
    } catch (err) {
      $("setup-progress-label").textContent = "Gagal mengunduh: " + err.message;
      toast("Unduhan terganggu. Cek koneksi lalu coba lagi.");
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

      worker = createEngineWorker("worker-src");
      worker.onmessage = onWorkerMessage;
      worker.postMessage(
        { type: "init", wasm, vad, para, mt, threads, helper: $("helper-src").textContent },
        [wasm, vad].concat(para ? [para] : []).concat(mt ? [mt] : [])
      );
      lidBoot().catch(err => console.warn("tinylid:", err));
    } catch (err) {
      setEngineStatus("Gagal menyiapkan mesin: " + err.message);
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

  // ---------- Rendering Words, Timestamps & Formatting ----------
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
      return `Jurnal Harian — ${today} (${nowTime})\n\n${paragraphs.join("\n\n")}`;
    }

    if (fmt === "meeting") {
      const bullets = paragraphs.map(p => `- ${p}`).join("\n");
      return `Notulen Rapat — ${today}, ${nowTime}\n\nRingkasan Pembahasan:\n${bullets}\n\nTindak Lanjut:\n- [ ] `;
    }

    if (fmt === "todo") {
      // Split by newlines or sentence endings into actionable checklist items
      const items = clean
        .split(/\n+|(?<=[.!?])\s+/)
        .map(s => s.replace(/^[-•*\[\]\sx]+/i, "").trim())
        .filter(s => s.length > 1);
      return `Daftar To-Do — ${today}\n\n` + items.map(it => `- [ ] ${it}`).join("\n");
    }

    return clean;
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
        html += `<span class="w click" data-t="${w.start.toFixed(2)}" data-p="${pi}">${esc(w.text)}</span>`;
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
    return buildPlainTextFromParas(showTimestamps).trim();
  }

  function updateActionButtons() {
    const hasText = Boolean(getActiveText());
    $("btn-copy").disabled = !hasText;
    $("btn-share").disabled = !hasText;
    $("btn-wa").disabled = !hasText;
    $("btn-tg").disabled = !hasText;
    $("btn-save-note").disabled = !hasText;
    $("btn-export-txt").disabled = !hasText;
    $("btn-export-md").disabled = !hasText;
    $("btn-toggle-edit").classList.toggle("hidden", !hasText || Boolean(recording));
  }

  function renderTranscriptView() {
    const liveEl = $("transcript-live");
    const editorEl = $("transcript-editor");
    const hasWords = paras.some(p => p.length > 0) || openW.length > 0 || tail.length > 0;

    if (editMode || (activeFormat !== "plain" && !recording)) {
      liveEl.classList.add("hidden");
      editorEl.classList.remove("hidden");
      $("btn-toggle-edit").textContent = "Lihat Teks";
      updateActionButtons();
      return;
    }

    liveEl.classList.remove("hidden");
    editorEl.classList.add("hidden");
    $("btn-toggle-edit").textContent = "Edit Teks";

    if (!hasWords && !rawTextSnapshot) {
      liveEl.innerHTML = `<span class="empty">Hasil teks akan muncul di sini. Tekan tombol <strong>Rekam</strong> di bawah, atau pilih/tarik file voice note WhatsApp &amp; Telegram ke halaman ini.</span>`;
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

  function clearWorkspace() {
    if (recording?.rec) recording.rec.cleared = true;
    paraSrc.forEach(u => u && u.startsWith("blob:") && URL.revokeObjectURL(u));
    paras = [[]];
    paraSrc = [null];
    openW = [];
    tail = [];
    rawTextSnapshot = "";
    currentNoteId = null;
    editMode = false;
    activeFormat = "plain";
    updateFormatChips();
    $("note-title").value = "";
    $("transcript-editor").value = "";
    $("audio-player").classList.add("hidden");
    $("audio-player").removeAttribute("src");
    $("btn-save-audio").classList.add("hidden");
    renderTranscriptView();
  }

  // ---------- Worker Events ----------
  function onWorkerMessage(ev) {
    const m = ev.data;
    if (m.type === "ready") {
      engineReady = true;
      setBusy(false);
      setEngineStatus(`Siap digunakan di perangkat (${m.threads > 1 ? m.threads + " inti cepat" : "mode standar"}).`);
      consumePendingSharedAudio();
    } else if (m.type === "loaded") {
      loadedModels[m.file] = true;
      if (loadingModels[m.file]) {
        loadingModels[m.file].resolve();
        delete loadingModels[m.file];
      }
    } else if (m.type === "error") {
      setEngineStatus("Terjadi kendala: " + m.text);
      setBusy(false);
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
      const speed = m.rtf > 0 ? (1 / m.rtf).toFixed(1) : "—";
      const langLabel = m.lang === "en" ? "Bahasa Inggris" : "Bahasa Indonesia";
      setEngineStatus(`Selesai (${langLabel}) · ${speed}× lebih cepat dari durasi audio. Ketuk kata untuk memutar.`);
      setBusy(false);
      rawTextSnapshot = buildPlainTextFromParas(showTimestamps);
      $("transcript-editor").value = applyQuickFormat(rawTextSnapshot, activeFormat);
      renderTranscriptView();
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

  // ---------- Live Microphone Recording ----------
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

  function updateLevelBars(chunk) {
    let sum = 0;
    for (let i = 0; i < chunk.length; i += 4) sum += chunk[i] * chunk[i];
    const rms = Math.sqrt(sum / (chunk.length / 4));
    const level = Math.min(1, rms * 10);
    const bars = $("level-bars").children;
    const weights = [0.65, 1.0, 0.85, 1.1, 0.7];
    for (let i = 0; i < bars.length; i++) {
      const h = Math.max(4, Math.min(18, Math.round(4 + level * 14 * weights[i])));
      bars[i].style.height = h + "px";
    }
  }

  function newPara() {
    if (paras[paras.length - 1].length) {
      paras.push([]);
      paraSrc.push(null);
    }
  }

  async function startRecording() {
    if (!engineReady || recording) return;
    fileMode = false;
    editMode = false;
    $("audio-player").classList.add("hidden");
    $("btn-save-audio").classList.add("hidden");

    const startLang = langMode === "auto" ? "id" : langMode;
    const modelInfo = LANG_MODELS[startLang];
    setBusy(true);

    try {
      await ensureModelLoaded(startLang);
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
              .catch(err => setEngineStatus("Mikrofon: " + err.message));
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

      recStartTime = Date.now();
      $("rec-timer").textContent = "00:00";
      recTimerHandle = setInterval(() => {
        $("rec-timer").textContent = formatMMSS((Date.now() - recStartTime) / 1000);
      }, 500);

      await acquireWakeLock();
      $("rec-banner").classList.remove("hidden");
      $("btn-mic").disabled = false;
      $("btn-mic").classList.add("recording");
      $("mic-icon-start").classList.add("hidden");
      $("mic-icon-stop").classList.remove("hidden");
      $("mic-label").textContent = "Berhenti";
      setEngineStatus(langMode === "auto" ? "Mendengarkan… (deteksi bahasa otomatis)" : `Mendengarkan (${modelInfo.label})…`);
      renderTranscriptView();
    } catch (err) {
      setBusy(false);
      setEngineStatus("Tidak dapat mengakses mikrofon: " + err.message);
      toast("Izinkan akses mikrofon untuk mulai merekam.");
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
    if (r.rec) r.rec.done = true;
    closeMic(r);
    clearInterval(recTimerHandle);
    releaseWakeLock();

    if (langMode === "auto" && r.rec && !r.rec.cleared) {
      finalAutoCheck(r.rec);
    }
    worker.postMessage({ type: "stop" });

    $("rec-banner").classList.add("hidden");
    $("btn-mic").classList.remove("recording");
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
      pl.classList.remove("hidden");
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
    clearWorkspace();
    fileMode = true;
    setCategory("Voice Note");
    $("note-title").value = file.name.replace(/\.[^.]+$/, "");

    const pl = $("audio-player");
    pl.src = URL.createObjectURL(file);
    pl.dataset.p = "0";
    paraSrc[0] = pl.src;
    pl.classList.remove("hidden");

    setBusy(true);
    try {
      setEngineStatus(`Membaca file ${file.name}…`);
      const tmp = new AudioContext();
      const dec = await tmp.decodeAudioData(await file.arrayBuffer());
      tmp.close();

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

      const info = LANG_MODELS[targetLang];
      await ensureModelLoaded(targetLang);
      setEngineStatus(`Mentranskrip (${info.label})…`);
      worker.postMessage({ type: "file", file: info.file, x: pcm, lang: info.code }, [pcm.buffer]);
    } catch (err) {
      setBusy(false);
      setEngineStatus("File audio tidak dapat dibaca: " + err.message);
      toast("Format audio ini tidak didukung browser.");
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
      if (!res) return;
      const filename = decodeURIComponent(res.headers.get("X-Shared-Filename") || "voice-note.ogg");
      const type = res.headers.get("Content-Type") || "audio/ogg";
      const blob = await res.blob();
      await cache.delete("./shared-audio-payload");
      const sharedFile = new File([blob], filename, { type });
      toast("Voice note diterima! Memulai transkrip…");
      transcribeFile(sharedFile);
    } catch (err) {
      console.warn("Gagal membaca file Share:", err);
    }
  }

  // ---------- Local Notes History ----------
  function loadNotes() {
    try {
      return JSON.parse(localStorage.getItem(NOTES_KEY) || "[]");
    } catch {
      return [];
    }
  }

  function persistNotes(notes) {
    try {
      localStorage.setItem(NOTES_KEY, JSON.stringify(notes));
    } catch {
      toast("Memori penyimpanan browser penuh.");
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
        persistNotes(notes);
        renderHistory();
        if (!silent) toast("Perubahan catatan disimpan.");
        return;
      }
    }

    const newNote = {
      id: "n_" + now + "_" + Math.random().toString(36).slice(2, 6),
      title,
      text,
      category: activeCategory,
      createdAt: now,
      updatedAt: now
    };
    currentNoteId = newNote.id;
    notes.unshift(newNote);
    persistNotes(notes);
    renderHistory();
    if (!silent) toast("Catatan tersimpan di Riwayat.");
  }

  function deleteNote(id) {
    const notes = loadNotes().filter(n => n.id !== id);
    persistNotes(notes);
    if (currentNoteId === id) currentNoteId = null;
    renderHistory();
    toast("Catatan dihapus.");
  }

  function openNoteInEditor(note) {
    clearWorkspace();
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
    const q = ($("history-search").value || "").trim().toLowerCase();
    const filtered = notes.filter(n => {
      const catOk = historyFilter === "Semua" || n.category === historyFilter;
      const qOk = !q || (n.title || "").toLowerCase().includes(q) || (n.text || "").toLowerCase().includes(q);
      return catOk && qOk;
    });

    $("history-count").textContent = `${filtered.length} dari ${notes.length} catatan tersimpan lokal`;
    const listEl = $("history-list");

    if (!filtered.length) {
      listEl.innerHTML = `<div class="empty-state">Belum ada catatan yang cocok.<br>Rekam suara atau pilih voice note untuk mulai menyimpan.</div>`;
      return;
    }

    listEl.innerHTML = filtered.map(n => `
      <article class="note-card" data-id="${esc(n.id)}">
        <div class="note-top">
          <h3 class="note-title">${esc(n.title || "Tanpa Judul")}</h3>
          <span class="note-badge">${esc(n.category || "Catatan")}</span>
        </div>
        <p class="note-preview">${esc(n.text || "")}</p>
        <div class="note-meta">
          <span>${esc(formatIndonesianDateTime(new Date(n.updatedAt || n.createdAt)))}</span>
          <div style="display:flex; gap:8px;">
            <button class="btn-secondary" type="button" data-act="copy" data-id="${esc(n.id)}" style="padding:4px 9px; font-size:12px;">Salin</button>
            <button class="btn-secondary btn-danger" type="button" data-act="del" data-id="${esc(n.id)}" style="padding:4px 9px; font-size:12px;">Hapus</button>
          </div>
        </div>
      </article>
    `).join("");
  }

  // ---------- Export & Share ----------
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
  }

  function exportAllBackup(ext) {
    const notes = loadNotes();
    if (!notes.length) {
      toast("Belum ada catatan untuk dicadangkan.");
      return;
    }
    const stamp = new Date().toISOString().slice(0, 10);
    const content = notes.map(n => {
      const dt = formatIndonesianDateTime(new Date(n.updatedAt || n.createdAt));
      return ext === "md"
        ? `## ${n.title}\n*Kategori: ${n.category} · ${dt}*\n\n${n.text}\n`
        : `${n.title}\n[${n.category} · ${dt}]\n${n.text}\n`;
    }).join("\n========================================\n\n");
    downloadTextFile(`cadangan-catat-suara-${stamp}.${ext}`, content);
    toast(`Cadangan ${notes.length} catatan diunduh.`);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast("Teks disalin ke clipboard!");
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      toast("Teks disalin!");
    }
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
    await copyText(text);
    toast("Teks disalin — silakan tempel di Google Keep atau aplikasi lain.");
  }

  // ---------- UI Navigation & Bindings ----------
  function switchTab(name) {
    document.querySelectorAll(".tab-panel").forEach(p => p.classList.remove("active"));
    $("tab-" + name).classList.add("active");
    document.querySelectorAll(".nav-btn").forEach(b => b.classList.toggle("active", b.dataset.tab === name));
    $("record-dock").classList.toggle("hidden", name !== "record");
    if (name === "history") renderHistory();
    if (name === "settings") inspectOfflinePack();
  }

  function setCategory(cat) {
    activeCategory = cat;
    document.querySelectorAll("#category-chips .chip").forEach(c => {
      c.classList.toggle("active", c.dataset.cat === cat);
    });
  }

  function updateFormatChips() {
    document.querySelectorAll("#format-chips .chip").forEach(c => {
      c.classList.toggle("active", c.dataset.fmt === activeFormat);
    });
  }

  function bindEvents() {
    $("theme-toggle").onclick = () => {
      const cur = document.documentElement.getAttribute("data-theme");
      applyTheme(cur === "dark" ? "light" : "dark");
    };
    $("btn-theme-setting").onclick = () => $("theme-toggle").click();

    document.querySelectorAll(".nav-btn").forEach(btn => {
      btn.onclick = () => switchTab(btn.dataset.tab);
    });

    // Language selector
    const hints = {
      id: "Cocok untuk campur Inggris",
      en: "Optimal untuk full Bahasa Inggris",
      auto: "Otomatis pilih Indonesia / Inggris"
    };
    document.querySelectorAll(".segmented .seg-btn").forEach(btn => {
      btn.onclick = () => {
        langMode = btn.dataset.lang;
        document.querySelectorAll(".segmented .seg-btn").forEach(b => b.classList.toggle("active", b === btn));
        $("lang-hint").textContent = hints[langMode];
      };
    });

    // Category selector
    document.querySelectorAll("#category-chips .chip").forEach(chip => {
      chip.onclick = () => setCategory(chip.dataset.cat);
    });

    // Format 1-click chips
    document.querySelectorAll("#format-chips .chip").forEach(chip => {
      chip.onclick = () => {
        const base = paras.some(p => p.length)
          ? buildPlainTextFromParas(showTimestamps)
          : (rawTextSnapshot || $("transcript-editor").value);
        if (!base.trim()) {
          toast("Rekam atau pilih voice note terlebih dahulu.");
          return;
        }
        if (!rawTextSnapshot) rawTextSnapshot = base;
        activeFormat = chip.dataset.fmt;
        updateFormatChips();
        $("transcript-editor").value = applyQuickFormat(base, activeFormat);
        if (activeFormat === "meeting") setCategory("Rapat");
        if (activeFormat === "todo") setCategory("To-Do");
        renderTranscriptView();
      };
    });

    // Timestamp toggle
    $("toggle-timestamp").onchange = () => {
      showTimestamps = $("toggle-timestamp").checked;
      if (paras.some(p => p.length)) {
        rawTextSnapshot = buildPlainTextFromParas(showTimestamps);
        $("transcript-editor").value = applyQuickFormat(rawTextSnapshot, activeFormat);
      }
      renderTranscriptView();
    };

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
      renderTranscriptView();
    };

    $("transcript-editor").addEventListener("input", () => {
      updateActionButtons();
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
        pl.classList.remove("hidden");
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

    // Main record & upload buttons
    $("btn-mic").onclick = () => (recording ? stopRecording() : startRecording());
    $("btn-upload").onclick = () => $("file-input").click();
    $("file-input").onchange = () => {
      const f = $("file-input").files[0];
      if (f) transcribeFile(f);
      $("file-input").value = "";
    };
    $("btn-clear").onclick = clearWorkspace;

    // Action buttons
    $("btn-copy").onclick = () => copyText(getActiveText());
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
    };

    // Offline pack buttons
    $("btn-download-all").onclick = downloadOfflinePack;
    $("btn-redownload").onclick = () => {
      switchTab("record");
      downloadOfflinePack();
    };
    $("btn-clear-models").onclick = async () => {
      if (!confirm("Hapus cache model offline (~71 MB)? Anda perlu mengunduh ulang saat online.")) return;
      if ("caches" in window) await caches.delete(MODEL_CACHE);
      await inspectOfflinePack();
      toast("Cache model dihapus.");
    };

    // History search, filter, list actions, backup
    $("history-search").oninput = renderHistory;
    document.querySelectorAll("#history-filter-chips .chip").forEach(chip => {
      chip.onclick = () => {
        historyFilter = chip.dataset.filter;
        document.querySelectorAll("#history-filter-chips .chip").forEach(c => c.classList.toggle("active", c === chip));
        renderHistory();
      };
    });
    $("history-list").addEventListener("click", ev => {
      const actBtn = ev.target.closest("button[data-act]");
      if (actBtn) {
        ev.stopPropagation();
        const id = actBtn.dataset.id;
        const note = loadNotes().find(n => n.id === id);
        if (actBtn.dataset.act === "copy" && note) copyText(note.text);
        if (actBtn.dataset.act === "del") {
          if (confirm("Hapus catatan ini?")) deleteNote(id);
        }
        return;
      }
      const card = ev.target.closest(".note-card");
      if (card) {
        const note = loadNotes().find(n => n.id === card.dataset.id);
        if (note) openNoteInEditor(note);
      }
    });
    $("btn-backup-txt").onclick = () => exportAllBackup("txt");
    $("btn-backup-md").onclick = () => exportAllBackup("md");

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

  // ---------- Service Worker Registration & Boot ----------
  async function init() {
    initTheme();
    bindEvents();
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
