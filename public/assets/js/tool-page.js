// public/assets/js/tool-page.js
// Renders a working UI for each tool page and wires credits/paywall.
// Neden: Tool UI'larını tek yerden yönetmek, paywall/kredi akışını standartlaştırmak.

import { consumeCredit, newOpId, refreshCreditInfo } from "./consume-credit.js";

const API_BASE = "/api"; // Koşul 7: tek API noktası

const MAX_PDF_BYTES   = 50 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

// ── Helpers ──────────────────────────────────────────────────

function loadScriptOnce(src, globalName) {
  return new Promise((resolve, reject) => {
    if (globalName && window[globalName]) return resolve(window[globalName]);
    const existing = [...document.scripts].find(s => s.src === src);
    if (existing) { existing.addEventListener("load", () => resolve(globalName ? window[globalName] : true)); return; }
    const s = document.createElement("script");
    s.src = src; s.async = true;
    s.onload  = () => resolve(globalName ? window[globalName] : true);
    s.onerror = () => reject(new Error("Failed to load " + src));
    document.head.appendChild(s);
  });
}

function $(sel, root = document) { return root.querySelector(sel); }
function el(tag, attrs = {}, children = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class")  n.className  = v;
    else if (k === "text") n.textContent = v;
    else if (k === "html") n.innerHTML   = v;
    else n.setAttribute(k, v);
  }
  for (const c of children) n.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  return n;
}

function toolFromPage() {
  return document.body?.getAttribute("data-tool")
    || document.querySelector('meta[name="tool"]')?.getAttribute("content")
    || null;
}

function toolVariant() {
  return document.querySelector('meta[name="tool-variant"]')?.getAttribute("content") || null;
}

function prettyName(tool) {
  return ({ merge:"PDF Birleştir", split:"PDF Böl", compress:"PDF Sıkıştır", rotate:"PDF Döndür",
    extract:"Sayfa Sil", reorder:"Sayfa Sırala", watermark:"Filigran / QR Ekle",
    convert:"Dönüştür", protect:"PDF Kilitle", unlock:"PDF Kilit Aç" })[tool] || tool;
}

function ensureAppRoot() {
  let root = $("#tool-app");
  if (!root) {
    root = el("div", { id: "tool-app", class: "tool-app" });
    ($("main") || $(".container") || document.body).prepend(root);
  }
  return root;
}

function bytesToMB(n) { return Math.round((n / 1024 / 1024) * 10) / 10; }
async function loadPdfLib() {
  if (window.PDFLib) return window.PDFLib;
  throw new Error("PDFLib yüklenmedi.");
}

// ── Web Worker — büyük PDF işlemlerini main thread'den offload eder ──────────
// Worker kodu Blob URL olarak oluşturulur, ayrı dosya gerekmez.
// pdf-lib CDN'den worker içinde import edilir (importScripts).
const PDF_LIB_CDN = "https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js";

function createPdfWorkerBlob() {
  const workerCode = `
    importScripts("${PDF_LIB_CDN}");

    // Komut → işlem eşlemesi
    const handlers = {

      async merge({ files }) {
        const lib = self.PDFLib;
        const out  = await lib.PDFDocument.create();
        for (const bytes of files) {
          const src   = await lib.PDFDocument.load(bytes, { ignoreEncryption: true });
          const pages = await out.copyPages(src, src.getPageIndices());
          pages.forEach(p => out.addPage(p));
        }
        return out.save();  // Uint8Array
      },

      async split({ bytes, wantedIndices }) {
        const lib  = self.PDFLib;
        const src  = await lib.PDFDocument.load(bytes, { ignoreEncryption: true });
        const out  = await lib.PDFDocument.create();
        const pages = await out.copyPages(src, wantedIndices);
        pages.forEach(p => out.addPage(p));
        return out.save();
      },

      async rotate({ bytes, degrees }) {
        const lib = self.PDFLib;
        const pdf = await lib.PDFDocument.load(bytes, { ignoreEncryption: true });
        pdf.getPages().forEach(p => {
          p.setRotation(lib.degrees((p.getRotation().angle + degrees) % 360));
        });
        return pdf.save();
      },

      async extract({ bytes, keepIndices }) {
        const lib  = self.PDFLib;
        const src  = await lib.PDFDocument.load(bytes, { ignoreEncryption: true });
        const out  = await lib.PDFDocument.create();
        const pages = await out.copyPages(src, keepIndices);
        pages.forEach(p => out.addPage(p));
        return out.save();
      },

      async reorder({ bytes, newOrder }) {
        const lib  = self.PDFLib;
        const src  = await lib.PDFDocument.load(bytes, { ignoreEncryption: true });
        const out  = await lib.PDFDocument.create();
        const pages = await out.copyPages(src, newOrder);
        pages.forEach(p => out.addPage(p));
        return out.save();
      },

      async jpgToPdf({ imageBuffers }) {
        const lib = self.PDFLib;
        const pdf = await lib.PDFDocument.create();
        for (const buf of imageBuffers) {
          let img;
          // PNG magic: 89 50 4E 47
          const view = new Uint8Array(buf);
          if (view[0] === 0x89 && view[1] === 0x50) {
            img = await pdf.embedPng(buf);
          } else {
            img = await pdf.embedJpg(buf);
          }
          const page = pdf.addPage([img.width, img.height]);
          page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
        }
        return pdf.save();
      },
    };

    self.onmessage = async ({ data }) => {
      const { id, cmd, payload } = data;
      try {
        if (!handlers[cmd]) throw new Error("Bilinmeyen Worker komutu: " + cmd);
        const result = await handlers[cmd](payload);
        // Uint8Array'i transfer ederek kopyasız aktar
        self.postMessage({ id, ok: true, result }, result instanceof Uint8Array ? [result.buffer] : []);
      } catch (err) {
        self.postMessage({ id, ok: false, error: err.message });
      }
    };
  `;
  return new Blob([workerCode], { type: "application/javascript" });
}

// Tek Worker instance — paylaşımlı
let _worker = null;
let _workerUrl = null;
const _pending = new Map(); // id → { resolve, reject }
let _pendingId  = 0;

function getPdfWorker() {
  if (!_worker) {
    _workerUrl  = URL.createObjectURL(createPdfWorkerBlob());
    _worker     = new Worker(_workerUrl);
    _worker.onmessage = ({ data }) => {
      const cb = _pending.get(data.id);
      if (!cb) return;
      _pending.delete(data.id);
      data.ok ? cb.resolve(data.result) : cb.reject(new Error(data.error));
    };
    _worker.onerror = (e) => {
      console.error("[PDFWorker] Hata:", e.message);
      // Tüm bekleyenleri reddet
      for (const [id, cb] of _pending) {
        cb.reject(new Error("Worker çöktü: " + e.message));
        _pending.delete(id);
      }
      // Worker'ı sıfırla
      _worker = null;
      URL.revokeObjectURL(_workerUrl);
    };
  }
  return _worker;
}

// Worker'a komut gönder, Uint8Array döndür
function runInWorker(cmd, payload, transferables = []) {
  return new Promise((resolve, reject) => {
    const id = ++_pendingId;
    _pending.set(id, { resolve, reject });
    getPdfWorker().postMessage({ id, cmd, payload }, transferables);
  });
}


function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: filename });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 20_000);
}

function fileInput(accept, multiple = false) {
  const inp = el("input", { type: "file", accept });
  if (multiple) inp.setAttribute("multiple", "");
  inp.style.display = "block";
  return inp;
}

function infoCard(title, bodyText) {
  const body = el("div", { class: "tool-card-body" });
  body.style.whiteSpace = "pre-line";
  body.textContent = bodyText;
  return el("div", { class: "tool-card-box" }, [el("div", { class: "tool-card-title", text: title }), body]);
}

function button(text, cls = "primary") {
  return el("button", { class: `btn ${cls}`, type: "button", text });
}

// Koşul 11: setStatus — node bir DOM elementi
function setStatus(node, msg, kind = "info") {
  node.textContent = msg;
  node.className = `tool-status ${kind}`;
}

// Koşul 5 + 12: opId idempotency key
async function doConsumeOrStop(tool) {
  return consumeCredit(tool, newOpId());
}

// Koşul 10: doğrulama
function validatePdf(file) {
  if (!file) return "Dosya seçilmedi.";
  if (file.size > MAX_PDF_BYTES) return `Dosya çok büyük (max ${bytesToMB(MAX_PDF_BYTES)} MB).`;
  if (file.type && file.type !== "application/pdf" && !file.name.endsWith(".pdf")) return "Lütfen geçerli bir PDF dosyası seçin.";
  return null;
}
function validateImage(file) {
  if (!file) return "Dosya seçilmedi.";
  if (file.size > MAX_IMAGE_BYTES) return `Dosya çok büyük (max ${bytesToMB(MAX_IMAGE_BYTES)} MB).`;
  if (!["image/jpeg","image/jpg","image/png"].includes(file.type)) return "Lütfen JPG veya PNG dosyası seçin.";
  return null;
}

// Koşul 10: PDF magic byte kontrolü
async function checkPdfMagic(file) {
  const buf = await file.slice(0, 5).arrayBuffer();
  return new TextDecoder().decode(buf).startsWith("%PDF-");
}

// Koşul 10: filename sanitize
function sanitizeFilename(name) {
  return (name || "output").replace(/[^\w.\-]/g, "_").replace(/_{2,}/g, "_").slice(0, 100);
}

// ── Pro Job System (Koşul 3) ─────────────────────────────────

async function submitProJob(toolName, file, opts = {}) {
  const fd = new FormData();
  fd.append("file", file, sanitizeFilename(file.name));
  fd.append("tool", toolName);
  fd.append("opId", newOpId());
  for (const [k, v] of Object.entries(opts)) fd.append(k, String(v));
  const resp = await fetch(`${API_BASE}/jobs/submit`, { method: "POST", credentials: "same-origin", body: fd });
  const data = await resp.json().catch(() => ({ ok: false, error: { code: "PARSE_ERROR", message: "Sunucu yanıtı okunamadı." } }));
  return { httpStatus: resp.status, data };
}

async function pollJobStatus(jobId, onProgress, signal) {
  for (let i = 0; i < 60; i++) {
    if (signal?.aborted) throw new Error("İptal edildi.");
    await new Promise(r => setTimeout(r, 2000));
    const resp = await fetch(`${API_BASE}/jobs/status/${jobId}`, { credentials: "same-origin", headers: { "Cache-Control": "no-store" } });
    const d = await resp.json().catch(() => ({}));
    const st  = d?.data?.status || d?.status;
    const pct = d?.data?.progress ?? null;
    // İnsan okunur durum mesajı
    const statusMsg = {
      pending:    "Kuyruğa alındı…",
      processing: pct != null ? `İşleniyor… %${pct}` : "Sıkıştırılıyor…",
      done:       "Tamamlandı",
      failed:     d?.data?.message || "İşlem başarısız.",
    }[st] || st;
    onProgress(st, statusMsg);
    if (st === "done")   return { ok: true };
    if (st === "failed" || st === "error")
      return { ok: false, message: d?.data?.message || "Sıkıştırma başarısız." };
  }
  return { ok: false, message: "Zaman aşımı." };
}

async function downloadJobResult(jobId) {
  const resp = await fetch(`${API_BASE}/jobs/result/${jobId}`, { credentials: "same-origin", headers: { "Cache-Control": "no-store" } });
  if (!resp.ok) throw new Error("Sonuç indirilemedi.");
  return resp.blob();
}

// ── Tool Implementations ──────────────────────────────────────

async function toolMerge(root, status) {
  const PDFLib = await loadPdfLib();
  const inp = fileInput(".pdf", true);
  const go = button("Birleştir", "success");
  const list = el("div", { class: "file-list" });
  go.disabled = true;

  inp.addEventListener("change", () => {
    list.innerHTML = "";
    const files = [...(inp.files || [])];
    if (!files.length) { go.disabled = true; return; }
    files.forEach((f, i) => list.appendChild(el("div", { class: "file-row", text: `${i + 1}) ${f.name} (${bytesToMB(f.size)} MB)` })));
    go.disabled = false;
  });

  go.addEventListener("click", async () => {
    const files = [...(inp.files || [])];
    if (!files.length) return;
    for (const f of files) {
      const err = validatePdf(f); if (err) { setStatus(status, err, "error"); return; }
      if (!await checkPdfMagic(f)) { setStatus(status, `${f.name} geçerli bir PDF değil.`, "error"); return; }
    }
    setStatus(status, "Kredi kontrolü…", "info");
    if (!await doConsumeOrStop("merge")) return;
    setStatus(status, "Birleştiriliyor…", "info");
    go.disabled = true;
    try {
      // ArrayBuffer'ları Web Worker'a transfer et (zero-copy)
      const fileBuffers = await Promise.all(files.map(f => f.arrayBuffer()));
      const result = await runInWorker("merge", { files: fileBuffers }, fileBuffers);
      downloadBlob(new Blob([result], { type: "application/pdf" }), "merged.pdf");
      setStatus(status, "✅ Hazır! İndiriliyor…", "success");
      refreshCreditInfo?.().catch(() => {});
    } catch (e) { console.error("[toolMerge]", e); setStatus(status, "Başarısız: " + e.message, "error"); }
    finally { go.disabled = false; }
  });

  root.append(infoCard(prettyName("merge"), "Birden fazla PDF dosyasını tek PDF'te birleştirir. Tarayıcıda işlenir, sunucuya gönderilmez."), inp, list, go);
}

async function toolSplit(root, status) {
  const PDFLib = await loadPdfLib();
  const inp = fileInput(".pdf", false);
  const range = el("input", { type: "text", placeholder: "Sayfa aralığı (örn: 1-3,5,7) — boş = hepsi" });
  const go = button("Böl ve İndir", "success");
  go.disabled = true;

  inp.addEventListener("change", () => { go.disabled = !inp.files?.length; });

  function parseRange(text, max) {
    const out = new Set();
    const parts = (text || "").split(",").map(s => s.trim()).filter(Boolean);
    if (!parts.length) return null;
    for (const p of parts) {
      const m = p.match(/^(\d+)\s*-\s*(\d+)$/);
      if (m) { let [a,b]=[+m[1],+m[2]]; if(a>b)[a,b]=[b,a]; for(let i=a;i<=b;i++) out.add(i); }
      else if (/^\d+$/.test(p)) out.add(+p);
      else return null;
    }
    return [...out].filter(n => n >= 1 && n <= max).sort((a,b) => a-b);
  }

  go.addEventListener("click", async () => {
    const f = inp.files?.[0]; if (!f) return;
    const err = validatePdf(f); if (err) { setStatus(status, err, "error"); return; }
    if (!await checkPdfMagic(f)) { setStatus(status, "Geçerli bir PDF değil.", "error"); return; }
    setStatus(status, "Kredi kontrolü…", "info");
    if (!await doConsumeOrStop("split")) return;
    setStatus(status, "İşleniyor…", "info"); go.disabled = true;
    try {
      // Page count için önce main thread'de kısa bir load yapıyoruz (meta only)
      const PDFLib = await loadPdfLib();
      const tmpSrc = await PDFLib.PDFDocument.load(new Uint8Array(await f.slice(0).arrayBuffer()), { ignoreEncryption: true });
      const max    = tmpSrc.getPageCount();
      const wanted = parseRange(range.value, max) || [...Array(max)].map((_,i)=>i+1);
      // Asıl işlem Worker'da
      const bytes   = await f.arrayBuffer();
      const result  = await runInWorker("split", { bytes, wantedIndices: wanted.map(n=>n-1) }, [bytes]);
      downloadBlob(new Blob([result], { type: "application/pdf" }), "split.pdf");
      setStatus(status, "✅ Hazır!", "success");
    } catch(e) { console.error("[toolSplit]", e); setStatus(status, "Başarısız: "+e.message, "error"); }
    finally { go.disabled = false; }
  });

  root.append(infoCard(prettyName("split"), "Seçtiğin sayfaları yeni bir PDF olarak indirir. Boş = tüm sayfalar."), inp, range, go);
}

async function toolRotate(root, status) {
  const PDFLib = await loadPdfLib();
  const inp = fileInput(".pdf", false);
  const sel = el("select", {}, [el("option",{value:"90",text:"90°"}), el("option",{value:"180",text:"180°"}), el("option",{value:"270",text:"270°"})]);
  const go = button("Döndür ve İndir", "success");
  go.disabled = true;

  inp.addEventListener("change", () => { go.disabled = !inp.files?.length; });

  go.addEventListener("click", async () => {
    const f = inp.files?.[0]; if (!f) return;
    const err = validatePdf(f); if (err) { setStatus(status, err, "error"); return; }
    if (!await checkPdfMagic(f)) { setStatus(status, "Geçerli bir PDF değil.", "error"); return; }
    setStatus(status, "Kredi kontrolü…", "info");
    if (!await doConsumeOrStop("rotate")) return;
    setStatus(status, "Döndürülüyor…", "info"); go.disabled = true;
    try {
      const deg   = Number(sel.value) || 90;
      const bytes = await f.arrayBuffer();
      const result = await runInWorker("rotate", { bytes, degrees: deg }, [bytes]);
      downloadBlob(new Blob([result], { type: "application/pdf" }), "rotated.pdf");
      setStatus(status, "✅ Hazır!", "success");
    } catch(e) { console.error("[toolRotate]", e); setStatus(status, "Başarısız: "+e.message, "error"); }
    finally { go.disabled = false; }
  });

  root.append(infoCard(prettyName("rotate"), "Tüm sayfaları seçtiğin derece kadar döndürür."), inp, sel, go);
}

async function toolExtract(root, status) {
  const PDFLib = await loadPdfLib();
  const inp = fileInput(".pdf", false);
  const del = el("input", { type:"text", placeholder:"Silinecek sayfalar (örn: 2,4-6)" });
  const go = button("Sil ve İndir", "success");
  go.disabled = true;

  inp.addEventListener("change", () => { go.disabled = !inp.files?.length; });

  go.addEventListener("click", async () => {
    const f = inp.files?.[0]; if (!f) return;
    const err = validatePdf(f); if (err) { setStatus(status, err, "error"); return; }
    if (!await checkPdfMagic(f)) { setStatus(status, "Geçerli bir PDF değil.", "error"); return; }
    setStatus(status, "Kredi kontrolü…", "info");
    if (!await doConsumeOrStop("extract")) return;
    go.disabled = true;
    try {
      const PDFLib = await loadPdfLib();
      const tmpSrc  = await PDFLib.PDFDocument.load(new Uint8Array(await f.slice(0).arrayBuffer()), { ignoreEncryption: true });
      const max = tmpSrc.getPageCount();
      const delSet = new Set();
      for (const p of (del.value||"").split(",").map(s=>s.trim()).filter(Boolean)) {
        const m = p.match(/^(\d+)\s*-\s*(\d+)$/);
        if (m) { let[a,b]=[+m[1],+m[2]]; if(a>b)[a,b]=[b,a]; for(let i=a;i<=b;i++) if(i>=1&&i<=max) delSet.add(i); }
        else if (/^\d+$/.test(p)) { const n=+p; if(n>=1&&n<=max) delSet.add(n); }
      }
      const keep = [];
      for (let i=1;i<=max;i++) if(!delSet.has(i)) keep.push(i-1);
      if (!keep.length) { setStatus(status, "Tüm sayfalar silindi; PDF boş kalırdı.", "error"); go.disabled=false; return; }
      const bytes  = await f.arrayBuffer();
      const result = await runInWorker("extract", { bytes, keepIndices: keep }, [bytes]);
      downloadBlob(new Blob([result], { type: "application/pdf" }), "pages-removed.pdf");
      setStatus(status, "✅ Hazır!", "success");
    } catch(e) { console.error("[toolExtract]", e); setStatus(status, "Başarısız: "+e.message, "error"); }
    finally { go.disabled = false; }
  });

  root.append(infoCard(prettyName("extract"), "Belirttiğin sayfaları silip kalanları indirir."), inp, del, go);
}

async function toolReorder(root, status) {
  const PDFLib = await loadPdfLib();
  const inp = fileInput(".pdf", false);
  const order = el("input", { type:"text", placeholder:"Yeni sıra (örn: 3,1,2,4)" });
  const go = button("Sırala ve İndir", "success");
  go.disabled = true;

  inp.addEventListener("change", () => { go.disabled = !inp.files?.length; });

  go.addEventListener("click", async () => {
    const f = inp.files?.[0]; if (!f) return;
    const err = validatePdf(f); if (err) { setStatus(status, err, "error"); return; }
    if (!await checkPdfMagic(f)) { setStatus(status, "Geçerli bir PDF değil.", "error"); return; }
    setStatus(status, "Kredi kontrolü…", "info");
    if (!await doConsumeOrStop("reorder")) return;
    go.disabled = true;
    try {
      const src = await PDFLib.PDFDocument.load(new Uint8Array(await f.arrayBuffer()), { ignoreEncryption: true });
      const max = src.getPageCount();
      const nums = (order.value||"").split(",").map(s=>+s.trim()).filter(n=>Number.isInteger(n)&&n>=1&&n<=max);
      if (!nums.length) { setStatus(status, `Geçerli sıra girin (1-${max}).`, "error"); go.disabled=false; return; }
      const out = await PDFLib.PDFDocument.create();
      (await out.copyPages(src, nums.map(n=>n-1))).forEach(p => out.addPage(p));
      downloadBlob(new Blob([await out.save()], { type:"application/pdf" }), "reordered.pdf");
      setStatus(status, "✅ Hazır!", "success");
    } catch(e) { console.error("[toolReorder]", e); setStatus(status, "Başarısız: "+e.message, "error"); }
    finally { go.disabled = false; }
  });

  root.append(infoCard(prettyName("reorder"), "Sayfaları istediğin sıraya göre yeniden düzenler."), inp, order, go);
}

async function toolWatermark(root, status) {
  // Koşul 4: toolVariant önce çağrılır, QRCode SONRA (sıra önemli)
  const variant = toolVariant();
  const PDFLib  = await loadPdfLib();

  if (variant === "qr") {
    await loadScriptOnce(
      "https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js", "QRCode"
    ).catch(e => console.warn("[toolWatermark] QRCode yüklenemedi:", e));
  }

  const inp     = fileInput(".pdf", false);
  const textInp = el("input", { type:"text", placeholder:"Filigran metni (örn: ÖRNEK)" });
  const qrInp   = el("input", { type:"text", placeholder:"QR içeriği (URL veya metin)" });
  const pos     = el("select", {}, [
    el("option",{value:"br",text:"Sağ Alt"}), el("option",{value:"bl",text:"Sol Alt"}),
    el("option",{value:"tr",text:"Sağ Üst"}), el("option",{value:"tl",text:"Sol Üst"}),
  ]);
  const go = button("Ekle ve İndir", "success");
  go.disabled = true;

  inp.addEventListener("change", () => { go.disabled = !inp.files?.length; });

  go.addEventListener("click", async () => {
    const f = inp.files?.[0]; if (!f) return;
    const err = validatePdf(f); if (err) { setStatus(status, err, "error"); return; }
    if (!await checkPdfMagic(f)) { setStatus(status, "Geçerli bir PDF değil.", "error"); return; }
    setStatus(status, "Kredi kontrolü…", "info");
    if (!await doConsumeOrStop("watermark")) return;
    go.disabled = true;
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const pdf   = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
      const pages = pdf.getPages();
      const font  = await pdf.embedFont(PDFLib.StandardFonts.HelveticaBold);

      if (variant === "qr" && window.QRCode) {
        const qrContent = (qrInp.value || location.href).trim();
        const canvas = document.createElement("canvas");
        canvas.width = 120; canvas.height = 120;
        await new Promise((res,rej) => {
          try { new window.QRCode(canvas, { text:qrContent, width:120, height:120, correctLevel:window.QRCode.CorrectLevel.M }); setTimeout(res, 300); }
          catch(e) { rej(e); }
        });
        const pngData = await fetch(canvas.toDataURL("image/png")).then(r=>r.arrayBuffer());
        const img = await pdf.embedPng(new Uint8Array(pngData));
        const dim = 80, margin = 20;
        for (const p of pages) {
          const {width, height} = p.getSize();
          const posMap = { br:{x:width-dim-margin,y:margin}, bl:{x:margin,y:margin}, tr:{x:width-dim-margin,y:height-dim-margin}, tl:{x:margin,y:height-dim-margin} };
          const {x,y} = posMap[pos.value] || posMap.br;
          p.drawImage(img, {x,y,width:dim,height:dim});
        }
      } else {
        const wm = (textInp.value || "PDF Platform").slice(0, 80);
        for (const p of pages) {
          const {width, height} = p.getSize();
          p.drawText(wm, { x:40, y:height/2, size:36, font, rotate:PDFLib.degrees(35), opacity:0.15 });
        }
      }
      downloadBlob(new Blob([await pdf.save()], { type:"application/pdf" }), "watermarked.pdf");
      setStatus(status, "✅ Hazır!", "success");
    } catch(e) { console.error("[toolWatermark]", e); setStatus(status, "Başarısız: "+e.message, "error"); }
    finally { go.disabled = false; }
  });

  root.append(
    infoCard(prettyName("watermark"), variant==="qr" ? "PDF'e QR kod ekler. QR içeriğini yazın, konum seçin." : "PDF'e hafif şeffaf metin filigranı ekler."),
    inp, ...(variant==="qr" ? [qrInp, pos] : [textInp]), go
  );
}

async function toolJpgToPdf(root, status) {
  const PDFLib = await loadPdfLib();
  const inp = fileInput("image/jpeg,image/png", true);
  const go = button("PDF Oluştur", "success");
  const list = el("div", { class:"file-list" });
  go.disabled = true;

  inp.addEventListener("change", () => {
    list.innerHTML = "";
    const files = [...(inp.files||[])];
    if (!files.length) { go.disabled=true; return; }
    files.forEach((f,i) => list.appendChild(el("div",{class:"file-row",text:`${i+1}) ${f.name}`})));
    go.disabled = false;
  });

  go.addEventListener("click", async () => {
    const files = [...(inp.files||[])]; if (!files.length) return;
    for (const f of files) { const err=validateImage(f); if(err){setStatus(status,err,"error");return;} }
    setStatus(status, "Kredi kontrolü…", "info");
    if (!await doConsumeOrStop("convert")) return;
    setStatus(status, "PDF oluşturuluyor…", "info"); go.disabled=true;
    try {
      const pdf = await PDFLib.PDFDocument.create();
      for (const f of files) {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const img = f.type==="image/png" ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
        const page = pdf.addPage([img.width, img.height]);
        page.drawImage(img, {x:0,y:0,width:img.width,height:img.height});
      }
      downloadBlob(new Blob([await pdf.save()],{type:"application/pdf"}), "images.pdf");
      setStatus(status, "✅ Hazır!", "success");
    } catch(e) { console.error("[toolJpgToPdf]", e); setStatus(status, "Başarısız: "+e.message, "error"); }
    finally { go.disabled=false; }
  });

  root.append(infoCard("JPG → PDF", "Seçtiğin görselleri tek PDF'e çevirir. Tarayıcıda işlenir."), inp, list, go);
}

// ── COMPRESS (Hibrit: Free client-side + Pro server-side) ─────
async function toolCompress(root, status) {
  // Büyük dosya uyarısı: 30MB+ işlemler uzun sürer
  const LARGE_FILE_WARN_MB = 30;
  const PDFLib = await loadPdfLib();
  const inp    = fileInput(".pdf", false);
  const goFree = button("⚡ Hızlı Sıkıştır (Tarayıcı — Ücretsiz)", "primary");
  const goPro  = button("🔥 Güçlü Sıkıştır (Sunucu — Pro)", "success");
  goFree.disabled = goPro.disabled = true;
  let abortCtrl = null;

  const proNote = el("p", {});
  proNote.innerHTML = `<span style="color:#8b949e;font-size:.85rem">🔥 Güçlü mod: Dosya sunucuya yüklenir, en geç 1 saat içinde silinir (KVKK uyumlu).</span>`;

  inp.addEventListener("change", () => {
    const has = !!inp.files?.length;
    goFree.disabled = goPro.disabled = !has;
  });

  goFree.addEventListener("click", async () => {
    const f = inp.files?.[0]; if (!f) return;
    const err = validatePdf(f); if (err) { setStatus(status, err, "error"); return; }
    if (!await checkPdfMagic(f)) { setStatus(status, "Geçerli bir PDF değil.", "error"); return; }
    setStatus(status, "Kredi kontrolü…", "info");
    if (!await doConsumeOrStop("compress")) return;
    setStatus(status, "Sıkıştırılıyor (tarayıcı)…", "info");
    goFree.disabled = goPro.disabled = true;
    try {
      const pdf      = await PDFLib.PDFDocument.load(new Uint8Array(await f.arrayBuffer()), { ignoreEncryption:true });
      const outBytes = await pdf.save({ useObjectStreams:true, addDefaultPage:false });
      const saved    = f.size - outBytes.length;
      downloadBlob(new Blob([outBytes],{type:"application/pdf"}), sanitizeFilename(f.name.replace(".pdf","-compressed.pdf")));
      setStatus(status, `✅ Hazır! ${saved>0?`~${bytesToMB(saved)} MB kazanıldı`:"Optimize edildi"}.`, "success");
    } catch(e) { console.error("[toolCompress/free]", e); setStatus(status, "Başarısız: "+e.message, "error"); }
    finally { goFree.disabled=goPro.disabled=false; }
  });

  // Koşul 3 + 5: Pro job — Worker sadece job yönetir, binary çalıştırmaz
  goPro.addEventListener("click", async () => {
    const f = inp.files?.[0]; if (!f) return;
    const err = validatePdf(f); if (err) { setStatus(status, err, "error"); return; }
    if (!await checkPdfMagic(f)) { setStatus(status, "Geçerli bir PDF değil.", "error"); return; }
    setStatus(status, "Kredi kontrolü…", "info");
    if (!await doConsumeOrStop("compress")) return; // 402 → paywall açar
    setStatus(status, "Dosya gönderiliyor…", "info");
    goFree.disabled = goPro.disabled = true;
    abortCtrl = new AbortController();
    try {
      const { data } = await submitProJob("compress-strong", f, { quality:"strong" });
      // Koşul 11: {ok, data, error, code}
      if (!data.ok) { setStatus(status, data?.error?.message || "Görev gönderilemedi.", "error"); return; }
      const jobId = data.data?.jobId;
      if (!jobId) { setStatus(status, "Job ID alınamadı.", "error"); return; }
      setStatus(status, "Sunucuda işleniyor…", "info");
      const result = await pollJobStatus(jobId, (st,pct) => {
        setStatus(status, `İşleniyor… ${pct!=null?pct+"%":st}`, "info");
      }, abortCtrl.signal);
      if (!result.ok) { setStatus(status, result.message || "Sunucu hatası.", "error"); return; }
      setStatus(status, "Sonuç indiriliyor…", "info");
      const blob = await downloadJobResult(jobId);
      downloadBlob(blob, sanitizeFilename(f.name.replace(".pdf","-strong.pdf")));
      setStatus(status, "✅ Güçlü sıkıştırma tamamlandı!", "success");
    } catch(e) {
      if (e.message==="İptal edildi.") setStatus(status, "İptal edildi.", "info");
      else { console.error("[toolCompress/pro]", e); setStatus(status, "Pro başarısız: "+e.message, "error"); }
    } finally { goFree.disabled=goPro.disabled=false; abortCtrl=null; }
  });

  root.append(
    infoCard(prettyName("compress"),
      "⚡ Hızlı: Tarayıcıda işler, sunucuya gönderilmez (ücretsiz).\n🔥 Güçlü (Pro): Sunucuda derin sıkıştırma, dosya 1 saat içinde silinir."),
    inp, goFree, goPro, proNote
  );
}

async function toolPdfToJpg(root, status) {
  const inp = fileInput(".pdf", false);
  const go  = button("Tüm Sayfaları JPG Yap (ZIP)", "success");
  go.disabled = true;

  inp.addEventListener("change", () => { go.disabled = !inp.files?.length; });

  go.addEventListener("click", async () => {
    const f = inp.files?.[0]; if (!f) return;
    const err = validatePdf(f); if (err) { setStatus(status, err, "error"); return; }
    if (!await checkPdfMagic(f)) { setStatus(status, "Geçerli bir PDF değil.", "error"); return; }
    setStatus(status, "Kredi kontrolü…", "info");
    if (!await doConsumeOrStop("convert")) return;
    go.disabled = true;
    try {
      const pdfjs = await loadScriptOnce("https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.min.js","pdfjsLib").then(()=>window.pdfjsLib);
      pdfjs.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.worker.min.js";
      setStatus(status, "PDF yükleniyor…", "info");
      const doc = await pdfjs.getDocument({data: await f.arrayBuffer()}).promise;
      await loadScriptOnce("https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js","JSZip");
      const zip = new window.JSZip();
      for (let i=1;i<=doc.numPages;i++) {
        setStatus(status, `Sayfa ${i}/${doc.numPages}…`, "info");
        const page = await doc.getPage(i);
        const vp   = page.getViewport({scale:2});
        const cv   = document.createElement("canvas");
        cv.width=vp.width; cv.height=vp.height;
        await page.render({canvasContext:cv.getContext("2d"),viewport:vp}).promise;
        const bin = await fetch(cv.toDataURL("image/jpeg",0.92)).then(r=>r.arrayBuffer());
        zip.file(`page-${String(i).padStart(3,"0")}.jpg`, bin);
      }
      setStatus(status, "ZIP hazırlanıyor…", "info");
      const blob = await zip.generateAsync({type:"blob"});
      downloadBlob(blob, sanitizeFilename(f.name.replace(/\.pdf$/i,"")) + "-jpg.zip");
      setStatus(status, "✅ Hazır!", "success");
    } catch(e) { console.error("[toolPdfToJpg]", e); setStatus(status, "Başarısız: "+e.message, "error"); }
    finally { go.disabled=false; }
  });

  root.append(infoCard(prettyName("convert"), "PDF dosyanızın tüm sayfalarını JPG'ye çevirir, ZIP olarak indirir."), inp, go);
}

function toolNotSupported(root, status, msg) {
  root.append(infoCard(prettyName(toolFromPage()||"tool"), msg));
  setStatus(status, "Yakında aktif olacak.", "info");
}

// ── Main ─────────────────────────────────────────────────────

async function main() {
  const tool   = toolFromPage();
  const root   = ensureAppRoot();
  const status = el("div", { class:"tool-status info", text:"Yükleniyor…" });
  root.append(status);
  refreshCreditInfo?.().catch(() => {});

  try {
    switch (tool) {
      case "merge":    return await toolMerge(root, status);
      case "split":    return await toolSplit(root, status);
      case "rotate":   return await toolRotate(root, status);
      case "extract":  return await toolExtract(root, status);
      case "reorder":  return await toolReorder(root, status);
      case "watermark":return await toolWatermark(root, status);
      case "compress": return await toolCompress(root, status);
      case "convert": {
        const p = location.pathname;
        if (p.includes("jpg-to-pdf")) return await toolJpgToPdf(root, status);
        if (p.includes("pdf-to-jpg")) return await toolPdfToJpg(root, status);
        return await toolJpgToPdf(root, status);
      }
      case "protect":
      case "unlock":
        return toolNotSupported(root, status, "Güçlü PDF şifreleme/çözme için sunucu modülü gerekir. Pro planında yakında aktif olacak.");
      default:
        return toolNotSupported(root, status, "Bu araç için UI oluşturulamadı. data-tool veya meta[name=tool] kontrol edin.");
    }
    setStatus(status, "Hazır", "info");
  } catch(err) {
    console.error("[tool-page] main:", err);
    setStatus(status, err.message || "Beklenmeyen hata", "error");
    window.toast?.("Bir hata oluştu.", "error", 5000);
  }
}

document.addEventListener("DOMContentLoaded", main, { once: true });
