'use strict';
{
/* ============================================================
   Shelf — a local EPUB reader
   Library (IndexedDB) · paginated reader · highlights · notes ·
   bookmarks · search · contents · footnote pop-ups · themes
   ============================================================ */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const OPS = 'http://www.idpf.org/2007/ops';
const XLINK = 'http://www.w3.org/1999/xlink';
const XHTML = 'http://www.w3.org/1999/xhtml';
const CHARS_PER_LOC = 150;
const COLORS = ['yellow', 'blue', 'pink', 'orange'];

const svg = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  back: svg('<path d="M15 5l-7 7 7 7"/>'),
  toc: svg('<path d="M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>'),
  notes: svg('<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h3"/>'),
  bookmark: svg('<path d="M6 3h12v18l-6-4.5L6 21z"/>'),
  bookmarkOn: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 3h12v18l-6-4.5L6 21z"/></svg>',
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  more: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
};

/* ---------------- Settings ---------------- */
const DEF = { theme: null, font: 'literata', size: 19, lh: 1.6, margin: 1, justify: true, cpm: 1300, status: 0, sort: 'recent' };
const FONTS = {
  literata: ['Literata', "'Literata',Georgia,serif"],
  georgia: ['Georgia', "Georgia,'Times New Roman',serif"],
  palatino: ['Palatino', "Palatino,'Palatino Linotype','Book Antiqua',serif"],
  sans: ['Sans', "-apple-system,BlinkMacSystemFont,system-ui,'Helvetica Neue',Arial,sans-serif"],
  atkinson: ['Hyperlegible', "'Atkinson Hyperlegible',system-ui,sans-serif"],
};
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem('shelf.' + k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('shelf.' + k, JSON.stringify(v)); } catch {} },
};
const S = Object.assign({}, DEF, store.get('settings') || {});
const saveSettings = () => store.set('settings', S);

/* ---------------- Storage (IndexedDB, memory fallback) ---------------- */
const DB = (() => {
  const mem = { books: new Map(), files: new Map() };
  let ok = true, p;
  const open = () => p ||= new Promise(res => {
    const fail = () => { ok = false; res(null); };
    const t = setTimeout(fail, 4000);
    try {
      const r = indexedDB.open('shelf', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('books', { keyPath: 'id' }); r.result.createObjectStore('files'); };
      r.onsuccess = () => { clearTimeout(t); res(r.result); };
      r.onerror = () => { clearTimeout(t); fail(); };
    } catch { clearTimeout(t); fail(); }
  });
  const run = async (name, mode, fn, memFn) => {
    const d = await open();
    if (!d) return memFn(mem[name]);
    return new Promise((res, rej) => {
      try {
        const tx = d.transaction(name, mode);
        const q = fn(tx.objectStore(name));
        tx.oncomplete = () => res(q && q.result);
        tx.onerror = tx.onabort = () => rej(tx.error);
      } catch (e) { rej(e); }
    });
  };
  return {
    get persistent() { return ok; },
    ready: open,
    all: () => run('books', 'readonly', s => s.getAll(), m => [...m.values()]),
    get: id => run('books', 'readonly', s => s.get(id), m => m.get(id)),
    put: b => run('books', 'readwrite', s => s.put(b), m => m.set(b.id, b)),
    del: id => run('books', 'readwrite', s => s.delete(id), m => m.delete(id)),
    file: id => run('files', 'readonly', s => s.get(id), m => m.get(id)),
    putFile: (id, buf) => run('files', 'readwrite', s => s.put(buf, id), m => m.set(id, buf)),
    delFile: id => run('files', 'readwrite', s => s.delete(id), m => m.delete(id)),
  };
})();

/* ---------------- EPUB parsing ---------------- */
const parseXML = s => new DOMParser().parseFromString(s, 'application/xml');
const parseDoc = s => {
  let d = new DOMParser().parseFromString(s, 'application/xhtml+xml');
  if (d.getElementsByTagName('parsererror').length) d = new DOMParser().parseFromString(s, 'text/html');
  return d;
};
const tags = (d, n) => [...d.getElementsByTagNameNS('*', n)];
const dirOf = p => p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '';
const fragOf = h => { const i = h.indexOf('#'); if (i < 0) return ''; try { return decodeURIComponent(h.slice(i + 1)); } catch { return h.slice(i + 1); } };
const isExternal = h => /^[a-z][a-z0-9+.-]*:/i.test(h);
function joinPath(dir, rel) {
  rel = rel.split('#')[0].split('?')[0];
  try { rel = decodeURIComponent(rel); } catch {}
  if (rel.startsWith('/')) { rel = rel.slice(1); dir = ''; }
  const st = [];
  for (const seg of (dir + rel).split('/')) {
    if (seg === '..') st.pop(); else if (seg && seg !== '.') st.push(seg);
  }
  return st.join('/');
}
const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const zfile = (zip, p) => zip.file(p) || zip.file(new RegExp('^' + reEsc(p) + '$', 'i'))[0] || null;
const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', bmp: 'image/bmp' };
const mimeOf = p => MIME[(p.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';

async function openPackage(buf) {
  let zip;
  try { zip = await JSZip.loadAsync(buf); } catch { throw new Error('not-epub'); }
  const text = async p => { const f = zfile(zip, p); if (!f) throw new Error('missing ' + p); return f.async('string'); };
  const encF = zfile(zip, 'META-INF/encryption.xml');
  if (encF) {
    const enc = parseXML(await encF.async('string'));
    const uris = tags(enc, 'CipherReference').map(c => c.getAttribute('URI') || '');
    if (uris.some(u => !/\.(ttf|otf|woff2?)$/i.test(u))) throw new Error('drm');
  }
  let opfPath;
  try { opfPath = tags(parseXML(await text('META-INF/container.xml')), 'rootfile')[0].getAttribute('full-path'); }
  catch { opfPath = Object.keys(zip.files).find(n => /\.opf$/i.test(n)); }
  if (!opfPath) throw new Error('not-epub');
  const opf = parseXML(await text(opfPath));
  const base = dirOf(opfPath);
  const title = clean(tags(opf, 'title')[0]?.textContent) || 'Untitled';
  const author = tags(opf, 'creator').map(e => clean(e.textContent)).filter(Boolean).join(', ');
  const manifest = new Map();
  for (const it of tags(opf, 'item')) {
    manifest.set(it.getAttribute('id'), { id: it.getAttribute('id'), path: joinPath(base, it.getAttribute('href') || ''), type: it.getAttribute('media-type') || '', props: it.getAttribute('properties') || '' });
  }
  const spineEl = tags(opf, 'spine')[0];
  const spine = tags(opf, 'itemref').map(r => manifest.get(r.getAttribute('idref'))).filter(it => it && /html|xml/i.test(it.type) && !/ncx/.test(it.type)).map(it => it.path);
  if (!spine.length) throw new Error('not-epub');
  const items = [...manifest.values()];
  let cover = items.find(i => /\bcover-image\b/.test(i.props));
  if (!cover) { const m = tags(opf, 'meta').find(m => m.getAttribute('name') === 'cover'); if (m) cover = manifest.get(m.getAttribute('content')); }
  if (!cover || !/^image\//.test(cover.type)) cover = items.find(i => /^image\//.test(i.type) && /cover/i.test(i.id + ' ' + i.path));
  return { zip, text, title, author, manifest, spine, spineEl, cover };
}

async function readToc(pkg) {
  const out = [];
  const nav = [...pkg.manifest.values()].find(i => /\bnav\b/.test(i.props));
  if (nav) {
    try {
      const d = parseDoc(await pkg.text(nav.path)), dir = dirOf(nav.path);
      const navs = tags(d, 'nav');
      const toc = navs.find(n => /toc/.test(n.getAttributeNS(OPS, 'type') || n.getAttribute('epub:type') || '')) || navs[0];
      const walk = (ol, depth) => {
        for (const li of ol.children) {
          if (li.localName !== 'li') continue;
          const a = [...li.children].find(c => c.localName === 'a' || c.localName === 'span');
          const href = a && a.getAttribute('href');
          if (a) out.push({ label: clean(a.textContent), path: href ? joinPath(dir, href) : null, frag: href ? fragOf(href) : '', depth });
          const sub = [...li.children].find(c => c.localName === 'ol');
          if (sub) walk(sub, depth + 1);
        }
      };
      const ol = toc && tags(toc, 'ol')[0];
      if (ol) walk(ol, 0);
    } catch {}
  }
  if (!out.length) {
    const tid = pkg.spineEl && pkg.spineEl.getAttribute('toc');
    const ncx = (tid && pkg.manifest.get(tid)) || [...pkg.manifest.values()].find(i => /ncx/.test(i.type));
    if (ncx) {
      try {
        const d = parseXML(await pkg.text(ncx.path)), dir = dirOf(ncx.path);
        const walk = (el, depth) => {
          for (const np of el.children) {
            if (np.localName !== 'navPoint') continue;
            const src = [...np.children].find(c => c.localName === 'content')?.getAttribute('src') || '';
            out.push({ label: clean(tags(np, 'text')[0]?.textContent), path: joinPath(dir, src), frag: fragOf(src), depth });
            walk(np, depth + 1);
          }
        };
        const nm = tags(d, 'navMap')[0];
        if (nm) walk(nm, 0);
      } catch {}
    }
  }
  return out.filter(t => t.label && t.path);
}

const DROP = new Set(['script', 'style', 'link', 'meta', 'title', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'base', 'noscript', 'audio', 'video', 'source', 'track', 'canvas', 'template', 'frame', 'frameset', 'applet']);
async function sanitize(root, path, imgURL) {
  const dir = dirOf(path);
  for (const el of [...root.getElementsByTagName('*')]) {
    const n = el.localName.toLowerCase();
    if (DROP.has(n)) { el.remove(); continue; }
    for (const a of [...el.attributes]) {
      const an = a.name.toLowerCase();
      if (an.startsWith('on') || an === 'style' || an === 'srcset' || an === 'width' && n === 'img' || an === 'height' && n === 'img') el.removeAttribute(a.name);
    }
    if (el.hasAttribute('id')) el.setAttribute('id', 'x-' + el.getAttribute('id'));
    if (n === 'img') {
      const src = el.getAttribute('src') || '';
      el.removeAttribute('src');
      if (src && !isExternal(src)) { const u = await imgURL(joinPath(dir, src)); if (u) el.setAttribute('src', u); }
      if (!el.hasAttribute('alt')) el.setAttribute('alt', '');
    } else if (n === 'image') {
      const h = el.getAttributeNS(XLINK, 'href') || el.getAttribute('href') || '';
      el.removeAttributeNS(XLINK, 'href'); el.removeAttribute('href');
      if (h && !isExternal(h)) { const u = await imgURL(joinPath(dir, h)); if (u) { el.setAttributeNS(XLINK, 'xlink:href', u); el.setAttribute('href', u); } }
    } else if (n === 'a') {
      const h = el.getAttribute('href');
      if (h != null) {
        el.removeAttribute('href');
        if (/^https?:/i.test(h)) { el.setAttribute('href', h); el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener'); }
        else if (!isExternal(h)) {
          el.setAttribute('data-path', h.startsWith('#') ? path : joinPath(dir, h));
          el.setAttribute('data-frag', fragOf(h));
          const t = el.getAttributeNS(OPS, 'type') || el.getAttribute('epub:type') || '';
          if (/noteref/.test(t)) el.setAttribute('data-note', '1');
        }
      }
    }
  }
}

async function loadBook(buf, onProgress) {
  const pkg = await openPackage(buf);
  const urls = new Map();
  const imgURL = async p => {
    if (urls.has(p)) return urls.get(p);
    const f = zfile(pkg.zip, p);
    let u = '';
    if (f) u = URL.createObjectURL(new Blob([await f.async('uint8array')], { type: mimeOf(p) }));
    urls.set(p, u);
    return u;
  };
  const chapters = [];
  const n = pkg.spine.length;
  for (let i = 0; i < n; i++) {
    const path = pkg.spine[i];
    const node = document.createElement('section');
    node.className = 'chap';
    try {
      const d = parseDoc(await pkg.text(path));
      const body = d.body || tags(d, 'body')[0];
      if (body) {
        await sanitize(body, path, imgURL);
        for (const c of [...body.childNodes]) node.appendChild(document.importNode(c, true));
      }
    } catch {}
    const text = node.textContent;
    chapters.push({ path, node, text, len: text.length });
    if (onProgress && (i % 4 === 0 || i === n - 1)) { onProgress((i + 1) / n); await new Promise(r => setTimeout(r)); }
  }
  const index = new Map(pkg.spine.map((p, i) => [p, i]));
  let toc = (await readToc(pkg)).map(t => {
    const s = index.get(t.path);
    if (s == null) return null;
    let o = 0;
    if (t.frag) { const el = chapters[s].node.querySelector('#' + CSS.escape('x-' + t.frag)); if (el) o = offsetBefore(chapters[s].node, el); }
    return { label: t.label, depth: t.depth, s, o };
  }).filter(Boolean);
  if (!toc.length) toc = chapters.map((c, s) => ({ label: clean(c.node.querySelector('h1,h2,h3')?.textContent) || `Section ${s + 1}`, depth: 0, s, o: 0 }));
  toc.sort((a, b) => a.s - b.s || a.o - b.o);
  const starts = [];
  let total = 0;
  for (const c of chapters) { starts.push(total); total += c.len; }
  return { title: pkg.title, author: pkg.author, chapters, toc, starts, total: Math.max(1, total), index, close() { urls.forEach(u => u && URL.revokeObjectURL(u)); } };
}

function offsetBefore(root, el) {
  const r = document.createRange();
  r.setStart(root, 0); r.setEndBefore(el);
  return r.toString().length;
}

async function thumbnail(data, type) {
  try {
    const bmp = await createImageBitmap(new Blob([data], { type }));
    const w = Math.min(400, bmp.width), h = Math.round(bmp.height * w / bmp.width);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(bmp, 0, 0, w, h);
    const b = await new Promise(r => c.toBlob(r, 'image/jpeg', .85));
    if (b) return { data: await b.arrayBuffer(), type: 'image/jpeg' };
  } catch {}
  return { data, type };
}

/* ---------------- UI helpers ---------------- */
let toastT;
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), ms);
}
let sheetClose = null;
function openSheet(title, html, onClose) {
  $('#sheetTitle').textContent = title;
  $('#sheetBody').innerHTML = html;
  $('#sheetBody').scrollTop = 0;
  $('#scrim').hidden = false; $('#sheet').hidden = false;
  sheetClose = onClose || null;
  hideSelbar();
  return $('#sheetBody');
}
function closeSheet() {
  if ($('#sheet').hidden) return;
  $('#sheet').hidden = true; $('#scrim').hidden = true;
  const f = sheetClose; sheetClose = null; f && f();
}
$('#sheetClose').innerHTML = ICON.close;
$('#sheetClose').onclick = closeSheet;
$('#scrim').onclick = closeSheet;

const hue = s => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
const GEN = ['#1f3a5f', '#7a2e2e', '#2f5d50', '#5b3f8c', '#8a5a1f', '#203040', '#6b2f4f', '#2e4d7a'];
const coverURLs = new Map();
function coverHTML(b) {
  if (b.cover && b.cover.data) {
    let u = coverURLs.get(b.id);
    if (!u) { u = URL.createObjectURL(new Blob([b.cover.data], { type: b.cover.type })); coverURLs.set(b.id, u); }
    return `<div class="cover"><img src="${u}" alt="">${b.pct && !b.done ? `<i class="bar" style="width:${Math.round(b.pct * 100)}%"></i>` : ''}</div>`;
  }
  return `<div class="cover" style="background:${GEN[hue(b.title) % GEN.length]}"><div class="gen"><b>${esc(b.title)}</b><span>${esc(b.author)}</span></div>${b.pct && !b.done ? `<i class="bar" style="width:${Math.round(b.pct * 100)}%"></i>` : ''}</div>`;
}
const pctLabel = b => b.done ? 'Finished' : b.pct > 0 ? `<b>${Math.max(1, Math.floor(b.pct * 100))}%</b>` : 'New';

/* ---------------- Library ---------------- */
let books = [];
async function refreshLibrary() {
  try { books = await DB.all(); } catch { books = []; }
  renderLibrary();
}
function renderLibrary() {
  const q = $('#q').value.trim().toLowerCase();
  let list = books.filter(b => !q || (b.title + ' ' + b.author).toLowerCase().includes(q));
  const by = {
    recent: (a, b) => (b.opened || b.added) - (a.opened || a.added),
    title: (a, b) => a.title.localeCompare(b.title),
    author: (a, b) => (a.author || '~').localeCompare(b.author || '~') || a.title.localeCompare(b.title),
  }[S.sort] || (() => 0);
  list.sort(by);
  $$('#sort button').forEach(b => b.classList.toggle('on', b.dataset.sort === S.sort));
  $('#libCount').textContent = books.length ? `${books.length} book${books.length === 1 ? '' : 's'} · stored on this device` : 'Your books stay on this device.';
  $('#shelf').hidden = !books.length;

  const cur = [...books].filter(b => b.opened && !b.done).sort((a, b) => b.opened - a.opened)[0];
  const hero = $('#hero');
  if (!books.length) {
    hero.innerHTML = `<div class="wrap in empty"><div class="empty-art" aria-hidden="true">${[118, 140, 104, 150, 126].map((h, i) => `<i style="height:${h}px;flex:none;opacity:${[1, .75, .9, .6, .85][i]}"></i>`).join('')}</div>
      <div><p class="lab">Your shelf is empty</p><h2>Add an EPUB to start reading</h2>
      <p>Pick books from Files, iCloud Drive or Downloads. Books without DRM work: Project Gutenberg, Standard Ebooks, Humble Bundle and most publisher downloads.</p>
      <div class="row"><label class="btn" for="fileIn">Add books</label><button type="button" class="btn out" id="sampleBtn">Try a sample book</button></div></div></div>`;
    $('#sampleBtn').onclick = addSample;
  } else if (cur) {
    hero.innerHTML = `<div class="wrap in"><div>${coverHTML(cur)}</div><div><p class="lab">Continue reading</p><h2>${esc(cur.title)}</h2><p>${esc(cur.author)}</p>
      <div class="prog"><i style="width:${Math.round((cur.pct || 0) * 100)}%"></i></div><p class="lab">${Math.floor((cur.pct || 0) * 100)}% read${cur.left ? ' · ' + esc(cur.left) : ''}</p>
      <button type="button" class="btn" data-open="${esc(cur.id)}">Continue</button></div></div>`;
  } else {
    const nb = [...books].sort((a, b) => b.added - a.added)[0];
    hero.innerHTML = `<div class="wrap in"><div>${coverHTML(nb)}</div><div><p class="lab">Newest on your shelf</p><h2>${esc(nb.title)}</h2><p>${esc(nb.author)}</p>
      <button type="button" class="btn" data-open="${esc(nb.id)}">Start reading</button></div></div>`;
  }
  $('#grid').innerHTML = list.map(b => `<div class="card">
      <button type="button" class="open" data-open="${esc(b.id)}" aria-label="Open ${esc(b.title)}">${coverHTML(b)}<span class="t">${esc(b.title)}</span><span class="a">${esc(b.author || 'Unknown author')}</span></button>
      <div class="st"><span>${pctLabel(b)}</span><button type="button" class="icon more" data-more="${esc(b.id)}" aria-label="More for ${esc(b.title)}">${ICON.more}</button></div>
    </div>`).join('') || `<p class="muted">No books match “${esc(q)}”.</p>`;
  $('#storeNote').textContent = DB.persistent ? '' : 'This preview can’t keep books after you close it. Install the app on your iPhone to keep your library.';
}

$('#library').addEventListener('click', e => {
  const o = e.target.closest('[data-open]');
  if (o) return openBook(o.dataset.open);
  const m = e.target.closest('[data-more]');
  if (m) return bookMenu(m.dataset.more);
});
$('#sort').addEventListener('click', e => { const b = e.target.closest('[data-sort]'); if (b) { S.sort = b.dataset.sort; saveSettings(); renderLibrary(); } });
$('#q').addEventListener('input', renderLibrary);
$('#fileIn').addEventListener('change', e => { importFiles([...e.target.files]); e.target.value = ''; });
$('#helpBtn').onclick = () => openSheet('Install on your iPhone', `
  <ol class="steps">
    <li>Open this app’s web address in <b>Safari</b> on your iPhone.</li>
    <li>Tap the <b>Share</b> button, then <b>Add to Home Screen</b>, then <b>Add</b>.</li>
    <li>Open <b>Shelf</b> from your Home Screen. It runs full-screen, works offline and keeps your books, highlights and place in each book on the phone.</li>
    <li>Tap <b>Add books</b> and choose .epub files from Files, iCloud Drive or Downloads.</li>
  </ol>
  <h3>Reading</h3>
  <ul class="steps">
    <li>Tap the right side or swipe left for the next page; tap the left side for the previous one. Tap the middle for menus.</li>
    <li>Press and hold a word, drag to select, then pick a colour to highlight, add a note, copy, look it up or search for it.</li>
    <li>Tap the progress text at the bottom left to switch between location, page, and time left in the chapter or book.</li>
    <li>Books with DRM (from the Kindle, Kobo or Apple stores) can’t be opened. Only DRM-free EPUBs work.</li>
  </ul>`);

for (const ev of ['dragenter', 'dragover']) document.addEventListener(ev, e => { if ([...(e.dataTransfer?.types || [])].includes('Files') && $('#reader').hidden) { e.preventDefault(); document.body.classList.add('drag'); } });
document.addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drag'); });
document.addEventListener('drop', e => {
  document.body.classList.remove('drag');
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  importFiles([...e.dataTransfer.files]);
});

async function importFiles(files) {
  if (!files.length) return;
  let added = 0, last = null;
  for (const f of files) {
    try {
      const buf = await f.arrayBuffer();
      const r = await addBook(buf);
      if (r === 'dup') toast(`“${f.name}” is already in your library`);
      else { added++; last = r; }
    } catch (e) {
      toast(e.message === 'drm' ? `“${f.name}” is DRM-protected and can’t be opened` : `“${f.name}” isn’t a readable EPUB`, 4000);
    }
  }
  if (added) { await refreshLibrary(); if (added > 1) toast(`Added ${added} books`); else toast(`Added “${last.title}”`); }
}
async function addBook(buf) {
  const pkg = await openPackage(buf);
  if (books.some(b => b.title === pkg.title && b.author === pkg.author && b.size === buf.byteLength)) return 'dup';
  let cover = null;
  if (pkg.cover) {
    const zf = zfile(pkg.zip, pkg.cover.path);
    if (zf) cover = await thumbnail(await zf.async('arraybuffer'), pkg.cover.type || mimeOf(pkg.cover.path));
  }
  const meta = { id: uid(), title: pkg.title, author: pkg.author, cover, size: buf.byteLength, added: Date.now(), opened: 0, pct: 0, pos: null, hl: [], bm: [], done: false };
  await DB.putFile(meta.id, buf);
  await DB.put(meta);
  books.push(meta);
  return meta;
}

function bookMenu(id) {
  const b = books.find(x => x.id === id);
  if (!b) return;
  const body = openSheet(b.title, `
    <p class="muted" style="margin-top:0">${esc(b.author || 'Unknown author')} · ${(b.size / 1048576).toFixed(1)} MB · ${b.hl.length} highlight${b.hl.length === 1 ? '' : 's'} · ${b.bm.length} bookmark${b.bm.length === 1 ? '' : 's'}</p>
    <div class="list">
      <button type="button" class="li" data-a="open"><span class="grow">${b.pct ? 'Continue reading' : 'Start reading'}</span></button>
      <button type="button" class="li" data-a="done"><span class="grow">${b.done ? 'Mark as unread' : 'Mark as finished'}</span></button>
      <button type="button" class="li" data-a="del" style="color:var(--accent)"><span class="grow">Remove from library</span></button>
    </div>`);
  body.onclick = async e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (!a) return;
    if (a === 'open') { closeSheet(); openBook(id); }
    if (a === 'done') {
      b.done = !b.done;
      if (!b.done) { b.pct = 0; b.pos = null; } else b.pct = 1;
      await DB.put(b); closeSheet(); renderLibrary();
    }
    if (a === 'del') {
      body.innerHTML = `<p>Remove “${esc(b.title)}” and its ${b.hl.length} highlights and notes from this device?</p><div class="row"><button type="button" class="btn danger" data-a="really">Remove</button><button type="button" class="btn ghost" data-a="cancel">Cancel</button></div>`;
    }
    if (a === 'cancel') closeSheet();
    if (a === 'really') {
      await DB.del(id); await DB.delFile(id);
      books = books.filter(x => x.id !== id);
      if (cache && cache.id === id) { cache.book.close(); cache = null; }
      closeSheet(); renderLibrary(); toast('Removed');
    }
  };
}

/* ---------------- Sample book ---------------- */
const PP = [
  'It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife.',
  'However little known the feelings or views of such a man may be on his first entering a neighbourhood, this truth is so well fixed in the minds of the surrounding families, that he is considered the rightful property of some one or other of their daughters.',
  '“My dear Mr. Bennet,” said his lady to him one day, “have you heard that Netherfield Park is let at last?”',
  'Mr. Bennet replied that he had not.',
  '“But it is,” returned she; “for Mrs. Long has just been here, and she told me all about it.”',
  'Mr. Bennet made no answer.',
  '“Do you not want to know who has taken it?” cried his wife impatiently.',
  '“<i>You</i> want to tell me, and I have no objection to hearing it.”',
  'This was invitation enough.',
  '“Why, my dear, you must know, Mrs. Long says that Netherfield is taken by a young man of large fortune from the north of England; that he came down on Monday in a chaise and four to see the place, and was so much delighted with it, that he agreed with Mr. Morris immediately; that he is to take possession before Michaelmas<a href="notes.xhtml#n1" epub:type="noteref" id="r1">*</a>, and some of his servants are to be in the house by the end of next week.”',
  '“What is his name?”', '“Bingley.”', '“Is he married or single?”',
  '“Oh! Single, my dear, to be sure! A single man of large fortune; four or five thousand a year. What a fine thing for our girls!”',
  '“How so? How can it affect them?”',
  '“My dear Mr. Bennet,” replied his wife, “how can you be so tiresome! You must know that I am thinking of his marrying one of them.”',
  '“Is that his design in settling here?”',
  '“Design! Nonsense, how can you talk so! But it is very likely that he <i>may</i> fall in love with one of them, and therefore you must visit him as soon as he comes.”',
  '“I see no occasion for that. You and the girls may go, or you may send them by themselves, which perhaps will be still better, for as you are as handsome as any of them, Mr. Bingley may like you the best of the party.”',
  '“My dear, you flatter me. I certainly <i>have</i> had my share of beauty, but I do not pretend to be anything extraordinary now. When a woman has five grown-up daughters, she ought to give over thinking of her own beauty.”',
  '“In such cases, a woman has not often much beauty to think of.”',
  '“But, my dear, you must indeed go and see Mr. Bingley when he comes into the neighbourhood.”',
  '“It is more than I engage for, I assure you.”',
  '“But consider your daughters. Only think what an establishment it would be for one of them. Sir William and Lady Lucas are determined to go, merely on that account, for in general, you know, they visit no newcomers. Indeed you must go, for it will be impossible for <i>us</i> to visit him if you do not.”',
  '“You are over-scrupulous, surely. I dare say Mr. Bingley will be very glad to see you; and I will send a few lines by you to assure him of my hearty consent to his marrying whichever he chooses of the girls; though I must throw in a good word for my little Lizzy.”',
  '“I desire you will do no such thing. Lizzy is not a bit better than the others; and I am sure she is not half so handsome as Jane, nor half so good-humoured as Lydia. But you are always giving <i>her</i> the preference.”',
  '“They have none of them much to recommend them,” replied he; “they are all silly and ignorant like other girls; but Lizzy has something more of quickness than her sisters.”',
  '“Mr. Bennet, how <i>can</i> you abuse your own children in such a way? You take delight in vexing me. You have no compassion for my poor nerves.”',
  '“You mistake me, my dear. I have a high respect for your nerves. They are my old friends. I have heard you mention them with consideration these last twenty years at least.”',
  '“Ah, you do not know what I suffer.”',
  '“But I hope you will get over it, and live to see many young men of four thousand a year come into the neighbourhood.”',
  '“It will be no use to us, if twenty such should come, since you will not visit them.”',
  '“Depend upon it, my dear, that when there are twenty, I will visit them all.”',
  'Mr. Bennet was so odd a mixture of quick parts, sarcastic humour, reserve, and caprice, that the experience of three-and-twenty years had been insufficient to make his wife understand his character. <i>Her</i> mind was less difficult to develop. She was a woman of mean understanding, little information, and uncertain temper. When she was discontented, she fancied herself nervous. The business of her life was to get her daughters married; its solace was visiting and news.',
];
async function addSample() {
  try {
    const z = new JSZip();
    const x = (t, body) => `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${t}</title></head><body>${body}</body></html>`;
    z.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    z.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
    let coverItem = '';
    try {
      const c = document.createElement('canvas'); c.width = 600; c.height = 900;
      const g = c.getContext('2d');
      g.fillStyle = '#d9432a'; g.fillRect(0, 0, 600, 900);
      g.fillStyle = '#fff'; g.fillRect(60, 120, 480, 4); g.fillRect(60, 690, 480, 4);
      g.font = '600 76px Georgia, serif'; g.textAlign = 'left';
      ['Pride', 'and', 'Prejudice'].forEach((w, i) => g.fillText(w, 60, 260 + i * 92));
      g.font = '36px Georgia, serif'; g.fillText('Jane Austen', 60, 760);
      g.font = '24px Georgia, serif'; g.globalAlpha = .8; g.fillText('Sample · Chapter 1', 60, 810);
      const b = await new Promise(r => c.toBlob(r, 'image/png'));
      if (b) { z.file('OEBPS/cover.png', await b.arrayBuffer()); coverItem = '<item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/>'; }
    } catch {}
    z.file('OEBPS/content.opf', `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">shelf-sample-pp</dc:identifier><dc:title>Pride and Prejudice (sample)</dc:title><dc:creator>Jane Austen</dc:creator><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
      <manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="welcome" href="welcome.xhtml" media-type="application/xhtml+xml"/><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="notes" href="notes.xhtml" media-type="application/xhtml+xml"/>${coverItem}</manifest>
      <spine><itemref idref="welcome"/><itemref idref="ch1"/><itemref idref="notes"/></spine></package>`);
    z.file('OEBPS/nav.xhtml', x('Contents', '<nav epub:type="toc"><h1>Contents</h1><ol><li><a href="welcome.xhtml">How to use Shelf</a></li><li><a href="ch1.xhtml">Chapter 1</a></li><li><a href="notes.xhtml">Notes</a></li></ol></nav>'));
    z.file('OEBPS/welcome.xhtml', x('How to use Shelf', `<h1>How to use Shelf</h1>
      <p>This short sample shows what the reader can do. Your own EPUB books work the same way.</p>
      <p><b>Turn pages</b> by tapping the right or left edge of the screen, or by swiping. Tap the middle to show the menus.</p>
      <p><b>Highlight</b> by pressing and holding on a word, dragging the handles, then choosing a colour. From the same bar you can add a note, copy the text, look up a word or search the book for it.</p>
      <p><b>Your notebook</b> collects every highlight, note and bookmark. Tap one to jump back to it, or copy them all at once.</p>
      <p><b>Aa</b> changes the typeface, size, spacing, margins and page colour. Your place in the book is kept when the layout changes.</p>
      <p><b>Footnotes</b> open in a pop-up: try the asterisk after “Michaelmas” in Chapter 1.</p>
      <p>The bottom of the page shows your location and percentage. Tap it to see the time left in the chapter or in the book instead; the estimate learns your reading speed as you go.</p>`));
    z.file('OEBPS/ch1.xhtml', x('Chapter 1', `<h2>Chapter 1</h2>${PP.map(p => `<p>${p}</p>`).join('')}`));
    z.file('OEBPS/notes.xhtml', x('Notes', '<h2>Notes</h2><aside epub:type="footnote" id="n1"><p><a href="ch1.xhtml#r1">*</a> Michaelmas: the feast of St Michael, 29 September. It was a quarter day, when rents fell due and new tenancies began.</p></aside>'));
    const buf = await z.generateAsync({ type: 'arraybuffer', mimeType: 'application/epub+zip' });
    const r = await addBook(buf);
    if (r === 'dup') return toast('The sample is already on your shelf');
    await refreshLibrary();
    openBook(r.id);
  } catch (e) { console.error(e); toast('Couldn’t create the sample book'); }
}

/* ---------------- Reader ---------------- */
const reader = $('#reader'), vp = $('#vp'), content = $('#content');
let cache = null; // {id, book}
const R = { book: null, meta: null, s: 0, page: 0, pages: 1, o: 0, oEnd: 0, W: 0, m: 0, nodes: [], starts: [], len: 0, rendered: -1, back: null, lastTurn: 0, flash: false, selH: null };

$('[data-act=close]').innerHTML = ICON.back;
$('[data-act=toc]').innerHTML = ICON.toc;
$('[data-act=search]').innerHTML = ICON.search;
$('[data-act=notes]').innerHTML = ICON.notes;

function themeName() {
  if (S.theme) return S.theme;
  const t = document.documentElement.dataset.theme;
  return t === 'dark' || (!t && matchMedia('(prefers-color-scheme: dark)').matches) ? 'black' : 'white';
}
function applySettings() {
  const st = document.documentElement.style;
  st.setProperty('--rf', FONTS[S.font]?.[1] || FONTS.literata[1]);
  st.setProperty('--rs', S.size + 'px');
  st.setProperty('--rl', S.lh);
  st.setProperty('--ra', S.justify ? 'justify' : 'left');
  if (!reader.hidden) {
    document.documentElement.dataset.rt = themeName();
    const m = document.querySelector('meta[name=theme-color]');
    if (m) m.content = getComputedStyle(document.body).getPropertyValue('--bg') || '#fff';
  }
}

async function openBook(id) {
  const meta = books.find(b => b.id === id) || await DB.get(id);
  if (!meta) return toast('That book is missing');
  const ld = $('#loading');
  ld.hidden = false; $('#loadMsg').textContent = `Opening “${meta.title}”…`; $('#loadBar').style.width = '5%';
  try {
    if (!cache || cache.id !== id) {
      if (cache) cache.book.close();
      cache = null;
      const buf = await DB.file(id);
      if (!buf) throw new Error('missing');
      const book = await loadBook(buf, f => { $('#loadBar').style.width = Math.round(5 + f * 95) + '%'; });
      cache = { id, book };
    }
  } catch (e) {
    console.error(e); ld.hidden = true;
    return toast('Couldn’t open this book');
  }
  R.book = cache.book; R.meta = meta; R.rendered = -1; R.back = null; R.lastTurn = 0;
  meta.opened = Date.now(); meta.hl ||= []; meta.bm ||= [];
  $('#library').hidden = true; reader.hidden = false; document.body.classList.add('reading');
  reader.classList.remove('ui');
  applySettings();
  $('#rBook').textContent = meta.title;
  ld.hidden = true;
  const p = meta.pos || { s: 0, o: 0 };
  display(clamp(p.s, 0, R.book.chapters.length - 1), { offset: p.o });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => relayout());
  updateBackPill();
}
function closeBook() {
  saveNow();
  closeSheet(); hideSelbar();
  reader.hidden = true; $('#library').hidden = false; document.body.classList.remove('reading');
  delete document.documentElement.dataset.rt;
  const m = document.querySelector('meta[name=theme-color]'); if (m) m.content = '#ffffff';
  content.replaceChildren(); R.rendered = -1;
  renderLibrary();
}

/* --- text index of the rendered chapter --- */
function indexText() {
  const w = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const nodes = [], starts = [];
  let n, pos = 0;
  while ((n = w.nextNode())) { nodes.push(n); starts.push(pos); pos += n.length; }
  R.nodes = nodes; R.starts = starts; R.len = pos;
}
function nodeIdx(o) {
  let lo = 0, hi = R.starts.length - 1, ans = 0;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (R.starts[mid] <= o) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}
const RG = document.createRange();
function rectAt(o) {
  let k = nodeIdx(o);
  for (let tries = 0; k < R.nodes.length && tries < 600; k++, tries++) {
    const n = R.nodes[k];
    let i = Math.max(0, o - R.starts[k]);
    if (i >= n.length) continue;
    RG.selectNodeContents(n);
    if (!RG.getClientRects().length) continue;
    for (let g = 0; i < n.length && g < 2000; i++, g++) {
      RG.setStart(n, i); RG.setEnd(n, i + 1);
      const rs = RG.getClientRects();
      if (rs.length && rs[0].height > 0) return rs[0];
    }
  }
  return null;
}
function pageAt(o, cl) {
  const r = rectAt(o);
  if (!r) return R.pages;
  return Math.floor((r.left - cl + 2) / R.W);
}
function firstOffset(p) {
  if (p <= 0) return 0;
  if (p >= R.pages) return R.len;
  const cl = content.getBoundingClientRect().left;
  let lo = 0, hi = R.len;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (pageAt(mid, cl) >= p) hi = mid; else lo = mid + 1; }
  return lo;
}
const pageOf = o => clamp(pageAt(o, content.getBoundingClientRect().left), 0, R.pages - 1);
function offsetIn(node, off) {
  const r = document.createRange();
  r.setStart(content, 0); r.setEnd(node, off);
  return r.toString().length;
}

/* --- highlights as <mark> wrappers --- */
function wrap(a, b, cls, id) {
  indexText();
  const nodes = R.nodes.slice(), starts = R.starts.slice();
  for (let k = 0; k < nodes.length; k++) {
    const n = nodes[k], st = starts[k], en = st + n.length;
    if (en <= a || st >= b) continue;
    if (!/\S/.test(n.data) || !n.parentElement || n.parentElement.namespaceURI !== XHTML) continue;
    let node = n;
    const s0 = Math.max(a, st) - st, e0 = Math.min(b, en) - st;
    if (e0 < node.length) node.splitText(e0);
    if (s0 > 0) node = node.splitText(s0);
    const m = document.createElement('mark');
    m.className = cls;
    if (id) m.dataset.id = id;
    node.parentNode.insertBefore(m, node);
    m.appendChild(node);
  }
  indexText();
}
function unwrap(sel) {
  for (const m of $$(sel, content)) {
    const p = m.parentNode;
    while (m.firstChild) p.insertBefore(m.firstChild, m);
    m.remove(); p.normalize();
  }
  indexText();
}
const hlClass = h => `hl c-${h.color}${h.note ? ' has-note' : ''}`;

/* --- layout & paging --- */
function layout() {
  const W = vp.clientWidth, H = vp.clientHeight;
  let m = [14, 26, 44][S.margin] ?? 26;
  const cols = W >= 900 ? 2 : 1;
  if (cols === 1 && W - 2 * m > 680) m = Math.round((W - 680) / 2);
  const colW = Math.floor((W - 2 * m * cols) / cols);
  m = (W - colW * cols) / (2 * cols);
  R.W = W; R.m = m; R.cols = cols;
  Object.assign(content.style, { width: colW + 'px', height: H + 'px', columnWidth: colW + 'px', columnGap: 2 * m + 'px', left: m + 'px', transition: 'none', transform: 'none' });
  content.style.setProperty('--vh', H + 'px');
  const ncols = Math.max(1, Math.round((content.scrollWidth + 2 * m) / (colW + 2 * m)));
  R.pages = Math.max(1, Math.ceil(ncols / cols));
}
function renderChapter(s) {
  R.s = s; R.rendered = s; R.flash = false;
  content.replaceChildren(R.book.chapters[s].node.cloneNode(true));
  indexText();
  for (const h of R.meta.hl.filter(h => h.s === s).sort((a, b) => a.a - b.a)) wrap(h.a, h.b, hlClass(h), h.id);
  layout();
  const imgs = $$('img', content).filter(i => !i.complete);
  if (imgs.length) {
    let left = imgs.length;
    const done = () => { if (--left === 0 && R.rendered === s) relayout(); };
    imgs.forEach(i => { i.addEventListener('load', done, { once: true }); i.addEventListener('error', done, { once: true }); });
  }
}
function display(s, opts = {}) {
  s = clamp(s, 0, R.book.chapters.length - 1);
  if (s !== R.rendered || opts.force) renderChapter(s);
  if (opts.flash) { wrap(opts.flash[0], opts.flash[1], 'flash'); R.flash = true; }
  let p = 0;
  if (opts.page === 'last') p = R.pages - 1;
  else if (opts.frag) { const el = content.querySelector('#' + CSS.escape('x-' + opts.frag)); if (el) p = pageOf(offsetBefore(content, el)); }
  else if (opts.offset) p = pageOf(opts.offset);
  showPage(p, opts.dir);
}
function showPage(p, dir) {
  R.page = clamp(p, 0, R.pages - 1);
  content.style.transition = dir && !reduced.matches ? 'transform .26s cubic-bezier(.2,.7,.3,1)' : 'none';
  content.style.transform = `translateX(${-R.page * R.W}px)`;
  R.o = firstOffset(R.page);
  R.oEnd = R.page < R.pages - 1 ? firstOffset(R.page + 1) : R.len;
  afterMove();
}
let relayT;
function relayout() {
  if (reader.hidden || !R.book) return;
  const o = R.o;
  layout();
  showPage(pageOf(o));
}
function next() {
  if (R.flash) { unwrap('mark.flash'); R.flash = false; }
  trackSpeed();
  if (R.page < R.pages - 1) showPage(R.page + 1, 1);
  else if (R.s < R.book.chapters.length - 1) display(R.s + 1, { page: 0 });
  else endOfBook();
}
function prev() {
  if (R.flash) { unwrap('mark.flash'); R.flash = false; }
  R.lastTurn = 0;
  if (R.page > 0) showPage(R.page - 1, -1);
  else if (R.s > 0) display(R.s - 1, { page: 'last' });
}
function trackSpeed() {
  const now = Date.now(), dt = now - R.lastTurn, chars = R.oEnd - R.o;
  if (R.lastTurn && dt > 2500 && dt < 300000 && chars > 150) {
    const sp = chars / (dt / 60000);
    S.cpm = clamp(Math.round(S.cpm * 0.9 + sp * 0.1), 400, 4000);
    saveSettings();
  }
  R.lastTurn = now;
}
function jump(s, opts) {
  R.back = { s: R.s, o: R.o };
  display(s, opts);
  updateBackPill();
}
function updateBackPill() {
  const b = $('#backPill');
  if (!R.back) { b.hidden = true; return; }
  b.hidden = false;
  b.textContent = `Back to location ${locOf(R.book.starts[R.back.s] + R.back.o)}`;
}
$('#backPill').onclick = () => { const b = R.back; R.back = null; display(b.s, { offset: b.o }); updateBackPill(); };

/* --- progress, status line --- */
const locOf = g => Math.floor(g / CHARS_PER_LOC) + 1;
const fmtTime = mins => mins < 1 ? 'less than a minute' : mins < 60 ? `${Math.round(mins)} min` : `${Math.floor(mins / 60)} h ${Math.round(mins % 60)} min`;
function tocIndex(s = R.s, o = R.o) {
  let k = -1;
  R.book.toc.forEach((t, i) => { if (t.s < s || (t.s === s && t.o <= o)) k = i; });
  return k;
}
function progress() {
  const B = R.book, g = B.starts[R.s] + R.o;
  const atEnd = R.s === B.chapters.length - 1 && R.page === R.pages - 1;
  const ti = tocIndex();
  const nextT = B.toc.slice(ti + 1).find(t => B.starts[t.s] + t.o > g);
  const chapEnd = nextT ? B.starts[nextT.s] + nextT.o : B.total;
  return {
    g, atEnd,
    pct: atEnd ? 1 : g / B.total,
    loc: locOf(g), locs: locOf(B.total),
    chap: ti >= 0 ? B.toc[ti].label : '',
    chapLeft: Math.max(0, chapEnd - g), bookLeft: Math.max(0, B.total - g),
  };
}
const STATUS = [
  p => `Location ${p.loc} of ${p.locs}`,
  () => `Page ${R.page + 1} of ${R.pages} in this section`,
  p => `${fmtTime(p.chapLeft / S.cpm)} left in chapter`,
  p => `${fmtTime(p.bookLeft / S.cpm)} left in book`,
];
let saveT;
function afterMove() {
  const p = progress();
  $('#stLeft').textContent = STATUS[S.status % STATUS.length](p);
  $('#stRight').textContent = Math.floor(p.pct * 100) + '%';
  $('#rhead').textContent = p.chap || R.meta.title;
  $('#rChap').textContent = p.chap;
  $('#scrub').value = Math.round(p.pct * 1000);
  $('#scrubL').textContent = `Location ${p.loc} of ${p.locs}`;
  $('#scrubR').textContent = `${fmtTime(p.bookLeft / S.cpm)} left in book`;
  const bm = currentBookmark();
  $('#ribbon').hidden = !bm;
  const bb = $('[data-act=bookmark]');
  bb.innerHTML = bm ? ICON.bookmarkOn : ICON.bookmark;
  bb.classList.toggle('on', !!bm);
  bb.setAttribute('aria-label', bm ? 'Remove bookmark' : 'Bookmark this page');
  R.meta.pos = { s: R.s, o: R.o };
  R.meta.pct = p.pct;
  R.meta.left = fmtTime(p.bookLeft / S.cpm) + ' left';
  R.meta.opened = Date.now();
  if (p.atEnd) R.meta.done = true;
  clearTimeout(saveT); saveT = setTimeout(saveNow, 600);
}
function saveNow() { clearTimeout(saveT); if (R.meta) DB.put(R.meta).catch(() => {}); }
document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });
addEventListener('pagehide', saveNow);
$('#stLeft').onclick = () => { S.status = (S.status + 1) % STATUS.length; saveSettings(); afterMove(); };

function endOfBook() {
  R.meta.done = true; R.meta.pct = 1; saveNow();
  const b = openSheet('The end', `<p>You’ve finished <b>${esc(R.meta.title)}</b>${R.meta.author ? ' by ' + esc(R.meta.author) : ''}. It’s marked as finished on your shelf.</p>
    <p class="muted">${R.meta.hl.length} highlight${R.meta.hl.length === 1 ? '' : 's'} and ${R.meta.bm.length} bookmark${R.meta.bm.length === 1 ? '' : 's'} are saved in your notebook.</p>
    <div class="row"><button type="button" class="btn accent" data-a="lib">Back to library</button><button type="button" class="btn ghost" data-a="nb">Open notebook</button></div>`);
  b.onclick = e => { const a = e.target.closest('[data-a]')?.dataset.a; if (a === 'lib') closeBook(); if (a === 'nb') showNotebook(); };
}

/* --- bookmarks --- */
function currentBookmark() {
  return R.meta.bm.find(b => b.s === R.s && b.o >= R.o && (b.o < R.oEnd || (R.oEnd === R.o && b.o === R.o)));
}
function toggleBookmark() {
  const bm = currentBookmark();
  if (bm) { R.meta.bm = R.meta.bm.filter(b => b !== bm); toast('Bookmark removed'); }
  else {
    const t = R.book.chapters[R.s].text;
    R.meta.bm.push({ id: uid(), s: R.s, o: R.o, text: clean(t.slice(R.o, R.o + 160)).slice(0, 120), t: Date.now() });
    toast('Page bookmarked');
  }
  afterMove();
}

/* --- chrome & input --- */
const toggleUI = on => { reader.classList.toggle('ui', on ?? !reader.classList.contains('ui')); hideSelbar(); };
reader.addEventListener('click', e => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!act) return;
  ({ close: closeBook, toc: showToc, search: () => showSearch(), aa: showSettings, notes: showNotebook, bookmark: toggleBookmark })[act]?.();
});
let swipedAt = 0, tStart = null;
vp.addEventListener('touchstart', e => { tStart = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null; }, { passive: true });
vp.addEventListener('touchend', e => {
  if (!tStart) return;
  const t = e.changedTouches[0], dx = t.clientX - tStart.x, dy = t.clientY - tStart.y;
  const quick = Date.now() - tStart.t < 700;
  tStart = null;
  if (!quick || Math.abs(dx) < 45 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
  const sel = getSelection();
  if (sel && !sel.isCollapsed) return;
  swipedAt = Date.now();
  if (reader.classList.contains('ui')) toggleUI(false);
  dx < 0 ? next() : prev();
}, { passive: true });
vp.addEventListener('click', e => {
  if (Date.now() - swipedAt < 450) return;
  const sel = getSelection();
  if (sel && !sel.isCollapsed) return;
  if (!$('#selbar').hidden) { hideSelbar(); return; }
  const a = e.target.closest('a');
  if (a && content.contains(a)) {
    if (a.hasAttribute('data-path')) { e.preventDefault(); followLink(a); return; }
    if (a.getAttribute('href')) return;
  }
  const mk = e.target.closest('mark.hl');
  if (mk && !reader.classList.contains('ui')) { editHighlight(mk.dataset.id); return; }
  if (reader.classList.contains('ui')) { toggleUI(false); return; }
  const x = (e.clientX - vp.getBoundingClientRect().left) / vp.clientWidth;
  if (x < 0.3) prev(); else if (x > 0.7) next(); else toggleUI(true);
});
let wheelAt = 0;
vp.addEventListener('wheel', e => {
  const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  if (Math.abs(d) < 20 || Date.now() - wheelAt < 450) return;
  wheelAt = Date.now();
  d > 0 ? next() : prev();
}, { passive: true });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { if (!$('#sheet').hidden) closeSheet(); else if (!$('#selbar').hidden) hideSelbar(); else if (!reader.hidden) toggleUI(); return; }
  if (reader.hidden || !$('#sheet').hidden || /input|textarea/i.test(e.target.tagName)) return;
  if (['ArrowRight', 'PageDown', ' '].includes(e.key)) { e.preventDefault(); next(); }
  if (['ArrowLeft', 'PageUp'].includes(e.key)) { e.preventDefault(); prev(); }
});
addEventListener('resize', () => { clearTimeout(relayT); relayT = setTimeout(relayout, 150); });
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => applySettings());
new MutationObserver(() => applySettings()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

/* --- scrubber --- */
function posOfGlobal(g) {
  const st = R.book.starts;
  let s = 0;
  for (let i = 0; i < st.length; i++) if (st[i] <= g) s = i;
  return { s, o: g - st[s] };
}
$('#scrub').addEventListener('input', e => {
  const g = Math.round(e.target.value / 1000 * (R.book.total - 1));
  const p = posOfGlobal(g);
  const ti = tocIndex(p.s, p.o);
  $('#scrubL').textContent = `Location ${locOf(g)} of ${locOf(R.book.total)}`;
  $('#scrubR').textContent = ti >= 0 ? R.book.toc[ti].label : '';
});
$('#scrub').addEventListener('change', e => {
  const g = Math.round(e.target.value / 1000 * (R.book.total - 1));
  const p = posOfGlobal(g);
  jump(p.s, { offset: p.o });
});

/* --- links & footnotes --- */
function followLink(a) {
  const s = R.book.index.get(a.dataset.path);
  if (s == null) return;
  const frag = a.dataset.frag;
  const label = clean(a.textContent);
  const target = frag ? R.book.chapters[s].node.querySelector('#' + CSS.escape('x-' + frag)) : null;
  const looksNote = a.dataset.note || /^[\[(]?([*†‡§¶]+|\d{1,3}|[a-z])[\])]?$/i.test(label) || a.closest('sup');
  if (target && looksNote) {
    let el = target;
    if (clean(el.textContent).length < 25) el = el.closest('aside,li,p,div,section,dd,td') || el;
    const text = clean(el.textContent).replace(/^[\[(]?([*†‡§¶]+|\d{1,3})[\])]?\.?\s*/, '');
    const b = openSheet('Note', `<p class="snip">${esc(text)}</p><div class="row"><button type="button" class="btn ghost" data-a="go">Go to note</button></div>`);
    b.onclick = e => { if (e.target.closest('[data-a=go]')) { closeSheet(); jump(s, { frag }); } };
    return;
  }
  jump(s, frag ? { frag } : { page: 0 });
}

/* --- selection toolbar --- */
const selbar = $('#selbar');
let selT;
document.addEventListener('selectionchange', () => { clearTimeout(selT); selT = setTimeout(onSelection, 220); });
function selOffsets() {
  const sel = getSelection();
  if (!sel.rangeCount || sel.isCollapsed) return null;
  const rg = sel.getRangeAt(0);
  if (!content.contains(rg.commonAncestorContainer)) return null;
  const a = offsetIn(rg.startContainer, rg.startOffset), b = offsetIn(rg.endContainer, rg.endOffset);
  const text = rg.toString();
  if (!text.trim()) return null;
  return { a, b, text, rect: rg.getBoundingClientRect() };
}
function onSelection() {
  if (reader.hidden || !$('#sheet').hidden) return;
  const so = selOffsets();
  if (!so) { if (!R.selH) hideSelbar(); return; }
  R.selH = null;
  R.sel = so;
  selbar.innerHTML = COLORS.map(c => `<button type="button" class="dot" data-c="${c}" aria-label="Highlight ${c}"><i class="sw-${c}"></i></button>`).join('') +
    `<span class="sep"></span><button type="button" data-a="note">Note</button><button type="button" data-a="copy">Copy</button>` +
    (so.text.trim().split(/\s+/).length <= 3 ? `<button type="button" data-a="define">Look up</button>` : '') +
    `<button type="button" data-a="find">Search</button>`;
  placeSelbar(so.rect);
}
function placeSelbar(rect) {
  selbar.hidden = false;
  const bw = selbar.offsetWidth, bh = selbar.offsetHeight;
  let top = rect.bottom + 14;
  if (top + bh > innerHeight - 50) top = Math.max(8, rect.top - bh - 64);
  selbar.style.top = top + 'px';
  selbar.style.left = clamp(rect.left + rect.width / 2 - bw / 2, 8, innerWidth - bw - 8) + 'px';
}
function hideSelbar() { selbar.hidden = true; R.selH = null; }
function editHighlight(id) {
  const h = R.meta.hl.find(x => x.id === id);
  const mk = $(`mark[data-id="${CSS.escape(id)}"]`, content);
  if (!h || !mk) return;
  R.selH = h;
  selbar.innerHTML = COLORS.map(c => `<button type="button" class="dot${c === h.color ? ' on' : ''}" data-c="${c}" aria-label="Change to ${c}"><i class="sw-${c}"></i></button>`).join('') +
    `<span class="sep"></span><button type="button" data-a="note">${h.note ? 'Edit note' : 'Note'}</button><button type="button" data-a="copy">Copy</button><button type="button" data-a="del">Delete</button>`;
  const rs = $$(`mark[data-id="${CSS.escape(id)}"]`, content).map(m => m.getBoundingClientRect());
  placeSelbar({ top: Math.min(...rs.map(r => r.top)), bottom: Math.max(...rs.map(r => r.bottom)), left: rs[0].left, width: rs[0].width });
}
function addHighlight(color) {
  const so = R.sel;
  if (!so) return null;
  const h = { id: uid(), s: R.s, a: so.a, b: so.b, color, note: '', text: clean(so.text), t: Date.now() };
  R.meta.hl.push(h);
  getSelection().removeAllRanges();
  wrap(h.a, h.b, hlClass(h), h.id);
  R.sel = null; hideSelbar(); saveNow();
  return h;
}
function refreshMarks(h) { $$(`mark[data-id="${CSS.escape(h.id)}"]`, content).forEach(m => { m.className = hlClass(h); }); }
selbar.addEventListener('pointerdown', e => e.preventDefault());
selbar.addEventListener('click', async e => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const h = R.selH;
  if (btn.dataset.c) {
    if (h) { h.color = btn.dataset.c; refreshMarks(h); hideSelbar(); saveNow(); }
    else addHighlight(btn.dataset.c);
    return;
  }
  const a = btn.dataset.a;
  const text = h ? h.text : clean(R.sel?.text);
  if (a === 'copy') {
    try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast('Copying isn’t allowed here'); }
    if (!h) getSelection().removeAllRanges();
    hideSelbar();
  }
  if (a === 'note') editNote(h || addHighlight('yellow'));
  if (a === 'del' && h) {
    R.meta.hl = R.meta.hl.filter(x => x !== h);
    unwrap(`mark[data-id="${CSS.escape(h.id)}"]`);
    hideSelbar(); saveNow(); toast('Highlight deleted');
  }
  if (a === 'define') { getSelection().removeAllRanges(); hideSelbar(); define(text); }
  if (a === 'find') { getSelection().removeAllRanges(); hideSelbar(); showSearch(text); }
});
function editNote(h) {
  if (!h) return;
  hideSelbar();
  const b = openSheet(h.note ? 'Edit note' : 'Add a note', `<p class="snip muted" style="margin-top:0">“${esc(h.text.length > 220 ? h.text.slice(0, 220) + '…' : h.text)}”</p>
    <textarea class="field" id="noteText" placeholder="Your thoughts…">${esc(h.note)}</textarea>
    <div class="row" style="margin-top:12px"><button type="button" class="btn accent" data-a="save">Save note</button>${h.note ? '<button type="button" class="btn ghost" data-a="clear">Remove note</button>' : ''}</div>`);
  setTimeout(() => $('#noteText')?.focus(), 60);
  b.onclick = e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (!a) return;
    h.note = a === 'save' ? $('#noteText').value.trim() : '';
    refreshMarks(h); saveNow(); closeSheet();
    toast(h.note ? 'Note saved' : 'Note removed');
  };
}

/* --- dictionary --- */
async function define(word) {
  word = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  const links = `<p class="small muted">More: <a href="https://en.wiktionary.org/wiki/${encodeURIComponent(word.toLowerCase())}" target="_blank" rel="noopener">Wiktionary</a> · <a href="https://en.wikipedia.org/wiki/Special:Search?search=${encodeURIComponent(word)}" target="_blank" rel="noopener">Wikipedia</a><br>On iPhone you can also use <b>Look Up</b> in the system menu that appears over selected text.</p>`;
  const b = openSheet(word, `<p class="muted">Looking up…</p>${links}`);
  try {
    const ctl = new AbortController(); setTimeout(() => ctl.abort(), 5000);
    const r = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word.toLowerCase())}`, { signal: ctl.signal });
    if (!r.ok) throw new Error(r.status === 404 ? 'none' : 'net');
    const data = await r.json();
    const e0 = data[0];
    const html = (e0.phonetic ? `<p class="muted" style="margin-top:0">${esc(e0.phonetic)}</p>` : '') +
      data.flatMap(e => e.meanings).slice(0, 4).map(m => `<h3>${esc(m.partOfSpeech)}</h3>` + m.definitions.slice(0, 3).map((d, i) => `<p class="defn">${i + 1}. ${esc(d.definition)}${d.example ? ` <i>“${esc(d.example)}”</i>` : ''}</p>`).join('')).join('');
    if (!$('#sheet').hidden && $('#sheetTitle').textContent === word) b.innerHTML = html + links;
  } catch (e) {
    if (!$('#sheet').hidden && $('#sheetTitle').textContent === word)
      b.innerHTML = `<p>${e.message === 'none' ? 'No dictionary entry found.' : 'The dictionary needs an internet connection, and isn’t reachable from here.'}</p>${links}`;
  }
}

/* --- contents --- */
function showToc() {
  const B = R.book, cur = tocIndex();
  const b = openSheet('Contents', `<p class="muted small" style="margin-top:0">${esc(R.meta.title)} · ${locOf(B.total)} locations</p><div class="list">${B.toc.map((t, i) =>
    `<button type="button" class="li${i === cur ? ' cur' : ''}" data-i="${i}" style="padding-left:${t.depth * 18}px"><span class="grow">${esc(t.label)}</span><span class="loc">${locOf(B.starts[t.s] + t.o)}</span></button>`).join('')}</div>`);
  b.querySelector('.cur')?.scrollIntoView({ block: 'center' });
  b.onclick = e => {
    const i = e.target.closest('[data-i]')?.dataset.i;
    if (i == null) return;
    const t = B.toc[+i];
    closeSheet(); toggleUI(false);
    jump(t.s, { offset: t.o });
  };
}

/* --- search --- */
let lastQuery = '';
function showSearch(q) {
  const b = openSheet('Search this book', `<form id="sForm" role="search"><input class="field" id="sIn" type="search" placeholder="Word or phrase" autocomplete="off" enterkeyhint="search"></form><div id="sRes"></div>`);
  const inp = $('#sIn');
  inp.value = q ?? lastQuery;
  $('#sForm').onsubmit = e => { e.preventDefault(); runSearch(inp.value); inp.blur(); };
  if (inp.value) runSearch(inp.value); else setTimeout(() => inp.focus(), 60);
  b.onclick = e => {
    const r = e.target.closest('[data-s]');
    if (!r) return;
    closeSheet(); toggleUI(false);
    const s = +r.dataset.s, a = +r.dataset.a, z = +r.dataset.b;
    jump(s, { offset: a, flash: [a, z], force: true });
  };
}
function runSearch(q) {
  q = q.trim(); lastQuery = q;
  const out = $('#sRes');
  if (!q) { out.innerHTML = ''; return; }
  const re = new RegExp(reEsc(q).replace(/\s+/g, '\\s+'), 'giu');
  const hits = [];
  R.book.chapters.forEach((c, s) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(c.text)) && hits.length < 500) {
      hits.push({ s, a: m.index, b: m.index + m[0].length });
      if (m[0].length === 0) re.lastIndex++;
    }
  });
  const label = (s, o) => { const i = tocIndex(s, o); return i >= 0 ? R.book.toc[i].label : ''; };
  out.innerHTML = `<h3>${hits.length >= 500 ? '500+' : hits.length} result${hits.length === 1 ? '' : 's'}</h3><div class="list">` + hits.slice(0, 300).map(h => {
    const t = R.book.chapters[h.s].text;
    const pre = clean(t.slice(Math.max(0, h.a - 70), h.a)), mid = clean(t.slice(h.a, h.b)), post = clean(t.slice(h.b, h.b + 90));
    return `<button type="button" class="li" data-s="${h.s}" data-a="${h.a}" data-b="${h.b}" style="flex-direction:column;align-items:stretch;gap:2px">
      <span class="loc">${esc(label(h.s, h.a))} · Location ${locOf(R.book.starts[h.s] + h.a)}</span>
      <span class="snip">…${esc(pre)} <mark>${esc(mid)}</mark> ${esc(post)}…</span></button>`;
  }).join('') + '</div>';
}

/* --- notebook --- */
let nbTab = 'all';
function showNotebook() {
  const B = R.book;
  const items = [
    ...R.meta.hl.map(h => ({ kind: h.note ? 'note' : 'hl', h, s: h.s, o: h.a })),
    ...R.meta.bm.map(b => ({ kind: 'bm', b, s: b.s, o: b.o })),
  ].sort((x, y) => (B.starts[x.s] + x.o) - (B.starts[y.s] + y.o));
  const label = (s, o) => { const i = tocIndex(s, o); return i >= 0 ? B.toc[i].label : ''; };
  const render = () => {
    const list = items.filter(it => nbTab === 'all' || (nbTab === 'hl' ? it.kind !== 'bm' : it.kind === nbTab));
    const count = k => items.filter(it => k === 'hl' ? it.kind !== 'bm' : it.kind === k).length;
    return `<div class="tabs">${[['all', 'All', items.length], ['hl', 'Highlights', count('hl')], ['note', 'Notes', count('note')], ['bm', 'Bookmarks', count('bm')]].map(([k, l, n]) => `<button type="button" data-tab="${k}" class="${nbTab === k ? 'on' : ''}">${l} ${n}</button>`).join('')}</div>` +
      (list.length ? list.map(it => {
        const g = B.starts[it.s] + it.o;
        const kind = it.kind === 'bm' ? 'Bookmark' : it.kind === 'note' ? 'Note' : 'Highlight';
        const sw = it.kind === 'bm' ? `<span class="sw" style="background:var(--accent);border-radius:2px"></span>` : `<span class="sw sw-${it.h.color}"></span>`;
        const id = (it.h || it.b).id;
        return `<div class="nb"><button type="button" class="go" data-go="${it.s}:${it.o}">
          <div class="meta">${sw}${kind} · ${esc(label(it.s, it.o))} · Location ${locOf(g)}</div>
          <q>${esc(it.kind === 'bm' ? it.b.text : it.h.text)}</q>${it.h?.note ? `<div class="note">${esc(it.h.note)}</div>` : ''}</button>
          <button type="button" class="icon" data-del="${esc(id)}" aria-label="Delete ${kind.toLowerCase()}">${ICON.trash}</button></div>`;
      }).join('') + `<div class="row" style="margin-top:16px"><button type="button" class="btn ghost" data-copy>Copy all as text</button></div>`
        : `<p class="muted">${nbTab === 'bm' ? 'Tap the bookmark icon at the top to bookmark a page.' : 'Press and hold on text, then choose a colour to highlight it.'}</p>`);
  };
  const b = openSheet('Notebook', render());
  b.onclick = async e => {
    const t = e.target.closest('[data-tab]');
    if (t) { nbTab = t.dataset.tab; b.innerHTML = render(); return; }
    const go = e.target.closest('[data-go]');
    if (go) { const [s, o] = go.dataset.go.split(':').map(Number); closeSheet(); toggleUI(false); jump(s, { offset: o }); return; }
    const d = e.target.closest('[data-del]');
    if (d) {
      const id = d.dataset.del;
      if (R.meta.hl.some(h => h.id === id)) { R.meta.hl = R.meta.hl.filter(h => h.id !== id); unwrap(`mark[data-id="${CSS.escape(id)}"]`); }
      else R.meta.bm = R.meta.bm.filter(x => x.id !== id);
      const i = items.findIndex(it => (it.h || it.b).id === id); if (i >= 0) items.splice(i, 1);
      saveNow(); afterMove(); b.innerHTML = render(); return;
    }
    if (e.target.closest('[data-copy]')) {
      const txt = `${R.meta.title}${R.meta.author ? ' — ' + R.meta.author : ''}\n\n` + items.map(it => {
        const head = `${it.kind === 'bm' ? 'Bookmark' : 'Highlight'} · ${label(it.s, it.o)} · Location ${locOf(B.starts[it.s] + it.o)}`;
        return it.kind === 'bm' ? `${head}\n${it.b.text}` : `${head}\n“${it.h.text}”${it.h.note ? `\nNote: ${it.h.note}` : ''}`;
      }).join('\n\n');
      try { await navigator.clipboard.writeText(txt); toast('Notebook copied'); } catch { toast('Copying isn’t allowed here'); }
    }
  };
}

/* --- display settings --- */
function showSettings() {
  const render = () => `
    <h3>Page colour</h3>
    <div class="opts">${['white', 'sepia', 'green', 'black'].map(t => `<button type="button" class="opt theme-${t}${themeName() === t ? ' on' : ''}" data-theme="${t}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div>
    <h3>Typeface</h3>
    <div class="opts fontopts">${Object.entries(FONTS).map(([k, [n, f]]) => `<button type="button" class="opt${S.font === k ? ' on' : ''}" data-font="${k}" style="font-family:${esc(f)}">${n}</button>`).join('')}</div>
    <h3>Text size</h3>
    <div class="stepper"><button type="button" data-size="-1" aria-label="Smaller text" style="font-size:14px">A</button><output>${S.size}</output><button type="button" data-size="1" aria-label="Larger text" style="font-size:22px">A</button></div>
    <h3>Line spacing</h3>
    <div class="opts">${[[1.35, 'Compact'], [1.6, 'Normal'], [1.9, 'Airy']].map(([v, l]) => `<button type="button" class="opt${S.lh === v ? ' on' : ''}" data-lh="${v}">${l}</button>`).join('')}</div>
    <h3>Margins</h3>
    <div class="opts">${['Narrow', 'Normal', 'Wide'].map((l, i) => `<button type="button" class="opt${S.margin === i ? ' on' : ''}" data-margin="${i}">${l}</button>`).join('')}</div>
    <h3>Alignment</h3>
    <div class="opts"><button type="button" class="opt${S.justify ? ' on' : ''}" data-justify="1">Justified</button><button type="button" class="opt${!S.justify ? ' on' : ''}" data-justify="0">Left</button></div>
    <div class="row" style="margin-top:18px"><button type="button" class="btn ghost" data-reset>Reset to defaults</button></div>`;
  const b = openSheet('Display', render());
  b.onclick = e => {
    const t = e.target.closest('button');
    if (!t) return;
    const d = t.dataset;
    if (d.theme) S.theme = d.theme;
    if (d.font) S.font = d.font;
    if (d.size) S.size = clamp(S.size + (+d.size), 12, 36);
    if (d.lh) S.lh = +d.lh;
    if (d.margin) S.margin = +d.margin;
    if (d.justify) S.justify = d.justify === '1';
    if ('reset' in d) Object.assign(S, { theme: null, font: DEF.font, size: DEF.size, lh: DEF.lh, margin: DEF.margin, justify: DEF.justify });
    saveSettings(); applySettings(); relayout();
    if (d.font && document.fonts) document.fonts.load(`16px ${FONTS[S.font][1]}`).then(() => relayout()).catch(() => {});
    const top = b.scrollTop; b.innerHTML = render(); b.scrollTop = top;
  };
}

/* ---------------- Boot ---------------- */
applySettings();
(async () => {
  await DB.ready();
  try { navigator.storage?.persist?.(); } catch {}
  await refreshLibrary();
})();
try {
  if ('serviceWorker' in navigator && location.protocol === 'https:' && !/claude|anthropic/i.test(location.hostname))
    navigator.serviceWorker.register('sw.js').catch(() => {});
} catch {}
}
