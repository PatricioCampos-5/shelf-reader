-- The upload page served to your phone. Self-contained: no internet needed.
return [==[<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Book Drop</title>
<style>
:root{color-scheme:light dark;--bg:light-dark(#fff,#111113);--ink:light-dark(#18181b,#ececee);--mut:light-dark(#66666e,#9a9aa3);--line:light-dark(#e2e2e6,#2c2c32);--panel:light-dark(#f3f3f5,#1c1c20);--acc:light-dark(#d9432a,#ff6a4d)}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;-webkit-text-size-adjust:100%}
header{background:light-dark(#d9432a,#b5381f);color:#fff;padding:calc(env(safe-area-inset-top) + 28px) 20px 26px}
.w{max-width:640px;margin:0 auto}
h1{font:600 clamp(30px,8vw,40px)/1.08 Georgia,'Times New Roman',serif;margin:0 0 8px}
header p{margin:0;opacity:.9}
main{padding:20px 20px calc(env(safe-area-inset-bottom) + 40px)}
.pick{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;min-height:150px;border:2px dashed var(--line);border-radius:18px;text-align:center;padding:20px;cursor:pointer}
.pick.over{border-color:var(--acc);background:var(--panel)}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:50px;padding:0 26px;border-radius:999px;background:var(--ink);color:var(--bg);font-weight:600;font-size:17px;border:0}
.pick small{color:var(--mut)}
input[type=file]{position:absolute;opacity:0;width:1px;height:1px}
h2{font-size:14px;color:var(--mut);font-weight:600;margin:28px 0 8px}
ul{list-style:none;margin:0;padding:0}
li{padding:12px 0;border-bottom:1px solid var(--line)}
.row{display:flex;justify-content:space-between;gap:12px;align-items:baseline}
.name{font-weight:600;overflow-wrap:anywhere}
.meta{font-size:13px;color:var(--mut);white-space:nowrap}
.bar{height:6px;border-radius:3px;background:var(--panel);margin-top:8px;overflow:hidden}
.bar i{display:block;height:100%;width:0;background:var(--acc);transition:width .15s}
.ok{color:light-dark(#1d7a3a,#5fd47f)}.err{color:var(--acc)}
.note{font-size:13px;color:var(--mut);margin-top:24px}
@media(prefers-reduced-motion:reduce){.bar i{transition:none}}
</style>
</head>
<body>
<header><div class="w"><h1>Send books to your Kindle</h1><p id="where">Connected to KOReader</p></div></header>
<main class="w">
  <label class="pick" id="drop" for="files">
    <span class="btn">Choose books</span>
    <small>EPUB, PDF, MOBI, AZW3, FB2, CBZ, DjVu, TXT and more. Pick several at once.<br>Fonts (.ttf, .otf) go to KOReader’s fonts; .css files become style tweaks.</small>
  </label>
  <input type="file" id="files" multiple>
  <div id="qwrap" hidden><h2>Sending</h2><ul id="queue"></ul></div>
  <h2>On your Kindle <span id="count"></span></h2>
  <ul id="list"><li class="meta">Loading…</li></ul>
  <p class="note">Keep the Kindle awake with Book Drop open until sending finishes. Books appear in KOReader’s file browser straight away.</p>
</main>
<script>
{
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const size = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const queue = [];
let busy = false;

async function info() {
  try {
    const r = await (await fetch('/api/info')).json();
    $('#where').textContent = 'Saving to ' + r.folder + (r.free ? ' · ' + size(r.free) + ' free' : '');
  } catch { $('#where').textContent = 'Can’t reach the Kindle. Is Book Drop still running?'; }
}
async function list() {
  try {
    const files = await (await fetch('/api/files')).json();
    $('#count').textContent = files.length ? '(' + files.length + ')' : '';
    $('#list').innerHTML = files.length ? files.slice(0, 60).map(f =>
      `<li><div class="row"><span class="name">${esc(f.name)}</span><span class="meta">${size(f.size)}</span></div></li>`).join('')
      : '<li class="meta">No books in this folder yet.</li>';
  } catch { $('#list').innerHTML = '<li class="meta err">Couldn’t load the list.</li>'; }
}
function add(files) {
  for (const f of files) {
    const li = document.createElement('li');
    li.innerHTML = `<div class="row"><span class="name">${esc(f.name)}</span><span class="meta">${size(f.size)}</span></div><div class="bar"><i></i></div><div class="meta st">Waiting…</div>`;
    $('#queue').append(li);
    queue.push({ f, li });
  }
  $('#qwrap').hidden = false;
  run();
}
function send({ f, li }) {
  return new Promise(res => {
    const bar = li.querySelector('.bar i'), st = li.querySelector('.st');
    const x = new XMLHttpRequest();
    x.open('POST', '/api/upload?name=' + encodeURIComponent(f.name));
    x.upload.onprogress = e => { if (e.lengthComputable) { const p = e.loaded / e.total * 100; bar.style.width = p + '%'; st.textContent = Math.floor(p) + '%'; } };
    x.onload = () => {
      let r = {}; try { r = JSON.parse(x.responseText); } catch {}
      if (x.status === 200) { bar.style.width = '100%'; st.className = 'meta st ok'; st.textContent = r.name && r.name !== f.name ? 'Saved as ' + r.name : 'Sent'; }
      else { bar.style.width = '0'; st.className = 'meta st err'; st.textContent = r.error || 'Failed (' + x.status + ')'; }
      res();
    };
    x.onerror = () => { st.className = 'meta st err'; st.textContent = 'Connection lost. Is the Kindle awake and on Wi-Fi?'; res(); };
    st.textContent = 'Sending…';
    x.send(f);
  });
}
async function run() {
  if (busy) return;
  busy = true;
  while (queue.length) await send(queue.shift());
  busy = false;
  list(); info();
}
$('#files').addEventListener('change', e => { add([...e.target.files]); e.target.value = ''; });
const drop = $('#drop');
['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(t => drop.addEventListener(t, () => drop.classList.remove('over')));
drop.addEventListener('drop', e => { e.preventDefault(); add([...e.dataTransfer.files]); });
info(); list();
}
</script>
</body>
</html>]==]
