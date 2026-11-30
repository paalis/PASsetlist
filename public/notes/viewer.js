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
export async function openViewer({ sl, startFileId = null, startItemId = null, fileKind, textLayout }) {
  const cloud = window.cloud;
  const fine = window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  const root = document.createElement('div');
  root.className = 'viewer';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'Notevisning');
  root.innerHTML = `
    <header class="viewer-bar">
      <button type="button" class="vbtn" data-v="close" aria-label="Lukk">✕</button>
      <button type="button" class="viewer-title" data-v="songs" aria-haspopup="true" aria-expanded="false" title="Hopp til en annen låt">
        <b></b><small></small>
      </button>
      <div class="viewer-tools" role="toolbar" aria-label="Notatverktøy">
        ${fine ? '<button type="button" class="vbtn draw-toggle" data-v="draw" aria-pressed="false" title="Tegn med musen">✎ Tegn</button>' : ''}
        ${COLORS.map((c, i) => `<button type="button" class="vbtn swatch${i === 0 ? ' on' : ''}" data-color="${c.value}" style="--c:${c.value}" aria-label="Penn ${c.name}" title="Penn – ${c.name.toLowerCase()}"></button>`).join('')}
        <button type="button" class="vbtn tool" data-tool="marker" title="Markør" aria-label="Markør">▮</button>
        <button type="button" class="vbtn tool" data-tool="eraser" title="Viskelær" aria-label="Viskelær">⌫</button>
        <button type="button" class="vbtn size-btn" data-v="size" aria-haspopup="true" aria-expanded="false" title="Strekstørrelse" aria-label="Strekstørrelse"><span class="size-dot"></span></button>
        <button type="button" class="vbtn" data-v="undo" title="Angre" aria-label="Angre">↶</button>
      </div>
      <div class="size-pop" role="menu" aria-label="Strekstørrelse" hidden></div>
      <span class="viewer-count"></span>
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

  async function buildPages() {
    let n = 0;
    const songs = [];
    for (const item of sl.items) {
      if (item.type !== 'song') continue;
      n++;
      if ((item.files || []).length) songs.push({ n, item });
    }
    const total = songs.reduce((t, s) => t + s.item.files.length, 0);
    let done = 0;
    for (const [si, song] of songs.entries()) {
      const nextSong = sl.items.slice(sl.items.indexOf(song.item) + 1).find((i) => i.type === 'song');
      for (const f of song.item.files) {
        msg.textContent = `Henter noter … ${++done}/${total}`;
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
        for (let i = 0; i < count; i++) {
          pages.push({ song: song.n, itemId: song.item.id, title: song.item.title || '–', next: nextSong?.title || '', file: f, kind, index: i });
        }
      }
      if (closed) return;
      void si;
    }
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

  async function render() {
    const pg = pages[current];
    if (!pg) return;
    const token = ++renderToken;
    if (renderTask) {
      renderTask.cancel();
      try {
        await renderTask.promise;
      } catch (_) {}
    }
    if (token !== renderToken) return;
    $('.viewer-title b').textContent = `${pg.song}. ${pg.title} ▾`;
    $('.viewer-title small').textContent = pg.next ? `Neste: ${pg.next}` : 'Siste låt';
    $('.viewer-count').textContent = `${current + 1}/${pages.length}`;
    root.querySelector('[data-v="prev"]').disabled = current === 0;
    root.querySelector('[data-v="next"]').disabled = current === pages.length - 1;

    let pdfPage = null;
    if (pg.kind === 'pdf') {
      pdfPage = await pdfDocs.get(pg.file.id).getPage(pg.index + 1);
      const vp = pdfPage.getViewport({ scale: 1 });
      pg.aspect = vp.width / vp.height;
    }
    if (token !== renderToken) return;

    // Tilpass siden til skjermen
    const r = stage.getBoundingClientRect();
    const a = aspectOf(pg);
    const w = Math.max(1, Math.min(r.width - 16, (r.height - 16) * a));
    const h = w / a;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // Skarpere når siden er zoomet – med tak på antall piksler (Safari har en minnegrense for canvas)
    const res = dpr * Math.min(zoom, Math.max(1, Math.sqrt(12e6 / (w * h * dpr * dpr))));
    size = { w, h, dpr, res };
    pageEl.style.width = `${w}px`;
    pageEl.style.height = `${h}px`;

    // Tegnes ferdig utenfor skjermen først, så siden ikke blinker hvitt ved ny oppløsning
    const off = document.createElement('canvas');
    off.width = Math.round(w * res);
    off.height = Math.round(h * res);
    const ctx = off.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, off.width, off.height);
    if (pg.kind === 'pdf') {
      const vp = pdfPage.getViewport({ scale: off.width / pdfPage.getViewport({ scale: 1 }).width });
      renderTask = pdfPage.render({ canvasContext: ctx, viewport: vp });
      try {
        await renderTask.promise;
      } catch (err) {
        if (err?.name !== 'RenderingCancelledException') console.warn(err);
        return;
      } finally {
        renderTask = null;
      }
    } else if (pg.kind === 'image') {
      ctx.drawImage(images.get(pg.file.id), 0, 0, off.width, off.height);
    } else {
      drawTextPage(ctx, texts.get(pg.file.id)[pg.index], pg, off.width / A4[0]);
    }
    if (token !== renderToken) return;
    for (const c of [cPage, cInk, cLive]) {
      c.width = off.width;
      c.height = off.height;
    }
    cPage.getContext('2d').drawImage(off, 0, 0);
    redrawInk();
    drawLive();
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

  async function showPage(i) {
    await flushSave();
    unwatch();
    current = Math.max(0, Math.min(pages.length - 1, i));
    resetZoom();
    strokes = [];
    undo = [];
    loaded = false;
    const pg = pages[current];
    try {
      await render();
    } catch (err) {
      console.warn(err);
    }
    let remote;
    try {
      remote = await cloud.loadAnnotations(pg.file.id, pg.index);
    } catch (_) {
      remote = null; // ikke lastet – tegning forblir sperret så ingenting overskrives
    }
    if (pages[current] !== pg) return;
    if (remote) {
      strokes = remote;
      loaded = true;
    }
    redrawInk();
    unwatch = cloud.watchAnnotations(pg.file.id, pg.index, (remote) => {
      if (pages[current] !== pg || drawing || dirty) return; // egne endringer går foran
      strokes = remote;
      loaded = true;
      redrawInk();
    });
  }

  function scheduleSave() {
    dirty = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, 700);
  }

  async function flushSave() {
    clearTimeout(saveTimer);
    if (!dirty) return;
    dirty = false;
    const pg = pages[current];
    try {
      await cloud.saveAnnotations(pg.file.id, pg.index, strokes);
    } catch (err) {
      dirty = true;
      msg.textContent = `Notatene ble ikke lagret: ${err.message}`;
      msg.hidden = false;
      setTimeout(() => (msg.hidden = true), 4000);
    }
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
        const cur = pg && pg.itemId === item.id;
        return `<li><button type="button" class="vs-song${cur ? ' current' : ''}" data-jump="${esc(item.id)}" ${has ? '' : 'disabled'}>
            <span class="vs-n">${n}</span><span class="vs-t">${esc(item.title || '–')}</span>
            ${item.key ? `<span class="vs-k">${esc(item.key)}</span>` : ''}
            ${has ? '' : '<span class="vs-none">ingen noter</span>'}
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
      backTo = current;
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
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) return go(dx < 0 ? 1 : -1);
    if (tap && onPage) {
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
    root.querySelectorAll('.swatch').forEach((b) => b.classList.toggle('on', tool === 'pen' && b.dataset.color === color));
    root.querySelectorAll('.tool').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
    updateSizeButton();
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
  updateSizeButton();

  // Trykk utenfor størrelsesvalget lukker det
  root.addEventListener(
    'pointerdown',
    (e) => {
      if (sizePop.hidden || e.target.closest('.size-pop') || e.target.closest('[data-v="size"]')) return;
      toggleSizePop(false);
    },
    true
  );

  root.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.color) return setTool('pen', b.dataset.color);
    if (b.dataset.tool) return setTool(b.dataset.tool);
    if (b.dataset.jump) return jumpToItem(b.dataset.jump);
    if (b.dataset.size) return setSize(Number(b.dataset.size));
    switch (b.dataset.v) {
      case 'songs':
        return toggleSongs();
      case 'size':
        return toggleSizePop();
      case 'back':
        backBtn.hidden = true;
        if (backTo !== null) showPage(backTo);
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
    if (['ArrowRight', 'ArrowDown', 'PageDown', ' '].includes(e.key)) (e.preventDefault(), go(1));
    else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(e.key)) (e.preventDefault(), go(-1));
    else if (e.key === 'Escape' && !sizePop.hidden) toggleSizePop(false);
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
      render();
    }, 120);
  };
  window.addEventListener('resize', onResize);

  async function close() {
    if (closed) return;
    closed = true;
    await flushSave();
    unwatch();
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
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
  try {
    wakeLock = await navigator.wakeLock?.request('screen');
  } catch (_) {}

  await buildPages();
  if (closed) return;
  if (!pages.length) {
    msg.textContent = 'Ingen noter å vise. Legg til PDF, bilde eller tekst på låtene først.';
    return;
  }
  msg.hidden = true;
  const start = startItemId
    ? pages.findIndex((p) => p.itemId === startItemId)
    : startFileId
      ? pages.findIndex((p) => p.file.id === startFileId)
      : 0;
  await showPage(Math.max(0, start));

  return { close };
}
