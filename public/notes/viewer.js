// Notevisning / scenemodus med Pencil-notater.
//
// Viser alle filene (PDF, bilde, tekst) i setlistens rekkefølge i fullskjerm.
//  - Apple Pencil tegner alltid. Fingeren blar (sveip, eller trykk i venstre/høyre kant).
//  - Med mus/styreflate: slå på «Tegn» for å tegne, ellers blar man med pilknappene.
//  - Taster/pedal: → ↓ mellomrom PageDown = neste, ← ↑ PageUp = forrige, Esc = lukk.
// Notatene lagres per side i Firestore (window.cloud) og synkroniseres med bandet.
//
// Koordinatene i notatene er normalisert (0–1) til siden, så de passer uansett
// skjermstørrelse – og i noteheftet (se buildSongbook i app.js).

const PDFJS = '/vendor/pdfjs/';
const A4 = [595.28, 841.89];
// Strekstørrelser (andel av sidebredden). Hver strek lagrer sin egen bredde (w),
// så iPad-appen og noteheftet viser samme størrelse. Middels er standard.
const SIZES = {
  pen: [
    { name: 'Tynn', w: 0.0018, dot: 4 },
    { name: 'Middels', w: 0.0032, dot: 7 },
    { name: 'Tykk', w: 0.0058, dot: 11 },
  ],
  marker: [
    { name: 'Smal', w: 0.012, dot: 8 },
    { name: 'Middels', w: 0.022, dot: 13 },
    { name: 'Bred', w: 0.036, dot: 19 },
  ],
};
const SIZE_KEY = 'setlistlive.inksize';
const TOOLS_KEY = 'setlistlive.tools'; // om verktøylinjen i scenemodus er åpen
const MARKER_COLOR = '#ffd400';
const COLORS = [
  { name: 'Rød', value: '#e5243b' },
  { name: 'Blå', value: '#1f6feb' },
  { name: 'Svart', value: '#111111' },
];

let pdfjsLib = null;
async function loadPdfJs() {
  if (!pdfjsLib) {
    pdfjsLib = await import(`${PDFJS}pdf.min.mjs`);
    pdfjsLib.GlobalWorkerOptions.workerSrc = `${PDFJS}pdf.worker.min.mjs`;
  }
  return pdfjsLib;
}

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;

/* ---------- Tegning av streker (brukes for både lagrede og pågående streker) ---------- */

// Strekene tegnes som myke kurver gjennom midtpunktene mellom målepunktene
// (samme som iPad-appen). Hver bit av en pennestrek får bredde etter trykket.
function drawStroke(ctx, st, W, H) {
  const p = st.p;
  if (!p || p.length < 3) return;
  const n = Math.floor(p.length / 3);
  const X = (k) => p[k * 3] * W;
  const Y = (k) => p[k * 3 + 1] * H;
  const midX = (k) => (X(k) + X(k + 1)) / 2;
  const midY = (k) => (Y(k) + Y(k + 1)) / 2;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (st.t === 'marker') {
    ctx.globalAlpha = 0.38;
    ctx.globalCompositeOperation = 'multiply';
    ctx.strokeStyle = st.c || MARKER_COLOR;
    ctx.lineWidth = st.w * W;
    ctx.beginPath();
    ctx.moveTo(X(0), Y(0));
    if (n === 1) ctx.lineTo(X(0) + 0.01, Y(0));
    else if (n === 2) ctx.lineTo(X(1), Y(1));
    else for (let k = 1; k < n - 1; k++) ctx.quadraticCurveTo(X(k), Y(k), k === n - 2 ? X(n - 1) : midX(k), k === n - 2 ? Y(n - 1) : midY(k));
    ctx.stroke();
  } else {
    ctx.strokeStyle = st.c;
    ctx.fillStyle = st.c;
    const width = (pressure) => st.w * W * (0.4 + 0.8 * pressure);
    if (n === 1) {
      ctx.beginPath();
      ctx.arc(X(0), Y(0), width(p[2]) / 2, 0, Math.PI * 2);
      ctx.fill();
    } else if (n === 2) {
      ctx.lineWidth = width((p[2] + p[5]) / 2);
      ctx.beginPath();
      ctx.moveTo(X(0), Y(0));
      ctx.lineTo(X(1), Y(1));
      ctx.stroke();
    } else {
      for (let k = 1; k < n - 1; k++) {
        ctx.lineWidth = width(p[k * 3 + 2]);
        ctx.beginPath();
        if (k === 1) ctx.moveTo(X(0), Y(0));
        else ctx.moveTo(midX(k - 1), midY(k - 1));
        if (k === n - 2) ctx.quadraticCurveTo(X(k), Y(k), X(n - 1), Y(n - 1));
        else ctx.quadraticCurveTo(X(k), Y(k), midX(k), midY(k));
        ctx.stroke();
      }
    }
  }
  ctx.restore();
}

/* ---------- Visningen ---------- */

/**
 * @param opts.sl          setlisten
 * @param opts.startFileId åpne på denne filen (valgfritt)
 * @param opts.fileKind    (type, navn) -> 'pdf' | 'image' | 'text' | null
 * @param opts.textLayout  (tekst) -> sider med linjer (samme oppsett som noteheftet)
 */
/** Fjerner punkter som ligger tettere enn `minPx` (sidepiksler) fra forrige beholdte punkt –
    pennen gir opptil 240 punkter i sekundet, langt flere enn som synes. Første og siste punkt
    beholdes alltid, og punkter der trykket endrer seg merkbart. */
export function thinPoints(p, W, H, minPx) {
  if (p.length <= 6) return p;
  const out = p.slice(0, 3);
  for (let i = 3; i < p.length - 3; i += 3) {
    const j = out.length - 3;
    if (Math.hypot((p[i] - out[j]) * W, (p[i + 1] - out[j + 1]) * H) >= minPx || Math.abs(p[i + 2] - out[j + 2]) >= 0.08) {
      out.push(p[i], p[i + 1], p[i + 2]);
    }
  }
  out.push(p[p.length - 3], p[p.length - 2], p[p.length - 1]);
  return out;
}

// Firestore tillater maks 1 MiB per dokument (én side med notater) og 3000 streker (reglene)
const noteBytes = (list) => list.reduce((n, st) => n + 80 + st.p.length * 8, 0);
const NOTE_WARN = 800000;
const NOTE_THIN = 900000;
const NOTE_MAX = 1000000;
const MAX_STROKES = 3000;

export async function openViewer({ sl, startFileId = null, startItemId = null, fileKind, textLayout }) {
  const cloud = window.cloud;
  const fine = window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  const root = document.createElement('div');
  root.className = 'viewer';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'Notevisning');
  root.innerHTML = `
    <header class="viewer-bar">
      <div class="vtab vtab-left">
        <button type="button" class="vbtn vtab-btn" data-v="close" aria-label="Lukk">✕</button>
        <button type="button" class="viewer-title" data-v="songs" aria-haspopup="true" aria-expanded="false" title="Hopp til en annen låt">
          <b></b><small></small>
        </button>
      </div>
      <div class="vtab vtab-right">
        <span class="viewer-count"></span>
        <button type="button" class="vbtn vtab-btn edit-btn" data-v="edit" aria-expanded="false" aria-controls="viewerTools" title="Penn og verktøy" aria-label="Penn og verktøy">✎</button>
      </div>
      <div class="viewer-tools" id="viewerTools" role="toolbar" aria-label="Notatverktøy" hidden>
        ${fine ? '<button type="button" class="vbtn draw-toggle" data-v="draw" aria-pressed="false" title="Tegn med musen">✎ Tegn</button>' : ''}
        <button type="button" class="vbtn pen-btn on" data-v="pen" aria-haspopup="true" aria-expanded="false" title="Penn (trykk igjen for farge)" aria-label="Penn"><span class="pen-dot"></span><span class="pen-caret" aria-hidden="true">▾</span></button>
        <button type="button" class="vbtn tool" data-tool="marker" title="Markør" aria-label="Markør">▮</button>
        <button type="button" class="vbtn tool" data-tool="eraser" title="Viskelær" aria-label="Viskelær">⌫</button>
        <button type="button" class="vbtn size-btn" data-v="size" aria-haspopup="true" aria-expanded="false" title="Strekstørrelse" aria-label="Strekstørrelse"><span class="size-dot"></span></button>
        <button type="button" class="vbtn" data-v="undo" title="Angre" aria-label="Angre">↶</button>
      </div>
      <div class="size-pop" role="menu" aria-label="Strekstørrelse" hidden></div>
      <div class="size-pop color-pop" role="menu" aria-label="Pennefarge" hidden></div>
    </header>
    <div class="viewer-stage">
      <div class="viewer-page">
        <canvas class="vc-page"></canvas>
        <canvas class="vc-ink"></canvas>
        <canvas class="vc-live"></canvas>
      </div>
      <button type="button" class="viewer-nav prev" data-v="prev" aria-label="Forrige side">‹</button>
      <button type="button" class="viewer-nav next" data-v="next" aria-label="Neste side">›</button>
      <p class="viewer-msg">Henter noter …</p>
      <div class="viewer-zoom" role="group" aria-label="Zoom">
        <button type="button" class="vbtn" data-v="zoomout" aria-label="Zoom ut" title="Zoom ut (−)">−</button>
        <button type="button" class="vbtn zoom-level" data-v="zoomreset" title="Tilpass siden (0)">100 %</button>
        <button type="button" class="vbtn" data-v="zoomin" aria-label="Zoom inn" title="Zoom inn (+)">+</button>
      </div>
      <button type="button" class="viewer-back" data-v="back" hidden></button>
      <div class="viewer-songs" role="dialog" aria-label="Låter i setlisten" hidden>
        <p class="viewer-songs-head">Hopp til låt</p>
        <ol></ol>
      </div>
    </div>`;
  document.body.appendChild(root);
  document.body.classList.add('viewer-open');

  const $ = (sel) => root.querySelector(sel);
  const stage = $('.viewer-stage');
  const pageEl = $('.viewer-page');
  const cPage = $('.vc-page');
  const cInk = $('.vc-ink');
  const cLive = $('.vc-live');
  const msg = $('.viewer-msg');

  let pages = [];
  let current = 0;
  let strokes = [];
  let undo = [];
  let tool = 'pen';
  let color = COLORS[0].value;
  let mouseDraw = false;
  let sizeIdx = { pen: 1, marker: 1 };
  try {
    const saved = JSON.parse(localStorage.getItem(SIZE_KEY) || 'null');
    if (saved) for (const t of ['pen', 'marker']) if (SIZES[t][saved[t]]) sizeIdx[t] = saved[t];
  } catch (_) {}
  const sizeFor = (t) => SIZES[t][sizeIdx[t]];
  let drawing = null; // pågående strek
  let erasing = false;
  let saveTimer = 0;
  let dirty = false;
  let unwatch = () => {};
  let renderToken = 0;
  let renderTask = null; // pågående PDF-tegning (avbrytes ved ny side)
  let savePage = null; // siden notatene i `strokes` hører til
  let loaded = false; // notatene for siden er lastet – før det kan man ikke tegne (ellers kan lagrede notater overskrives)
  let size = { w: 1, h: 1, dpr: 1, res: 1 };
  // Zoom: siden forstørres med CSS (translate + scale rundt midten). Pennen treffer riktig
  // fordi punktene måles mot den forstørrede flaten (getBoundingClientRect).
  let zoom = 1;
  let tx = 0;
  let ty = 0;
  let sharpenTimer = 0;
  let closed = false;
  let wakeLock = null;

  /* ----- Bygg sidelisten i setlistens rekkefølge ----- */
  const pdfDocs = new Map();
  const images = new Map();
  const texts = new Map();

  // Filene hentes i rekkefølge etter avstand fra siden man åpner: først den, så nabolåtene
  // utover. Siden vises så snart den er klar; resten kommer til mens man ser på den.
  let loading = true;
  let shown = false;

  function fileSlots() {
    const slots = [];
    let n = 0;
    for (const [idx, item] of sl.items.entries()) {
      if (item.type !== 'song') continue;
      n++;
      if (!(item.files || []).length) continue;
      const nextSong = sl.items.slice(idx + 1).find((i) => i.type === 'song');
      for (const f of item.files) slots.push({ n, item, next: nextSong?.title || '', file: f, pages: null });
    }
    return slots;
  }

  async function loadSlot(slot) {
    const f = slot.file;
    const kind = fileKind(f.type, f.name);
    let count = 0;
    try {
      const blob = await cloud.fetchFile(f.id);
      if (kind === 'pdf') {
        const lib = await loadPdfJs();
        const pdf = await lib.getDocument({
          data: new Uint8Array(await blob.arrayBuffer()),
          cMapUrl: `${PDFJS}cmaps/`,
          cMapPacked: true,
          standardFontDataUrl: `${PDFJS}standard_fonts/`,
          isEvalSupported: false,
        }).promise;
        if (closed) return pdf.destroy?.();
        pdfDocs.set(f.id, pdf);
        count = pdf.numPages;
      } else if (kind === 'image') {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.src = url;
        await img.decode();
        images.set(f.id, img);
        count = 1;
      } else if (kind === 'text') {
        const layout = textLayout(await blob.text());
        texts.set(f.id, layout);
        count = layout.length;
      }
    } catch (err) {
      console.warn('Kunne ikke laste', f.name, err);
    }
    slot.pages = Array.from({ length: count }, (_, i) => ({
      song: slot.n, itemId: slot.item.id, title: slot.item.title || '–', next: slot.next, file: f, kind, index: i,
    }));
  }

  async function buildPages() {
    const slots = fileSlots();
    if (!slots.length) return;
    let first = startItemId ? slots.findIndex((s) => s.item.id === startItemId) : startFileId ? slots.findIndex((s) => s.file.id === startFileId) : 0;
    if (first < 0) first = 0;
    // Den åpnede filen først, så annenhver vei utover: +1, −1, +2, −2 …
    const order = [first];
    for (let d = 1; order.length < slots.length; d++) {
      if (first + d < slots.length) order.push(first + d);
      if (first - d >= 0) order.push(first - d);
    }
    let done = 0;
    for (const k of order) {
      if (closed) return;
      if (!shown) msg.textContent = `Henter noter … ${done + 1}/${slots.length}`;
      await loadSlot(slots[k]);
      done++;
      if (closed) return;
      // Bygg sidelisten på nytt i setlistens rekkefølge – gjeldende side beholdes
      const cur = pages[current];
      pages = slots.flatMap((s) => s.pages || []);
      loading = done < slots.length;
      if (!shown) {
        if (!slots[k].pages.length) continue;
        shown = true;
        msg.hidden = true;
        showPage(pages.indexOf(slots[k].pages[0]));
      } else {
        current = Math.max(0, pages.indexOf(cur));
        updateHeader(pages[current]);
        if (!songsPanel.hidden) renderSongList();
        prerender(); // en naboside kan ha kommet til
      }
    }
    loading = false;
    if (shown) updateHeader(pages[current]);
  }

  /* ----- Størrelse og tegning av siden ----- */

  function aspectOf(pg) {
    if (pg.kind === 'pdf') return pg.aspect || 1 / Math.SQRT2;
    if (pg.kind === 'image') {
      const img = images.get(pg.file.id);
      return img.naturalWidth / img.naturalHeight;
    }
    return A4[0] / A4[1];
  }

  /** Sidens størrelse på skjermen (CSS-piksler) og pikseltetthet. */
  function fit(pg) {
    const r = stage.getBoundingClientRect();
    const a = aspectOf(pg);
    const w = Math.max(1, Math.min(r.width - 16, (r.height - 16) * a));
    return { w, h: w / a, dpr: Math.min(window.devicePixelRatio || 1, 2) };
  }

  // Ferdigtegnede sider (gjeldende side og naboene), så det går fort å bla.
  // Bare tre om gangen – iPad/Safari har en minnegrense for canvas.
  const bitmaps = new Map(); // side (objekt) -> { promise, canvas, task, dead } – indeksene flytter seg mens filene lastes
  const freeCanvas = (c) => {
    if (c) {
      c.width = 0; // gir minnet tilbake med en gang (Safari rydder ellers sent)
      c.height = 0;
    }
  };

  function dropBitmap(pg) {
    const e = bitmaps.get(pg);
    if (!e) return;
    bitmaps.delete(pg);
    e.dead = true;
    try {
      e.task?.cancel();
    } catch (_) {}
    freeCanvas(e.canvas);
  }

  function clearBitmaps() {
    for (const pg of [...bitmaps.keys()]) dropBitmap(pg);
  }

  /** Tegner side i (i full side-størrelse) – én gang, og gjenbrukes til siden er langt unna. */
  function getBitmap(i) {
    const pg = pages[i];
    const known = bitmaps.get(pg);
    if (known) return known.promise;
    const e = { canvas: null, task: null, dead: false };
    const gone = () => Object.assign(new Error('avbrutt'), { name: 'RenderingCancelledException' });
    e.promise = (async () => {
      let pdfPage = null;
      if (pg.kind === 'pdf') {
        pdfPage = await pdfDocs.get(pg.file.id).getPage(pg.index + 1);
        const vp = pdfPage.getViewport({ scale: 1 });
        pg.aspect = vp.width / vp.height;
      }
      if (e.dead) throw gone();
      const { w, h, dpr } = fit(pg);
      const c = (e.canvas = document.createElement('canvas'));
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
      if (pg.kind === 'pdf') {
        e.task = pdfPage.render({ canvasContext: ctx, viewport: pdfPage.getViewport({ scale: c.width / pdfPage.getViewport({ scale: 1 }).width }) });
        await e.task.promise;
        e.task = null;
      } else if (pg.kind === 'image') {
        ctx.drawImage(images.get(pg.file.id), 0, 0, c.width, c.height);
      } else {
        drawTextPage(ctx, texts.get(pg.file.id)[pg.index], pg, c.width / A4[0]);
      }
      if (e.dead) throw gone();
      return { canvas: c, w, h, dpr };
    })();
    e.promise.catch((err) => {
      if (err?.name !== 'RenderingCancelledException') console.warn(err);
      if (bitmaps.get(pg) === e) dropBitmap(pg);
    });
    bitmaps.set(pg, e);
    return e.promise;
  }

  // Tegn nabosidene i bakgrunnen (neste først) når siden står stille
  let prerenderTimer = 0;
  function prerender() {
    clearTimeout(prerenderTimer);
    prerenderTimer = setTimeout(async () => {
      for (const i of [current + 1, current - 1]) {
        if (closed || i < 0 || i >= pages.length) continue;
        try {
          await getBitmap(i);
        } catch (_) {}
      }
    }, 30);
  }

  function setCanvasSize(c, wpx, hpx) {
    if (c.width !== wpx || c.height !== hpx) {
      c.width = wpx;
      c.height = hpx;
    } else {
      c.getContext('2d').clearRect(0, 0, wpx, hpx);
    }
  }

  function showBitmap(src, s) {
    size = s;
    pageEl.style.width = `${s.w}px`;
    pageEl.style.height = `${s.h}px`;
    for (const c of [cPage, cInk, cLive]) setCanvasSize(c, src.width, src.height);
    cPage.getContext('2d').drawImage(src, 0, 0);
    redrawInk();
    drawLive();
  }

  function updateHeader(pg) {
    $('.viewer-title b').textContent = `${pg.song}. ${pg.title} ▾`;
    $('.viewer-title small').textContent = pg.next ? `Neste: ${pg.next}` : 'Siste låt';
    $('.viewer-count').textContent = `${current + 1}/${pages.length}${loading ? ' …' : ''}`;
    root.querySelector('[data-v="prev"]').disabled = current === 0;
    root.querySelector('[data-v="next"]').disabled = current === pages.length - 1;
  }

  async function render() {
    const pg = pages[current];
    if (!pg) return;
    const i = current;
    const token = ++renderToken;
    if (renderTask) renderTask.cancel(); // en skarpere zoom-tegning som ikke lenger trengs
    updateHeader(pg);
    // Fjern sider som er langt unna, så minnet holder
    for (const k of [...bitmaps.keys()]) if (Math.abs(pages.indexOf(k) - i) > 1) dropBitmap(k);

    let bm;
    try {
      bm = await getBitmap(i);
    } catch (_) {
      return;
    }
    if (token !== renderToken) return;
    if (zoom <= 1.01) {
      showBitmap(bm.canvas, { w: bm.w, h: bm.h, dpr: bm.dpr, res: bm.dpr });
      prerender();
      return;
    }

    // Zoomet: tegn skarpere – med tak på antall piksler (Safari har en minnegrense for canvas)
    const { w, h, dpr } = bm;
    const res = dpr * Math.min(zoom, Math.max(1, Math.sqrt(12e6 / (w * h * dpr * dpr))));
    if (Math.abs(res - size.res) < 0.05 && size.w === w) return;
    if (pg.kind !== 'pdf') {
      // Bilder og tekst: tegn rett inn i sidelerretet
      const off = document.createElement('canvas');
      off.width = Math.round(w * res);
      off.height = Math.round(h * res);
      const ctx = off.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, off.width, off.height);
      if (pg.kind === 'image') ctx.drawImage(images.get(pg.file.id), 0, 0, off.width, off.height);
      else drawTextPage(ctx, texts.get(pg.file.id)[pg.index], pg, off.width / A4[0]);
      showBitmap(off, { w, h, dpr, res });
      freeCanvas(off);
      return;
    }
    const pdfPage = await pdfDocs.get(pg.file.id).getPage(pg.index + 1);
    if (token !== renderToken) return;
    const off = document.createElement('canvas');
    off.width = Math.round(w * res);
    off.height = Math.round(h * res);
    const ctx = off.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, off.width, off.height);
    const task = (renderTask = pdfPage.render({ canvasContext: ctx, viewport: pdfPage.getViewport({ scale: off.width / pdfPage.getViewport({ scale: 1 }).width }) }));
    try {
      await task.promise;
      if (token === renderToken && zoom > 1.01) showBitmap(off, { w, h, dpr, res });
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') console.warn(err);
    } finally {
      if (renderTask === task) renderTask = null;
      freeCanvas(off);
    }
  }

  /* ----- Zoom ----- */

  const zoomLabel = $('.zoom-level');

  function clampPan() {
    const r = stage.getBoundingClientRect();
    const maxX = Math.max(0, (size.w * zoom - r.width) / 2 + 12);
    const maxY = Math.max(0, (size.h * zoom - r.height) / 2 + 12);
    tx = Math.min(maxX, Math.max(-maxX, tx));
    ty = Math.min(maxY, Math.max(-maxY, ty));
  }

  function applyZoom() {
    clampPan();
    pageEl.style.transform = zoom > 1.001 || tx || ty ? `translate(${tx}px, ${ty}px) scale(${zoom})` : '';
    root.classList.toggle('zoomed', zoom > 1.01);
    zoomLabel.textContent = `${Math.round(zoom * 100)} %`;
    // Ny oppløsning når zoomen har roet seg
    clearTimeout(sharpenTimer);
    sharpenTimer = setTimeout(() => {
      const want = size.dpr * Math.min(zoom, Math.max(1, Math.sqrt(12e6 / (size.w * size.h * size.dpr * size.dpr))));
      if (Math.abs(want - size.res) > 0.05 && !drawing) render();
    }, 300);
  }

  /** Zoomer til `z`, med punktet (cx, cy) på skjermen stående stille. */
  function zoomAt(z, cx, cy) {
    const next = Math.min(4, Math.max(1, z));
    const r = stage.getBoundingClientRect();
    const midX = r.left + r.width / 2;
    const midY = r.top + r.height / 2;
    if (cx == null) {
      cx = midX;
      cy = midY;
    }
    // Punktets plass i siden (uforstørret, fra sidens midte)
    const ux = (cx - midX - tx) / zoom;
    const uy = (cy - midY - ty) / zoom;
    zoom = next;
    tx = cx - midX - ux * zoom;
    ty = cy - midY - uy * zoom;
    if (zoom <= 1.001) {
      zoom = 1;
      tx = 0;
      ty = 0;
    }
    applyZoom();
  }

  function resetZoom() {
    zoom = 1;
    tx = 0;
    ty = 0;
    pageEl.style.transform = '';
    root.classList.remove('zoomed');
    zoomLabel.textContent = '100 %';
  }

  // Samme oppsett som tekstsidene i noteheftet (textLayout i app.js)
  function drawTextPage(ctx, layout, pg, k) {
    ctx.save();
    ctx.scale(k, k);
    ctx.fillStyle = '#111';
    if (layout.title) {
      ctx.font = 'bold 16px Helvetica, Arial, sans-serif';
      ctx.fillText(`${pg.song}. ${pg.title}`, 50, A4[1] - (A4[1] - 60));
    }
    ctx.font = '10.5px "Courier New", Courier, monospace';
    for (const row of layout.rows) ctx.fillText(row.text.slice(0, 90), 50, A4[1] - row.y);
    ctx.restore();
  }

  function redrawInk() {
    const ctx = cInk.getContext('2d');
    ctx.clearRect(0, 0, cInk.width, cInk.height);
    for (const st of strokes) drawStroke(ctx, st, cInk.width, cInk.height);
  }

  /* ----- Laste og lagre notater for siden ----- */

  // Notatene hentes via sanntidslytteren: først fra lokal lagring (straks), så fra serveren.
  // Siden vises uten å vente på nettet; tegning åpnes når vi vet hva som ligger der fra før.
  function showPage(i) {
    flushSave(); // lagres i bakgrunnen – sidebyttet venter ikke på nettet
    unwatch();
    current = Math.max(0, Math.min(pages.length - 1, i));
    resetZoom();
    strokes = [];
    undo = [];
    loaded = false;
    dirty = false;
    const pg = pages[current];
    savePage = pg;
    unwatch = cloud.watchAnnotations(pg.file.id, pg.index, (remote, meta = {}) => {
      if (pages[current] !== pg) return;
      if (loaded && (drawing || dirty)) return; // egne endringer går foran
      // Ikke i lokal lagring ennå: vent på serveren, ellers kan lagrede notater overskrives
      if (!loaded && meta.fromCache && !meta.exists) return;
      strokes = remote;
      loaded = true;
      redrawInk();
    });
    redrawInk();
    // Varm opp notatene for nabosidene, så de ligger lokalt når man blar dit
    for (const k of [current + 1, current - 1]) {
      const n = pages[k];
      if (n) cloud.loadAnnotations(n.file.id, n.index).catch(() => {});
    }
    return render().catch((err) => console.warn(err));
  }

  function scheduleSave() {
    dirty = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, 700);
  }

  /** Lagrer notatene for siden de hører til. Venter ikke på serveren: Firestore legger
      endringen i lokal lagring med en gang og sender den når nettet tillater det. */
  function flushSave() {
    clearTimeout(saveTimer);
    if (!dirty || !savePage) return Promise.resolve();
    dirty = false;
    const pg = savePage;
    let data = strokes;
    if (noteBytes(data) > NOTE_THIN) {
      // Nær grensen: tynn ut alle strekene på siden litt mer (synes ikke)
      data = data.map((st) => ({ ...st, p: thinPoints(st.p, size.w, size.h, 1) }));
      if (pages[current] === pg) strokes = data;
    }
    const bytes = noteBytes(data);
    if (bytes > NOTE_MAX || data.length > MAX_STROKES) {
      showNote('For mange notater på denne siden til at de kan lagres. Visk ut noe (eller angre), så lagres siden igjen.', 8000);
      return Promise.resolve();
    }
    if (bytes > NOTE_WARN) showNote('Denne siden er snart full av notater – visk gjerne ut det du ikke trenger.', 5000);
    return cloud.saveAnnotations(pg.file.id, pg.index, data).catch((err) => {
      if (savePage === pg && !dirty) dirty = true; // prøv igjen ved neste lagring
      showNote(`Notatene ble ikke lagret: ${err.message}`, 4000);
    });
  }

  let noteTimer = 0;
  function showNote(text, ms) {
    msg.textContent = text;
    msg.hidden = false;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => (msg.hidden = true), ms);
  }

  function go(delta) {
    const to = current + delta;
    if (to < 0 || to >= pages.length || drawing) return;
    showPage(to);
  }

  /* ----- Låtoversikt: hopp til en annen låt ----- */

  const songsPanel = $('.viewer-songs');
  const backBtn = $('.viewer-back');
  let backTo = null;
  let backTimer = 0;

  function renderSongList() {
    const pg = pages[current];
    let n = 0;
    songsPanel.querySelector('ol').innerHTML = sl.items
      .map((item) => {
        if (item.type === 'break') return `<li class="vs-break">${esc(item.title || 'Pause')}</li>`;
        n++;
        const has = pages.some((p) => p.itemId === item.id);
        const waiting = !has && loading && (item.files || []).length;
        const cur = pg && pg.itemId === item.id;
        return `<li><button type="button" class="vs-song${cur ? ' current' : ''}" data-jump="${esc(item.id)}" ${has ? '' : 'disabled'}>
            <span class="vs-n">${n}</span><span class="vs-t">${esc(item.title || '–')}</span>
            ${item.key ? `<span class="vs-k">${esc(item.key)}</span>` : ''}
            ${has ? '' : `<span class="vs-none">${waiting ? 'laster …' : 'ingen noter'}</span>`}
          </button></li>`;
      })
      .join('');
  }

  function toggleSongs(open = songsPanel.hidden) {
    songsPanel.hidden = !open;
    $('.viewer-title').setAttribute('aria-expanded', open);
    if (open) {
      renderSongList();
      songsPanel.querySelector('.current')?.scrollIntoView({ block: 'center' });
      songsPanel.querySelector('.current, [data-jump]:not([disabled])')?.focus();
    }
  }

  function jumpToItem(itemId) {
    const to = pages.findIndex((p) => p.itemId === itemId);
    if (to < 0) return;
    const from = pages[current];
    toggleSongs(false);
    if (from && from.itemId !== itemId) {
      backTo = from;
      backBtn.textContent = `↩ Tilbake til ${from.song}. ${from.title}`;
      backBtn.hidden = false;
      clearTimeout(backTimer);
      backTimer = setTimeout(() => (backBtn.hidden = true), 7000);
    }
    showPage(to);
  }

  /* ----- Penn, markør og viskelær ----- */

  const point = (e) => {
    const r = cInk.getBoundingClientRect();
    return [
      round(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), 4),
      round(Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)), 4),
      round(e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.5, 2),
    ];
  };

  function eraseAt(e) {
    const [x, y] = point(e);
    const W = size.w;
    const H = size.h;
    const radius = 14 / zoom; // piksler på skjermen, uansett zoom
    const before = strokes.length;
    const keep = strokes.filter((st) => {
      for (let i = 0; i < st.p.length; i += 3) {
        if (Math.hypot((st.p[i] - x) * W, (st.p[i + 1] - y) * H) < radius + (st.w * W) / 2) return false;
      }
      return true;
    });
    if (keep.length !== before) {
      strokes = keep;
      redrawInk();
      scheduleSave();
    }
  }

  function drawLive() {
    const ctx = cLive.getContext('2d');
    ctx.clearRect(0, 0, cLive.width, cLive.height);
    if (drawing) drawStroke(ctx, drawing, cLive.width, cLive.height);
  }

  let nav = null; // sveip med finger/mus

  pageEl.addEventListener('pointerdown', (e) => {
    const draws = e.pointerType === 'pen' || (e.pointerType === 'mouse' && mouseDraw && e.button === 0);
    if (e.pointerType === 'pen') {
      penSeen = true;
      lastPen = performance.now();
    }
    if (draws) {
      e.preventDefault();
      if (!loaded) return;
      pageEl.setPointerCapture(e.pointerId);
      // Håndflaten som hviler på skjermen skal ikke flytte siden mens pennen tegner
      pan = null;
      pinch = null;
      nav = null;
      undo.push(strokes.slice());
      if (undo.length > 50) undo.shift();
      if (tool === 'eraser') {
        erasing = true;
        eraseAt(e);
        return;
      }
      drawing = tool === 'marker'
        ? { t: 'marker', c: MARKER_COLOR, w: sizeFor('marker').w, p: point(e) }
        : { t: 'pen', c: color, w: sizeFor('pen').w, p: point(e) };
      drawLive();
      return;
    }
  });

  pageEl.addEventListener('pointermove', (e) => {
    if (erasing) return eraseAt(e);
    if (!drawing) return;
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of events.length ? events : [e]) drawing.p.push(...point(ev));
    drawLive();
  });

  function endDraw() {
    if (erasing) {
      erasing = false;
      if (undo.length && undo[undo.length - 1].length === strokes.length) undo.pop(); // ingenting ble visket
      return;
    }
    if (!drawing) return;
    lastPen = performance.now();
    drawing.p = thinPoints(drawing.p, size.w, size.h, 0.6 / zoom);
    strokes = [...strokes, drawing];
    drawing = null;
    drawLive();
    redrawInk();
    scheduleSave();
  }
  pageEl.addEventListener('pointerup', endDraw);
  pageEl.addEventListener('pointercancel', endDraw);

  // Fingre (og mus når «Tegn» er av): sveip/trykk i kantene blar, to fingre zoomer,
  // én finger flytter siden når den er zoomet, dobbelttrykk zoomer inn/ut.
  const fingers = new Map(); // pointerId -> { x, y }
  // Håndflate: når Apple Pencil er i bruk, blar ikke fingertrykk i kantene (håndflaten som
  // legges ned før pennen treffer, ga utilsiktede sidebytter). Sveip blar fortsatt, men ikke
  // rett etter at pennen har vært i bruk.
  let penSeen = false;
  let lastPen = 0;
  let pinch = null;
  let pan = null;
  let lastTap = null;

  const isDrawPointer = (e) => e.pointerType === 'pen' || (e.pointerType === 'mouse' && mouseDraw);

  function startPinch() {
    const [a, b] = [...fingers.values()];
    pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, zoom, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, tx, ty };
    nav = null;
    pan = null;
  }

  stage.addEventListener('pointerdown', (e) => {
    if (isDrawPointer(e) || drawing || erasing) return; // pennen tegner; håndflaten ignoreres
    if (e.target.closest('button, .viewer-songs')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try {
      stage.setPointerCapture(e.pointerId);
    } catch (_) {}
    if (fingers.size === 2) return startPinch();
    if (fingers.size > 2) return;
    nav = { id: e.pointerId, x: e.clientX, y: e.clientY, onPage: !!e.target.closest('.viewer-page') };
    if (zoom > 1.01) pan = { id: e.pointerId, x: e.clientX, y: e.clientY, tx, ty };
  });

  stage.addEventListener('pointermove', (e) => {
    const f = fingers.get(e.pointerId);
    if (!f) return;
    f.x = e.clientX;
    f.y = e.clientY;
    if (pinch && fingers.size >= 2) {
      const [a, b] = [...fingers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      // Zoom rundt startpunktet mellom fingrene, og flytt med fingrene
      zoom = pinch.zoom;
      tx = pinch.tx;
      ty = pinch.ty;
      zoomAt(pinch.zoom * (dist / pinch.dist), pinch.mx, pinch.my);
      tx += mx - pinch.mx;
      ty += my - pinch.my;
      applyZoom();
      return;
    }
    if (pan && pan.id === e.pointerId) {
      tx = pan.tx + (e.clientX - pan.x);
      ty = pan.ty + (e.clientY - pan.y);
      applyZoom();
    }
  });

  function endFinger(e) {
    if (!fingers.has(e.pointerId)) return;
    fingers.delete(e.pointerId);
    if (pinch) {
      if (fingers.size < 2) {
        pinch = null;
        nav = null; // ikke bla etter en zoom
        const [rest] = [...fingers.entries()];
        pan = rest && zoom > 1.01 ? { id: rest[0], x: rest[1].x, y: rest[1].y, tx, ty } : null;
      }
      return;
    }
    if (pan && pan.id === e.pointerId) pan = null;
    if (!nav || nav.id !== e.pointerId || e.type === 'pointercancel') return;
    const dx = e.clientX - nav.x;
    const dy = e.clientY - nav.y;
    const onPage = nav.onPage;
    nav = null;
    const tap = Math.abs(dx) < 10 && Math.abs(dy) < 10;
    if (tap && onPage) {
      // Dobbelttrykk: zoom inn der man trykker, eller tilbake til hel side
      const now = Date.now();
      if (lastTap && now - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30) {
        lastTap = null;
        return zoom > 1.01 ? zoomAt(1) : zoomAt(2.5, e.clientX, e.clientY);
      }
      lastTap = { t: now, x: e.clientX, y: e.clientY };
    }
    if (zoom > 1.01) return; // zoomet: fingeren flytter siden, blar ikke
    const palmGuard = penSeen && e.pointerType === 'touch';
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) {
      if (palmGuard && performance.now() - lastPen < 700) return;
      return go(dx < 0 ? 1 : -1);
    }
    if (tap && onPage && !palmGuard) {
      const r = stage.getBoundingClientRect();
      const rel = (e.clientX - r.left) / r.width;
      if (rel < 0.3) go(-1);
      else if (rel > 0.7) go(1);
    }
  }
  stage.addEventListener('pointerup', endFinger);
  stage.addEventListener('pointercancel', endFinger);

  // PC: ctrl + hjul (og klyp på styreflaten i Chrome/Edge) zoomer, hjulet flytter når zoomet
  stage.addEventListener(
    'wheel',
    (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        zoomAt(zoom * Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025)), e.clientX, e.clientY);
      } else if (zoom > 1.01) {
        e.preventDefault();
        tx -= e.deltaX;
        ty -= e.deltaY;
        applyZoom();
      }
    },
    { passive: false }
  );
  // Safari på Mac: klyp på styreflaten gir egne «gesture»-hendelser
  let gestureStart = null;
  stage.addEventListener('gesturestart', (e) => {
    e.preventDefault();
    if (fingers.size) return; // berøringsskjerm: håndteres med pekerhendelsene over
    gestureStart = { zoom, x: e.clientX, y: e.clientY };
  });
  stage.addEventListener('gesturechange', (e) => {
    e.preventDefault();
    if (!gestureStart || fingers.size) return;
    zoomAt(gestureStart.zoom * e.scale, gestureStart.x, gestureStart.y);
  });
  stage.addEventListener('gestureend', (e) => {
    e.preventDefault();
    gestureStart = null;
  });
  // Trykk utenfor låtoversikten lukker den (uten å bla eller tegne)
  root.addEventListener(
    'pointerdown',
    (e) => {
      if (songsPanel.hidden || e.target.closest('.viewer-songs') || e.target.closest('[data-v="songs"]')) return;
      toggleSongs(false);
      e.stopPropagation();
      e.preventDefault();
    },
    true
  );


  /* ----- Verktøylinje ----- */

  function setTool(t, c) {
    tool = t;
    if (c) color = c;
    penBtn.classList.toggle('on', tool === 'pen');
    penBtn.querySelector('.pen-dot').style.background = color;
    penBtn.setAttribute('aria-label', `Penn – ${COLORS.find((c) => c.value === color)?.name.toLowerCase() || ''}`);
    if (!colorPop.hidden) renderColorPop();
    root.querySelectorAll('.tool').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
    updateSizeButton();
  }

  /* ----- Verktøylinjen: skjult bak ✎-fanen øverst til høyre (valget huskes) ----- */

  const toolsEl = $('.viewer-tools');
  const editBtn = $('.edit-btn');
  function toggleTools(open = toolsEl.hidden) {
    toolsEl.hidden = !open;
    editBtn.setAttribute('aria-expanded', open);
    editBtn.classList.toggle('on', open);
    if (!open) {
      toggleSizePop(false);
      toggleColorPop(false);
    }
    try {
      localStorage.setItem(TOOLS_KEY, open ? '1' : '0');
    } catch (_) {}
  }

  /* ----- Pennefarge: én knapp, fargene i en meny (trykk på pennen når den er valgt) ----- */

  const penBtn = $('.pen-btn');
  const colorPop = $('.color-pop');

  function renderColorPop() {
    colorPop.innerHTML = `<p class="size-head">Pennefarge</p>${COLORS.map(
      (c) => `<button type="button" role="menuitemradio" class="size-opt${c.value === color ? ' on' : ''}" data-color="${c.value}" aria-checked="${c.value === color}">
          <span class="size-prev"><span class="color-dot" style="background:${c.value}"></span></span>${c.name}</button>`
    ).join('')}`;
  }

  function toggleColorPop(open = colorPop.hidden) {
    colorPop.hidden = !open;
    penBtn.setAttribute('aria-expanded', open);
    if (!open) return;
    toggleSizePop(false);
    renderColorPop();
    const r = penBtn.getBoundingClientRect();
    colorPop.style.top = `${r.bottom + 6}px`;
    colorPop.style.left = `${Math.max(8, Math.min(window.innerWidth - 168, r.left + r.width / 2 - 80))}px`;
  }

  /* ----- Strekstørrelse ----- */

  const sizeBtn = $('.size-btn');
  const sizePop = $('.size-pop');
  // Størrelsen gjelder pennen eller markøren (viskelæret bruker pennens)
  const sizeTool = () => (tool === 'marker' ? 'marker' : 'pen');

  function dotStyle(t, s) {
    const c = t === 'marker' ? MARKER_COLOR : color;
    return t === 'marker'
      ? `width:${Math.round(s.dot * 0.55)}px;height:${s.dot}px;border-radius:2px;background:${c};opacity:.85`
      : `width:${s.dot}px;height:${s.dot}px;border-radius:50%;background:${c}`;
  }

  function updateSizeButton() {
    const t = sizeTool();
    const s = sizeFor(t);
    sizeBtn.querySelector('.size-dot').style.cssText = dotStyle(t, s);
    sizeBtn.title = `Strekstørrelse: ${s.name.toLowerCase()}`;
    if (!sizePop.hidden) renderSizePop();
  }

  function renderSizePop() {
    const t = sizeTool();
    sizePop.innerHTML = `<p class="size-head">${t === 'marker' ? 'Markør' : 'Penn'}</p>${SIZES[t]
      .map(
        (s, i) => `<button type="button" role="menuitemradio" class="size-opt${i === sizeIdx[t] ? ' on' : ''}" data-size="${i}" aria-checked="${i === sizeIdx[t]}">
          <span class="size-prev"><span style="${dotStyle(t, s)}"></span></span>${s.name}</button>`
      )
      .join('')}`;
  }

  function toggleSizePop(open = sizePop.hidden) {
    sizePop.hidden = !open;
    sizeBtn.setAttribute('aria-expanded', open);
    if (!open) return;
    toggleColorPop(false);
    renderSizePop();
    const r = sizeBtn.getBoundingClientRect();
    sizePop.style.top = `${r.bottom + 6}px`;
    sizePop.style.left = `${Math.max(8, Math.min(window.innerWidth - 168, r.left + r.width / 2 - 80))}px`;
  }

  function setSize(i) {
    const t = sizeTool();
    sizeIdx[t] = i;
    try {
      localStorage.setItem(SIZE_KEY, JSON.stringify(sizeIdx));
    } catch (_) {}
    if (tool === 'eraser') setTool('pen');
    updateSizeButton();
    toggleSizePop(false);
  }
  setTool(tool); // viser valgt farge på pennknappen
  try {
    if (localStorage.getItem(TOOLS_KEY) === '1') toggleTools(true);
  } catch (_) {}

  // Trykk utenfor størrelsesvalget lukker det
  root.addEventListener(
    'pointerdown',
    (e) => {
      if (e.target.closest('.size-pop')) return;
      if (!sizePop.hidden && !e.target.closest('[data-v="size"]')) toggleSizePop(false);
      if (!colorPop.hidden && !e.target.closest('[data-v="pen"]')) toggleColorPop(false);
    },
    true
  );

  root.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.color) {
      setTool('pen', b.dataset.color);
      return toggleColorPop(false);
    }
    if (b.dataset.tool) return setTool(b.dataset.tool);
    if (b.dataset.jump) return jumpToItem(b.dataset.jump);
    if (b.dataset.size) return setSize(Number(b.dataset.size));
    switch (b.dataset.v) {
      case 'songs':
        return toggleSongs();
      case 'size':
        return toggleSizePop();
      case 'edit':
        return toggleTools();
      case 'pen':
        // Første trykk velger pennen; trykk på valgt penn åpner fargene
        if (tool !== 'pen') return setTool('pen');
        return toggleColorPop();
      case 'back':
        backBtn.hidden = true;
        if (backTo !== null && pages.includes(backTo)) showPage(pages.indexOf(backTo));
        backTo = null;
        return;
      case 'close':
        return close();
      case 'zoomin':
        return zoomAt(zoom * 1.5);
      case 'zoomout':
        return zoomAt(zoom / 1.5);
      case 'zoomreset':
        return zoomAt(1);
      case 'prev':
        return go(-1);
      case 'next':
        return go(1);
      case 'undo':
        if (undo.length) {
          strokes = undo.pop();
          redrawInk();
          scheduleSave();
        }
        return;
      case 'draw':
        mouseDraw = !mouseDraw;
        b.setAttribute('aria-pressed', mouseDraw);
        b.classList.toggle('on', mouseDraw);
        pageEl.classList.toggle('drawing', mouseDraw);
        return;
    }
  });

  function onKey(e) {
    if (e.target.closest?.('input, textarea')) return;
    if (!songsPanel.hidden && e.key !== 'Escape') return; // piltaster i låtlisten styrer fokus
    // Pedaler sender piltaster, Page Up/Down, mellomrom, Enter eller Backspace.
    // Holdes pedalen/tasten nede, gjentar nettleseren tastetrykket – da blas det bare én side.
    const NEXT = ['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter'];
    const PREV = ['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace'];
    if (NEXT.includes(e.key) || PREV.includes(e.key)) {
      e.preventDefault();
      if (!e.repeat) go(NEXT.includes(e.key) ? 1 : -1);
    }
    else if (e.key === 'Escape' && !sizePop.hidden) toggleSizePop(false);
    else if (e.key === 'Escape' && !colorPop.hidden) toggleColorPop(false);
    else if (e.key === 'Escape') (songsPanel.hidden ? close() : toggleSongs(false));
    else if (e.key === '+' || e.key === '=') (e.preventDefault(), zoomAt(zoom * 1.5));
    else if (e.key === '-') (e.preventDefault(), zoomAt(zoom / 1.5));
    else if (e.key === '0') (e.preventDefault(), zoomAt(1));
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') (e.preventDefault(), root.querySelector('[data-v="undo"]').click());
  }
  document.addEventListener('keydown', onKey);

  let resizeTimer = 0;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resetZoom();
      clearBitmaps();
      render();
    }, 120);
  };
  window.addEventListener('resize', onResize);

  // Skjermlåsen slippes når man bytter app eller låser skjermen – be om den igjen ved retur
  async function keepAwake() {
    if (closed || document.visibilityState !== 'visible' || (wakeLock && !wakeLock.released)) return;
    try {
      wakeLock = await navigator.wakeLock?.request('screen');
    } catch (_) {}
  }
  document.addEventListener('visibilitychange', keepAwake);

  async function close() {
    if (closed) return;
    closed = true;
    flushSave();
    unwatch();
    clearTimeout(prerenderTimer);
    clearBitmaps();
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('visibilitychange', keepAwake);
    for (const img of images.values()) URL.revokeObjectURL(img.src);
    for (const pdf of pdfDocs.values()) pdf.destroy?.();
    try {
      wakeLock?.release();
    } catch (_) {}
    if (document.fullscreenElement === root) document.exitFullscreen?.().catch(() => {});
    root.remove();
    document.body.classList.remove('viewer-open');
  }

  /* ----- Start ----- */

  try {
    root.requestFullscreen?.().catch(() => {});
  } catch (_) {}
  await keepAwake();

  // Ikke vent på alle filene: siden man åpner vises så snart den er hentet
  buildPages()
    .then(() => {
      if (!closed && !pages.length) msg.textContent = 'Ingen noter å vise. Legg til PDF, bilde eller tekst på låtene først.';
    })
    .catch((err) => console.warn(err));

  return { close };
}
