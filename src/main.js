import '@fontsource/tajawal/400.css';
import '@fontsource/tajawal/500.css';
import '@fontsource/tajawal/700.css';
import '@fontsource/tajawal/800.css';
import './styles.css';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
// Native recorder (android/app/src/main/java/com/eb3atly/recorder/AudioRecorderPlugin.java)
const AudioRecorder = registerPlugin('AudioRecorder');
import { loadMeta, saveMeta, putBlob, getBlob, deleteBlobs, listBlobIds } from './storage.js';
import { ZipWriter, readZipIndex, entryBlob } from './zip.js';

const isNative = Capacitor.isNativePlatform();
const $ = s => document.querySelector(s);
const ICON = {
  play:'<path d="M8 5v14l11-7z"/>', pause:'<path d="M6 5h4v14H6zm8 0h4v14h-4z"/>',
  edit:'<path d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75zM20.7 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75z"/>',
  folder:'<path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8z"/>',
  dl:'<path d="M19 9h-4V3H9v6H5l7 7zM5 18v2h14v-2z"/>',
  del:'<path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6zM19 4h-3.5l-1-1h-5l-1 1H5v2h14z"/>',
  mic:'<path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V22h2v-3.08A7 7 0 0 0 19 12z"/>',
  up:'<path d="M7.4 14.6 12 10l4.6 4.6 1.4-1.4L12 7.2l-6 6z"/>',
  merge:'<path d="M7 4h2v5l3 3 3-3V4h2v5.5l-5 5-5-5zM11 14h2v6h-2z"/>',
  down:'<path d="M16.6 9.4 12 14l-4.6-4.6L6 10.8l6 6 6-6z"/>'
};
const ico = k => `<svg viewBox="0 0 24 24">${ICON[k]}</svg>`;
const PAIRS = [['#8B5CFF','#2DA8FF'],['#39FF88','#2DA8FF'],['#2DA8FF','#8B5CFF'],['#39FF88','#8B5CFF']];
const PEAK_MAX_BYTES = 12 * 1024 * 1024; // larger parts are not decoded for the waveform (memory)
const BACKUP_TYPE = 'application/zip';

/* ---------- state ----------
 * A recording (rec) has one or more parts. Each part is one audio file in IndexedDB.
 * The first part's key is the recording id, so older saves keep working.
 * rec.dur / rec.size / rec.ext are derived from the parts (syncRec).
 */
const nid = () => 'i' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
// Every folder has a parentId (null = top level). Missing parents and loops are cut, so the folder becomes top-level.
function fixTree() {
  const ids = new Set(state.folders.map(f => f.id));
  for (const f of state.folders) if (!ids.has(f.parentId) || f.parentId === f.id) f.parentId = null;
  for (const f of state.folders) {
    const seen = new Set([f.id]);
    let p = f.parentId;
    while (p) {
      if (seen.has(p)) { f.parentId = null; break }
      seen.add(p);
      p = (state.folders.find(x => x.id === p) || {}).parentId || null;
    }
  }
}
let ready = false; // nothing is written to storage until the saved state has been loaded
function syncRec(r) {
  r.dur = r.parts.reduce((a, p) => a + (p.dur || 0), 0);
  r.size = r.parts.reduce((a, p) => a + (p.size || 0), 0);
  r.ext = r.parts[0] ? r.parts[0].ext : '.webm';
}
function recToMeta(r) {
  return {
    id: r.id, name: r.name, folderId: r.folderId, order: r.order, date: r.date.toISOString(),
    markers: r.markers || [], dur: r.dur, size: r.size, ext: r.ext,
    parts: r.parts.map(p => ({ key: p.key, ext: p.ext, dur: p.dur, size: p.size })) // p.url is never saved
  };
}
// Saving is debounced: many changes in a row write the library once. It is written at once when the app goes to the background.
let saveTimer = null;
function persist() {
  if (!ready) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 250);
}
function flushSave() {
  clearTimeout(saveTimer); saveTimer = null;
  if (!ready) return;
  const ok = saveMeta({
    folders: state.folders,
    recs: state.recs.map(recToMeta),
    quality: state.quality, denoise: state.denoise, lastFolder: state.lastFolder,
    lastBackup: state.lastBackup ? state.lastBackup.toISOString() : null
  });
  if (!ok) toast('مساحة التخزين ممتلئة. التغييرات الأخيرة ممكن ما تتحفظش');
}
document.addEventListener('visibilitychange', () => { if (document.hidden) flushSave() });
window.addEventListener('pagehide', flushSave);
async function hydrate() {
  const meta = loadMeta();
  if (meta) {
    if (Array.isArray(meta.folders) && meta.folders.length) state.folders = meta.folders;
    state.quality = meta.quality || state.quality;
    state.denoise = meta.denoise ?? state.denoise;
    state.lastFolder = meta.lastFolder || null;
    state.lastBackup = meta.lastBackup ? new Date(meta.lastBackup) : null;
    if (!['m4a-mid', 'm4a-high'].includes(state.quality)) state.quality = 'm4a-high'; // old "WAV" option is gone
  }
  if (!state.folders.length) state.folders = [{ id: nid(), name: 'عام' }];
  fixTree();
  if (meta) {
    // Only metadata is loaded here. Audio is read from IndexedDB when a recording is played or shared.
    // A real read error throws and stops loading, so nothing gets dropped or overwritten.
    const ids = await listBlobIds();
    const recs = [];
    for (const r of meta.recs || []) {
      if (!r || typeof r.id !== 'string') continue;
      const rawParts = Array.isArray(r.parts) && r.parts.length
        ? r.parts.filter(p => p && typeof p.key === 'string')
        : [{ key: r.id, ext: r.ext || '.webm', dur: Number(r.dur) || 0, size: r.size }]; // saves from before parts
      const parts = rawParts.filter(p => ids.has(p.key)); // audio missing: that part is skipped
      if (!parts.length) continue;
      for (const p of parts) {
        p.dur = Number(p.dur) || 0;
        if (typeof p.size !== 'number') { const b = await getBlob(p.key); p.size = b ? b.size : 0 }
      }
      const d = new Date(r.date);
      const date = isNaN(d) ? new Date() : d;
      const folderId = state.folders.some(f => f.id === r.folderId) ? r.folderId : state.folders[0].id;
      const rec = {
        id: r.id, name: String(r.name || 'تسجيل'), folderId,
        order: typeof r.order === 'number' ? r.order : date.getTime(),
        date, markers: Array.isArray(r.markers) ? r.markers : [], parts
      };
      syncRec(rec);
      recs.push(rec);
    }
    state.recs = recs;
    // Audio that no metadata points to is kept (not pruned): it may be a recording saved just before a crash.
  }
  ready = true;
}
const state = { folders: [{ id: 'f1', name: 'عام', parentId: null }, { id: 'f2', name: 'شغل', parentId: null }, { id: 'f3', name: 'أفكار', parentId: null }], recs: [], cur: null, screen: 'home', q: '', playing: null, lastFolder: null, quality: 'm4a-high', denoise: true, lastBackup: null };

/* ---------- helpers ---------- */
const fmt = s => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') };
const fmtT = s => { s = Math.floor(s); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0') };
const dateStr = d => d.toLocaleDateString('ar-EG', { day: 'numeric', month: 'short' }) + ' · ' + d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
let toastT; function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2600) }
const folderName = id => (state.folders.find(f => f.id === id) || {}).name || 'بدون فولدر';
const css = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const count = id => state.recs.filter(r => r.folderId === id).length;
const countTxt = n => n === 0 ? 'فاضي' : n === 1 ? 'تسجيل واحد' : n === 2 ? 'تسجيلان' : n + ' تسجيلات';
const findRec = id => state.recs.find(x => x.id === id);
const childrenOf = id => state.folders.filter(f => (f.parentId || null) === (id || null));
// e.g. "شغل › مشاريع"
function folderPath(id) {
  const parts = []; let f = state.folders.find(x => x.id === id);
  for (let g = 0; f && g < 50; g++) { parts.unshift(f.name); f = state.folders.find(x => x.id === f.parentId) }
  return parts.join(' › ') || 'بدون فولدر';
}
// ids of a folder and every folder inside it
function subtreeIds(id) {
  const out = new Set();
  const walk = x => { out.add(x); childrenOf(x).forEach(c => walk(c.id)) };
  walk(id); return out;
}
const countTree = id => { const s = subtreeIds(id); return state.recs.filter(r => s.has(r.folderId)).length };

/* ---------- navigation ---------- */
const SCREENS = ['home', 'recpage', 'files', 'fview', 'settings'];
function show(n) { state.screen = n; SCREENS.forEach(s => $('#' + s).classList.toggle('hidden', s !== n)); render() }
function render() {
  persist();
  $('#homeSub').textContent = state.recs.length ? `${state.recs.length} تسجيل في ${state.folders.length} فولدرات` : 'سجّل وخزّن وقسّم تسجيلاتك';
  $('#filesSub').textContent = `${state.folders.length} فولدرات · ${state.recs.length} تسجيل`;
  if (state.screen === 'files') renderFolders();
  if (state.screen === 'settings') renderSettings();
  if (state.screen === 'fview') renderList();
}
function renderFolders() { folderCards(null, $('#folList'), true) }
function folderCards(parentId, el, addBtn) {
  el.innerHTML = '';
  childrenOf(parentId).forEach((f, i) => {
    const [c1, c2] = PAIRS[i % PAIRS.length], n = countTree(f.id), kids = childrenOf(f.id).length;
    const b = document.createElement('button'); b.className = 'fbtn'; b.style.setProperty('--c1', c1); b.style.setProperty('--c2', c2);
    b.innerHTML = `<span class="fi">${ico('folder')}</span><span class="ft"><div class="fn"></div><div class="fc">${kids ? kids + ' فولدر · ' : ''}${countTxt(n)}</div></span><span class="fb">${n}</span>`;
    b.querySelector('.fn').textContent = f.name; b.onclick = () => openFolder(f.id); el.appendChild(b);
  });
  if (addBtn) { const a = document.createElement('button'); a.className = 'fbtn add'; a.textContent = '+ فولدر جديد'; a.onclick = newFolder; el.appendChild(a) }
}
function openFolder(id) { state.cur = id; state.q = ''; $('#q').value = ''; show('fview') }
function renderList() {
  const el = $('#list'); el.innerHTML = '';
  $('#fvTitle').textContent = folderPath(state.cur);
  const sub = $('#subF');
  sub.classList.toggle('hidden', !!state.q || !childrenOf(state.cur).length);
  folderCards(state.cur, sub, false);
  // Manual order: higher "order" is higher in the list. New recordings get the newest value, so they start at the top.
  const items = state.recs.filter(r => r.folderId === state.cur && r.name.toLowerCase().includes(state.q.toLowerCase())).sort((a, b) => b.order - a.order);
  if (!items.length) { el.innerHTML = `<div class="empty"><strong>مفيش تسجيلات هنا</strong>سجّل من الشاشة الرئيسية واختار الفولدر ده وقت الحفظ، أو استورد ملف من الجهاز من خيارات الفولدر.</div>`; return }
  items.forEach(r => {
    const d = document.createElement('div'); d.className = 'rec' + (state.playing === r.id ? ' playing' : '');
    const parts = r.parts.length > 1 ? `<span>${r.parts.length} أجزاء</span>` : '';
    d.innerHTML = `<button class="play" aria-label="تشغيل">${ico('play')}</button><div class="meta"><div class="name"></div><div class="sub"><span>${fmt(r.dur)}</span><span>${dateStr(r.date)}</span>${parts}${(r.markers && r.markers.length) ? `<span style="color:var(--b)">⚑ ${r.markers.length}</span>` : ''}</div></div><button class="more" aria-label="خيارات">⋮</button>`;
    d.querySelector('.name').textContent = r.name;
    d.querySelector('.play').onclick = () => openPlayer(r.id);
    d.querySelector('.meta').onclick = () => openPlayer(r.id);
    d.querySelector('.more').onclick = () => recOptions(r.id);
    el.appendChild(d);
  });
}
$('#tRec').onclick = () => { contTarget = null; setRecUI(false); show('recpage') };
$('#tFiles').onclick = () => show('files');
$('#fBack').onclick = () => show('home');
$('#vBack').onclick = goUp;
// From a folder inside another folder, go up one level; from a top-level folder, go to the files list.
function goUp() {
  const f = state.folders.find(x => x.id === state.cur);
  if (f && f.parentId) openFolder(f.parentId); else show('files');
}
$('#rBack').onclick = () => { if (busy) { toast('أنهِ التسجيل أو الغيه الأول'); return } contTarget = null; show('home') };
$('#fvMore').onclick = () => folderOptions();
$('#q').oninput = e => { state.q = e.target.value.trim(); renderList() };

/* ---------- modal ---------- */
let modalLock = false, saving = false;
function openModal(html) { $('#modal').innerHTML = html; $('#scrim').classList.add('open') }
function closeModal() { modalLock = false; $('#scrim').classList.remove('open') }
$('#scrim').addEventListener('click', e => { if (e.target.id === 'scrim' && !modalLock) closeModal() });
function askText(title, val, ok) {
  openModal(`<h3>${title}</h3><input type="text" id="mi"><div class="m-actions"><button id="mc">إلغاء</button><button class="pri" id="mo">حفظ</button></div>`);
  const i = $('#mi'); i.value = val || ''; i.focus(); i.select();
  const go = () => { const v = i.value.trim(); if (!v) return; closeModal(); ok(v) };
  $('#mo').onclick = go; $('#mc').onclick = closeModal; i.onkeydown = e => { if (e.key === 'Enter') go() };
}
function newFolder() { askText('فولدر جديد', '', v => { state.folders.push({ id: nid(), name: v }); render() }) }

// Removes the audio of a recording from storage and its object URLs.
function dropRecAudio(r) { revokeUrl(r); deleteBlobs(r.parts.map(p => p.key)).catch(() => {}) }

function folderOptions() {
  const f = state.folders.find(x => x.id === state.cur); if (!f) return;
  openModal(`<h3></h3><button class="opt" id="o4">${ico('dl')}تصدير الفولدر كملف ZIP (كل تسجيلاته)</button><button class="opt" id="o3">${ico('dl')}استيراد ملف صوتي من الجهاز</button><button class="opt" id="o8">${ico('folder')}إضافة فولدر جوه الفولدر ده</button><button class="opt" id="o9">${ico('folder')}نقل الفولدر لمكان تاني</button><button class="opt" id="o1">${ico('edit')}إعادة تسمية الفولدر</button><button class="opt danger" id="o2">${ico('del')}حذف الفولدر</button>`);
  $('#modal h3').textContent = f.name;
  $('#o4').onclick = () => { closeModal(); exportFolder(f.id) };
  $('#o3').onclick = () => { closeModal(); pickAudio(f.id) };
  $('#o8').onclick = () => { closeModal(); askText('فولدر جوه «' + f.name + '»', '', v => { state.folders.push({ id: nid(), name: v, parentId: f.id }); render(); toast('اتعمل الفولدر «' + v + '»') }) };
  $('#o9').onclick = () => { closeModal(); moveFolder(f.id) };
  $('#o1').onclick = () => { closeModal(); askText('اسم الفولدر', f.name, v => { f.name = v; render() }) };
  $('#o2').onclick = () => {
    // Recordings directly in this folder go to its parent (or to a top-level folder). Sub-folders move up one level.
    const outside = state.folders.filter(x => !subtreeIds(f.id).has(x.id));
    if (!outside.length) { closeModal(); toast('لازم يفضل فولدر واحد على الأقل'); return }
    const base = f.parentId ? state.folders.find(x => x.id === f.parentId) : (outside.find(x => !x.parentId) || outside[0]);
    const n = count(f.id), kids = childrenOf(f.id).length;
    const msg = (n ? `فيه ${n} تسجيل هيتنقلوا لفولدر «${base.name}».` : 'الفولدر ما فيهوش تسجيلات مباشرة.') +
      (kids ? ` والـ${kids} فولدر اللي جوّاه هيفضلوا موجودين.` : '');
    openModal(`<h3></h3><p style="color:var(--muted);line-height:1.8">${msg}</p><div class="m-actions"><button id="mc">إلغاء</button><button class="danger" id="mo">حذف الفولدر</button></div>`);
    $('#modal h3').textContent = 'حذف «' + f.name + '»؟';
    $('#mc').onclick = closeModal;
    $('#mo').onclick = () => {
      state.recs.forEach(r => { if (r.folderId === f.id) r.folderId = base.id });
      state.folders.forEach(x => { if (x.parentId === f.id) x.parentId = f.parentId || null });
      state.folders = state.folders.filter(x => x.id !== f.id);
      state.cur = f.parentId || null; closeModal(); show(state.cur ? 'fview' : 'files');
    };
  };
}
// Pick a new place for a folder (top level or inside another folder). A folder can't go inside itself.
function moveFolder(id) {
  const f = state.folders.find(x => x.id === id); if (!f) return;
  const banned = subtreeIds(id);
  openModal(`<h3></h3><div id="fl"></div>`);
  $('#modal h3').textContent = 'نقل «' + f.name + '» إلى';
  const add = (label, pid) => {
    const b = document.createElement('button'); b.className = 'opt'; b.innerHTML = ico('folder') + '<span></span>' + ((f.parentId || null) === pid ? '<span style="margin-right:auto;color:var(--g)">✓</span>' : '');
    b.querySelector('span').textContent = label;
    b.onclick = () => { f.parentId = pid; closeModal(); render(); toast('اتنقل «' + f.name + '»') };
    $('#fl').appendChild(b);
  };
  add('الرئيسية (فولدر عادي)', null);
  state.folders.filter(x => !banned.has(x.id)).forEach(x => add(folderPath(x.id), x.id));
}
function recOptions(id) {
  const r = findRec(id); if (!r) return;
  openModal(`<h3></h3><button class="opt" id="o5">${ico('mic')}كمّل التسجيل ده (إضافة على الآخر)</button><button class="opt" id="o8">${ico('merge')}دمج مع تسجيل تاني</button><button class="opt" id="o6">${ico('up')}تحريك لفوق</button><button class="opt" id="o7">${ico('down')}تحريك لتحت</button><button class="opt" id="o1">${ico('edit')}إعادة تسمية</button><button class="opt" id="o2">${ico('folder')}نقل إلى فولدر</button><button class="opt" id="o3">${ico('dl')}حفظ / مشاركة الملف</button><button class="opt danger" id="o4">${ico('del')}حذف التسجيل</button>`);
  $('#modal h3').textContent = r.name;
  $('#o5').onclick = () => { closeModal(); startContinue(id) };
  $('#o8').onclick = () => { closeModal(); mergePick(id) };
  $('#o6').onclick = () => { closeModal(); moveOrder(id, -1) };
  $('#o7').onclick = () => { closeModal(); moveOrder(id, 1) };
  $('#o1').onclick = () => { closeModal(); askText('اسم التسجيل', r.name, v => { r.name = v; render(); if (state.playing === id) $('#pTitle').textContent = v }) };
  $('#o2').onclick = () => moveRec(id);
  $('#o3').onclick = () => { closeModal(); shareRecording(r) };
  $('#o4').onclick = () => {
    openModal(`<h3>حذف التسجيل؟</h3><p style="color:var(--muted)">مش هتقدر ترجّعه بعد كده.</p><div class="m-actions"><button id="mc">إلغاء</button><button class="danger" id="mo">حذف</button></div>`);
    $('#mc').onclick = closeModal;
    $('#mo').onclick = () => { if (state.playing === id) closePlayer(); dropRecAudio(r); state.recs = state.recs.filter(x => x.id !== id); closeModal(); render(); toast('اتحذف') };
  };
}
// Merging: pick the other recording, then choose which one plays first. Audio parts are kept, not copied.
function mergePick(id) {
  const a = findRec(id); if (!a) return;
  const others = state.recs.filter(x => x.id !== id).sort((x, y) => folderName(x.folderId).localeCompare(folderName(y.folderId)) || (y.order - x.order));
  if (!others.length) { toast('مفيش تسجيل تاني تدمجه'); return }
  openModal(`<h3></h3><p style="color:var(--muted)">اختار التسجيل اللي هيتدمج مع «${''}»</p><div id="ml" style="max-height:50vh;overflow-y:auto"></div><div class="m-actions"><button id="mc">إلغاء</button></div>`);
  $('#modal h3').textContent = 'دمج «' + a.name + '»';
  $('#modal p').textContent = 'اختار التسجيل اللي هيتدمج معاه:';
  others.forEach(x => {
    const b = document.createElement('button'); b.className = 'opt';
    b.innerHTML = ico('mic') + '<span></span>';
    b.querySelector('span').textContent = x.name + ' · ' + folderPath(x.folderId);
    b.onclick = () => mergeOrder(a.id, x.id);
    $('#ml').appendChild(b);
  });
  $('#mc').onclick = closeModal;
}
function mergeOrder(aId, bId) {
  const a = findRec(aId), b = findRec(bId); if (!a || !b) return;
  openModal(`<h3>أيهم يكون الأول؟</h3><p style="color:var(--muted);line-height:1.8">التسجيلين هيتدمجوا في تسجيل واحد بالتتالي.</p><button class="opt" id="m1"></button><button class="opt" id="m2"></button><div class="m-actions"><button id="mc">إلغاء</button></div>`);
  $('#m1').textContent = '«' + a.name + '» الأول، وبعده «' + b.name + '»';
  $('#m2').textContent = '«' + b.name + '» الأول، وبعده «' + a.name + '»';
  $('#m1').onclick = () => mergeRecs(a, b);
  $('#m2').onclick = () => mergeRecs(b, a);
  $('#mc').onclick = closeModal;
}
// `first` keeps its id, name, folder and date. `second` is removed from the list; its parts move into `first`.
function mergeRecs(first, second) {
  if (state.playing === first.id || state.playing === second.id) closePlayer();
  if (contTarget === second.id) contTarget = null;
  revokeUrl(first); revokeUrl(second);
  const shift = first.dur || 0;
  first.parts = first.parts.concat(second.parts);
  first.markers = (first.markers || []).concat((second.markers || []).map(m => ({ ...m, t: m.t + shift })));
  syncRec(first);
  state.recs = state.recs.filter(x => x !== second);
  closeModal(); render(); toast('اتدمجوا في «' + first.name + '»');
}

// Swaps the recording with its neighbour in the same folder and renumbers the folder (keeps values unique).
function moveOrder(id, dir) {
  const r = findRec(id); if (!r) return;
  const sib = state.recs.filter(x => x.folderId === r.folderId).sort((a, b) => b.order - a.order);
  const i = sib.indexOf(r), j = i + dir;
  if (j < 0 || j >= sib.length) { toast(dir < 0 ? 'ده أول تسجيل في الفولدر' : 'ده آخر تسجيل في الفولدر'); return }
  [sib[i], sib[j]] = [sib[j], sib[i]];
  sib.forEach((x, k) => { x.order = sib.length - k });
  render();
}
function moveRec(id) {
  const r = findRec(id); if (!r) return;
  openModal(`<h3>نقل إلى</h3><div id="fl"></div><button class="opt" id="nf" style="color:var(--b)">+ فولدر جديد</button>`);
  state.folders.forEach(f => {
    const b = document.createElement('button'); b.className = 'opt'; b.innerHTML = ico('folder') + '<span></span>' + (r.folderId === f.id ? '<span style="margin-right:auto;color:var(--g)">✓</span>' : '');
    b.querySelector('span').textContent = folderPath(f.id); b.onclick = () => { r.folderId = f.id; closeModal(); render(); toast('اتنقل إلى «' + f.name + '»') }; $('#fl').appendChild(b);
  });
  $('#nf').onclick = () => { closeModal(); askText('فولدر جديد', '', v => { const f = { id: nid(), name: v }; state.folders.push(f); r.folderId = f.id; render(); toast('اتنقل إلى «' + v + '»') }) };
}

/* ---------- import an audio file from the device ---------- */
let pickFolderId = null;
function pickAudio(folderId) { pickFolderId = folderId; $('#adFile').click() }
$('#adFile').onchange = async e => {
  const files = [...e.target.files]; e.target.value = '';
  if (!files.length) return;
  const fid = (pickFolderId && state.folders.some(f => f.id === pickFolderId)) ? pickFolderId : state.folders[0].id;
  pickFolderId = null;
  let ok = 0;
  for (const f of files) { if (await importAudio(f, fid)) ok++ }
  render();
  toast(ok ? `اتستورد ${ok} ملف في «${folderName(fid)}»` : 'ما اتستوردش أي ملف');
};
function probeDuration(file) {
  return new Promise(resolve => {
    const a = new Audio(), url = URL.createObjectURL(file);
    let done = false;
    const finish = v => { if (done) return; done = true; URL.revokeObjectURL(url); resolve(v) };
    a.preload = 'metadata';
    a.onloadedmetadata = () => finish(isFinite(a.duration) ? a.duration : 0);
    a.onerror = () => finish(0);
    setTimeout(() => finish(0), 3000);
    a.src = url;
  });
}
async function importAudio(file, folderId) {
  const dot = file.name.match(/\.[A-Za-z0-9]{1,5}$/);
  const ext = dot ? dot[0].toLowerCase() : extFor(file.type);
  const dur = await probeDuration(file);
  const id = nid();
  try { await putBlob(id, file) }
  catch (e) { toast('ما قدرناش نحفظ «' + file.name + '». تأكد إن فيه مساحة فاضية'); return false }
  const name = file.name.replace(/\.[^.]+$/, '').slice(0, 60) || 'تسجيل مستورد';
  const rec = { id, name, folderId, order: Date.now(), date: new Date(file.lastModified || Date.now()), markers: [], parts: [{ key: id, ext, dur, size: file.size }] };
  syncRec(rec);
  state.recs.push(rec);
  return true;
}

/* ---------- save block (after recording) ---------- */
function openSave(blob, dur, ext, marks) {
  let name = 'تسجيل ' + (state.recs.length + 1);
  let fid = state.folders.find(f => f.id === state.lastFolder) ? state.lastFolder : (state.folders[0] || {}).id;
  let adding = !state.folders.length;
  modalLock = true;
  const draw = () => {
    openModal(`<h3>حفظ التسجيل · ${fmt(dur)}</h3>
      <label class="lbl" for="sn">هسمّي التسجيل إيه؟</label><input type="text" id="sn" maxlength="60">
      <label class="lbl">أخزنه في أنهي فولدر؟</label><div class="chips" id="sc"></div>
      <div class="nf-row ${adding ? '' : 'hidden'}" id="nfw"><input type="text" id="nfi" placeholder="اسم الفولدر الجديد" maxlength="40"><button id="nfa">إضافة</button></div>
      <div class="m-actions"><button id="sd">تجاهل التسجيل</button><button class="pri" id="ss">حفظ</button></div>`);
    $('#sn').value = name; $('#sn').oninput = e => name = e.target.value;
    const sc = $('#sc');
    state.folders.forEach(f => {
      const c = document.createElement('button'); c.className = 'chip' + (f.id === fid ? ' on' : ''); c.textContent = folderPath(f.id);
      c.onclick = () => { fid = f.id; sc.querySelectorAll('.chip').forEach(x => x.classList.remove('on')); c.classList.add('on') }; sc.appendChild(c);
    });
    const add = document.createElement('button'); add.className = 'chip add'; add.textContent = '+ فولدر جديد'; add.onclick = () => { adding = !adding; $('#nfw').classList.toggle('hidden', !adding); if (adding) $('#nfi').focus() }; sc.appendChild(add);
    $('#nfa').onclick = () => { const v = $('#nfi').value.trim(); if (!v) return; const f = { id: nid(), name: v }; state.folders.push(f); fid = f.id; adding = false; draw() };
    $('#sd').onclick = () => { closeModal(); toast('اتجاهل التسجيل'); show('home') };
    $('#ss').onclick = async () => {
      if (!fid) { toast('اختار فولدر الأول'); return }
      if (saving) return; saving = true;
      const n = (name || '').trim() || ('تسجيل ' + (state.recs.length + 1)), id = nid();
      try { await putBlob(id, blob) }
      catch (e) { saving = false; toast('ما قدرناش نحفظ التسجيل. تأكد إن فيه مساحة فاضية'); return }
      const rec = { id, name: n, folderId: fid, order: Date.now(), date: new Date(), markers: marks || [], parts: [{ key: id, ext, dur, size: blob.size }] };
      syncRec(rec);
      state.recs.push(rec);
      state.lastFolder = fid; saving = false; closeModal(); show('home'); toast('اتحفظ «' + n + '» في «' + folderName(fid) + '»');
    };
  };
  draw();
}

/* ---------- recording (browser: MediaRecorder · Android: native AudioRecorder plugin) ---------- */
// Times: acc is the recorded time of this session in milliseconds (paused time excluded).
// recBase is the length of the recording being continued (0 for a new recording), in seconds.
let mr = null, chunks = [], stream = null, actx = null, analyser = null, rafR = null, t0 = 0, acc = 0, paused = false, tickI = null, cancelled = false, busy = false, stopping = false;
let recBase = 0, contTarget = null, recMarks = [], starting = false, exporting = false;
const wave = $('#wave'), wctx = wave.getContext('2d');
function fitCanvas(c) { const r = c.getBoundingClientRect(); c.width = r.width * devicePixelRatio; c.height = r.height * devicePixelRatio }
function idleWave() { fitCanvas(wave); const w = wave.width, h = wave.height; wctx.clearRect(0, 0, w, h); wctx.fillStyle = css('--line'); for (let x = 0; x < w; x += 9 * devicePixelRatio) wctx.fillRect(x, h / 2 - 1, 4 * devicePixelRatio, 2 * devicePixelRatio) }
function elapsedSec() { return recBase + (acc + (paused ? 0 : Date.now() - t0)) / 1000 }
function setRecUI(on) {
  $('#rpBody').classList.toggle('recording', on); $('#rpRow').classList.toggle('hidden', !on);
  if (!on) {
    $('#rpState').textContent = contTarget ? 'اضغط على المايك عشان تكمّل «' + (findRec(contTarget) || { name: '' }).name + '»' : 'اضغط على المايك عشان تبدأ';
    const contRec = contTarget ? findRec(contTarget) : null;
    $('#timer').textContent = contRec ? fmtT(contRec.dur) : '00:00'; $('#micGlow').style.setProperty('--lvl', 0); $('#pauseIco').innerHTML = ICON.pause; idleWave();
  } else $('#rpState').textContent = 'بيسجّل…';
}
function nativeErr(e) {
  const c = (e && e.code) || '';
  if (c === 'MISSING_PERMISSION') return 'لازم تسمح للتطبيق باستخدام المايك';
  if (c === 'MICROPHONE_BEING_USED') return 'المايك مستخدم من تطبيق تاني';
  if (c === 'ALREADY_RECORDING') return 'فيه تسجيل شغال بالفعل';
  if (c === 'NOT_SUPPORTED_OS_VERSION') return 'الإيقاف المؤقت مش مدعوم على نسخة الأندرويد دي';
  if (c === 'EMPTY_RECORDING') return 'وقفت التسجيل بدري قوي، مفيش صوت يتحفظ';
  return 'حصلت مشكلة في التسجيل' + (e && e.message ? ': ' + e.message : '');
}
async function ensureMicPermission() {
  if (!isNative) return true; // the browser asks for the mic itself in getUserMedia
  try {
    let p = await AudioRecorder.checkPermissions();
    if (p.microphone === 'granted') return true;
    p = await AudioRecorder.requestPermissions();
    return p.microphone === 'granted';
  } catch (e) { return false }
}
function startTimer() {
  clearInterval(tickI);
  tickI = setInterval(() => { $('#timer').textContent = fmtT(elapsedSec()) }, 200);
  loopWave();
}
function beginUI() {
  busy = true; stopping = false; cancelled = false; acc = 0; t0 = Date.now(); paused = false;
  recMarks = []; renderRecMarks(); setRecUI(true); startTimer();
}
function endUI() {
  clearInterval(tickI); tickI = null;
  if (rafR) { cancelAnimationFrame(rafR); rafR = null }
  busy = false; stopping = false; paused = false; setRecUI(false);
}
function afterRecord(blob, dur, ext) {
  const mk = recMarks.slice(); recMarks = []; renderRecMarks();
  if (contTarget) { const id = contTarget; contTarget = null; appendPart(id, blob, dur, ext, mk) }
  else openSave(blob, dur, ext, mk);
}
// Adds a new part to an existing recording (the "continue" flow).
async function appendPart(id, blob, dur, ext, marks) {
  const r = findRec(id);
  if (!r) { toast('التسجيل الأصلي مش موجود. اتحفظ التسجيل الجديد لوحده'); return }
  const key = id + '#' + nid();
  try { await putBlob(key, blob) }
  catch (e) { toast('ما قدرناش نحفظ الجزء الجديد. تأكد إن فيه مساحة فاضية'); return }
  r.parts.push({ key, ext, dur, size: blob.size });
  r.markers = (r.markers || []).concat(marks || []);
  syncRec(r);
  revokeUrl(r);
  show('home');
  toast('اتكمّل «' + r.name + '» وبقى ' + fmt(r.dur));
}
function startContinue(id) {
  const r = findRec(id); if (!r) return;
  if (busy) { toast('فيه تسجيل شغال بالفعل'); return }
  contTarget = id; setRecUI(false);
  show('recpage');
}
async function startRec() {
  if (busy || starting) return; // a second tap while the first start is still in progress
  if (contTarget && !findRec(contTarget)) contTarget = null;
  starting = true;
  try {
    recBase = contTarget ? findRec(contTarget).dur : 0;
    if (!(await ensureMicPermission())) { toast('لازم تسمح باستخدام المايك عشان تقدر تسجّل'); return }
    if (isNative) await startNative(); else await startWeb();
  } finally { starting = false }
}
async function startWeb() {
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { noiseSuppression: state.denoise, echoCancellation: state.denoise, autoGainControl: state.denoise, channelCount: 1, sampleRate: 48000 } }) }
  catch (e) { toast('لازم تسمح باستخدام المايك من إعدادات المتصفح'); return }
  try {
    actx = new (window.AudioContext || window.webkitAudioContext)();
    const src = actx.createMediaStreamSource(stream); analyser = actx.createAnalyser(); analyser.fftSize = 256; src.connect(analyser);
    chunks = []; mr = new MediaRecorder(stream, recOpts());
    mr.ondataavailable = e => e.data.size && chunks.push(e.data);
    mr.onstop = onWebStopped;
    // If the mic disappears or the recorder fails, finish with what was captured instead of hanging.
    mr.onerror = () => { if (mr && mr.state !== 'inactive') mr.stop() };
    mr.start(250);
  } catch (e) {
    stream.getTracks().forEach(t => t.stop()); stream = null; if (actx) actx.close(); actx = null; analyser = null; mr = null;
    toast('المتصفح مش قادر يبدأ التسجيل'); return;
  }
  beginUI();
}
async function startNative() {
  try { await AudioRecorder.start() }
  catch (e) { toast(nativeErr(e)); return }
  beginUI();
}
// Android: when the app is opened again while the native recorder is still running (or stopped by the system),
// the screen is put back into the recording state, so nothing is lost.
async function recoverNative() {
  if (!isNative) return false;
  let s;
  try { s = await AudioRecorder.status() } catch (e) { return false }
  const st = s && s.status;
  if (st !== 'RECORDING' && st !== 'PAUSED' && st !== 'INTERRUPTED') return false;
  busy = true; stopping = false; cancelled = false; recBase = 0; contTarget = null;
  acc = Number(s.msDuration) || 0; t0 = Date.now(); paused = st !== 'RECORDING';
  recMarks = []; renderRecMarks(); show('recpage'); setRecUI(true);
  if (st === 'INTERRUPTED') { toast('انقطع التسجيل. هنحفظ اللي اتسجّل لحد دلوقتي'); stopRec(); return true }
  $('#pauseIco').innerHTML = paused ? ICON.play : ICON.pause;
  $('#rpState').textContent = paused ? 'متوقف مؤقتاً' : 'بيسجّل…';
  startTimer();
  toast('لقينا تسجيل شغال ورجعناك ليه');
  return true;
}
// Android: the native side stopped on its own (e.g. a phone call took the mic) and kept what it had.
function onNativeInterrupted() {
  if (busy) { toast('انقطع التسجيل. هنحفظ اللي اتسجّل لحد دلوقتي'); stopRec() }
}
function loopWave() {
  const buf = analyser ? new Uint8Array(analyser.frequencyBinCount) : null, bars = 56, hist = [];
  if (rafR) cancelAnimationFrame(rafR);
  (function f() {
    rafR = requestAnimationFrame(f); if (paused) return;
    let m;
    if (analyser) { analyser.getByteTimeDomainData(buf); m = 0; for (const v of buf) m = Math.max(m, Math.abs(v - 128)); m /= 128 }
    else m = 0.12 + Math.random() * 0.2; // native: no live level feed from the plugin, show a gentle animation
    $('#micGlow').style.setProperty('--lvl', Math.min(1, m * 1.6)); hist.push(m); if (hist.length > bars) hist.shift();
    fitCanvas(wave); const w = wave.width, h = wave.height, bw = w / bars; wctx.clearRect(0, 0, w, h);
    const g = wctx.createLinearGradient(0, 0, w, 0); g.addColorStop(0, css('--p')); g.addColorStop(.5, css('--b')); g.addColorStop(1, css('--g')); wctx.fillStyle = g;
    wctx.shadowColor = css('--g'); wctx.shadowBlur = 8 * devicePixelRatio;
    hist.forEach((v, i) => { const bh = Math.max(3 * devicePixelRatio, v * h * .95); wctx.fillRect(w - (hist.length - i) * bw, (h - bh) / 2, bw * .6, bh) });
  })();
}
async function pauseResume() {
  if (!busy || stopping) return;
  try {
    if (!paused) {
      if (isNative) await AudioRecorder.pause(); else mr.pause();
      acc += Date.now() - t0; paused = true; $('#pauseIco').innerHTML = ICON.play; $('#rpState').textContent = 'متوقف مؤقتاً';
    } else {
      if (isNative) await AudioRecorder.resume(); else mr.resume();
      t0 = Date.now(); paused = false; $('#pauseIco').innerHTML = ICON.pause; $('#rpState').textContent = 'بيسجّل…';
    }
  } catch (e) { toast(nativeErr(e)) }
}
function stopRec() {
  if (!busy || stopping) return;
  stopping = true;
  if (!paused) acc += Date.now() - t0;
  paused = true; // freeze the timer while we finish up
  if (isNative) { finishNative(); return }
  if (mr && mr.state !== 'inactive') mr.stop(); else { endUI() }
}
function onWebStopped() {
  const dur = acc / 1000, blob = new Blob(chunks, { type: mr.mimeType || 'audio/webm' }), ext = extFor(blob.type);
  if (stream) stream.getTracks().forEach(t => t.stop());
  if (actx) actx.close();
  stream = null; actx = null; analyser = null; mr = null;
  endUI();
  if (cancelled) { recMarks = []; renderRecMarks(); contTarget = null; toast('اتلغى التسجيل'); return }
  afterRecord(blob, dur, ext);
}
async function finishNative() {
  let res;
  try { res = await AudioRecorder.stop() }
  catch (e) { endUI(); toast(nativeErr(e)); return }
  const path = res && res.value ? res.value.path : null;
  if (!path) { endUI(); toast('ما قدرناش نلاقي ملف التسجيل'); return }
  if (cancelled) { endUI(); removeTmp(path); recMarks = []; renderRecMarks(); contTarget = null; toast('اتلغى التسجيل'); return }
  try {
    const blob = await (await fetch(Capacitor.convertFileSrc(path))).blob();
    const dur = res.value.msDuration ? res.value.msDuration / 1000 : acc / 1000;
    const ext = extFor(res.value.mimeType || blob.type);
    removeTmp(path);
    endUI();
    afterRecord(blob, dur, ext);
  } catch (e) { endUI(); toast('ما قدرناش نقرأ ملف التسجيل') }
}
// Best-effort removal of the plugin's temp file (it lives in the app cache folder).
async function removeTmp(path) {
  const i = (path || '').indexOf('rec-tmp/');
  if (i < 0) return;
  try { await Filesystem.deleteFile({ path: path.slice(i), directory: Directory.Cache }) } catch (e) { }
}
$('#micBtn').onclick = startRec; $('#stopBtn').onclick = stopRec; $('#pauseBtn').onclick = pauseResume;
$('#cancelBtn').onclick = () => { if (!busy) return; cancelled = true; stopRec() };

/* ---------- player ---------- */
// The player plays the parts of a recording one after another. gTime/gSeek work on the whole recording.
const audio = new Audio(); audio.preservesPitch = true;
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
let cur = null, peaks = [], pi = 0, offs = [], speedVal = 1, loopOn = false, pendingSeek = null, pitchOn = true;
const pw = $('#pwave'), pctx = pw.getContext('2d');
function setSpeed(v) { v = Math.min(3, Math.max(.25, +v)); speedVal = v; audio.playbackRate = v; $('#spVal').textContent = (Math.round(v * 100) / 100) + 'x'; $('#spSlider').value = v; document.querySelectorAll('#speeds button').forEach(b => b.classList.toggle('on', +b.dataset.s === v)) }
SPEEDS.forEach(s => { const b = document.createElement('button'); b.textContent = s + 'x'; b.dataset.s = s; b.onclick = () => setSpeed(s); $('#speeds').appendChild(b) });
$('#spSlider').oninput = e => setSpeed(e.target.value);
function gDur() { return cur ? cur.dur : 0 }
function gTime() { return cur ? (offs[pi] || 0) + (audio.currentTime || 0) : 0 }
function computeOffs() { offs = []; let a = 0; for (const p of cur.parts) { offs.push(a); a += p.dur || 0 } }
// Object URL of one part. The audio is read from storage only when it is needed.
async function partUrl(r, i) {
  const p = r.parts[i];
  if (!p.url) {
    const b = await getBlob(p.key);
    if (!b) throw new Error('missing audio');
    if (!p.url) p.url = URL.createObjectURL(b);
  }
  return p.url;
}
function loadPart(i, at, play) {
  const r = cur; if (!r) return;
  pi = i;
  partUrl(r, i).then(url => {
    if (cur !== r || pi !== i) return; // the user moved on to another part or recording
    audio.src = url;
    audio.playbackRate = speedVal; // a new source resets the rate in some browsers
    audio.preservesPitch = pitchOn;
    pendingSeek = at || 0;
    if (play) audio.play().catch(() => { });
  }).catch(() => { if (cur === r) toast('ملف الصوت ده مش موجود') });
}
audio.onloadedmetadata = () => { if (pendingSeek != null) { try { audio.currentTime = pendingSeek } catch (e) { } pendingSeek = null } };
function gSeek(t) {
  if (!cur || !cur.parts.length) return;
  t = Math.max(0, Math.min(t, gDur()));
  let i = cur.parts.length - 1;
  for (let k = 0; k < cur.parts.length; k++) { if (t < offs[k] + (cur.parts[k].dur || 0)) { i = k; break } }
  const at = t - offs[i];
  if (i !== pi) loadPart(i, at, !audio.paused); else audio.currentTime = at;
}
function peakBins(ch, bins) {
  const out = [], len = ch.length;
  for (let k = 0; k < bins; k++) {
    const a = Math.floor(k * len / bins), b = Math.max(a + 1, Math.floor((k + 1) * len / bins));
    let m = 0; const step = Math.max(1, (b - a) >> 6);
    for (let j = a; j < b && j < len; j += step) m = Math.max(m, Math.abs(ch[j]));
    out.push(m);
  }
  return out;
}
// Waveform: each part gets bins in proportion to its length. Big parts are not decoded (memory), they show a flat line.
async function computePeaks(blobs, parts) {
  const N = 90, total = parts.reduce((a, p) => a + (p.dur || 0), 0) || 1, out = [];
  for (let i = 0; i < parts.length; i++) {
    const bins = Math.max(1, Math.round(N * (parts[i].dur || 0) / total));
    let vals = null;
    if (blobs[i] && blobs[i].size <= PEAK_MAX_BYTES) {
      try {
        const ac = new (window.AudioContext || window.webkitAudioContext)();
        const d = await ac.decodeAudioData(await blobs[i].arrayBuffer());
        vals = peakBins(d.getChannelData(0), bins);
        ac.close();
      } catch (e) { vals = null }
    }
    if (!vals) vals = Array.from({ length: bins }, () => 0.3);
    out.push(...vals);
  }
  const mx = Math.max(...out) || 1;
  return out.map(v => v / mx);
}
function drawPeaks() {
  fitCanvas(pw); const w = pw.width, h = pw.height; pctx.clearRect(0, 0, w, h);
  if (!peaks.length) return;
  const bw = w / peaks.length, p = gDur() ? gTime() / gDur() : 0; pctx.shadowColor = css('--g');
  peaks.forEach((v, i) => {
    const bh = Math.max(4 * devicePixelRatio, v * h * .85), played = (1 - (i + .5) / peaks.length) <= p;
    pctx.fillStyle = played ? css('--g') : '#34306a'; pctx.shadowBlur = played ? 8 * devicePixelRatio : 0;
    pctx.fillRect(i * bw + bw * .18, (h - bh) / 2, bw * .64, bh)
  });
  const dd = gDur();
  if (cur && cur.markers && dd) {
    pctx.fillStyle = css('--b'); pctx.shadowColor = css('--b'); pctx.shadowBlur = 8 * devicePixelRatio;
    cur.markers.forEach(m => { const x = w * (1 - Math.min(1, m.t / dd)); pctx.fillRect(x - devicePixelRatio, 0, 2 * devicePixelRatio, h); pctx.beginPath(); pctx.arc(x, 6 * devicePixelRatio, 5 * devicePixelRatio, 0, 7); pctx.fill() });
  }
}
async function openPlayer(id) {
  const r = findRec(id); if (!r) return;
  // Only the first part is read before playback starts; the others are read in the background.
  let first = null;
  try { first = await getBlob(r.parts[0].key) } catch (e) { toast('ما قدرناش نفتح التسجيل'); return }
  if (!first) { toast('ملف الصوت ده مش موجود'); return }
  if (cur && cur !== r) revokeUrl(cur);
  if (!r.parts[0].url) r.parts[0].url = URL.createObjectURL(first);
  cur = r; state.playing = id; computeOffs();
  $('#pTitle').textContent = r.name; $('#pSub').textContent = folderName(r.folderId) + ' · ' + dateStr(r.date);
  $('#sheet').classList.add('open');
  loadPart(0, 0, true); setSpeed(speedVal);
  peaks = []; drawPeaks(); renderList(); renderMarks();
  loadRest(r, first);
}
// Reads the other parts and draws the waveform. Stops if another recording is opened in the meantime.
async function loadRest(r, first) {
  const blobs = [first];
  try {
    for (let i = 1; i < r.parts.length; i++) {
      const b = await getBlob(r.parts[i].key);
      if (cur !== r) return;
      if (!b) return; // missing part: no waveform (playback will say so)
      blobs.push(b);
      if (!r.parts[i].url) r.parts[i].url = URL.createObjectURL(b);
    }
    const p = await computePeaks(blobs, r.parts);
    if (cur === r) { peaks = p; drawPeaks() }
  } catch (e) { /* playback still works without the waveform */ }
}
function revokeUrl(r) { r.parts.forEach(p => { if (p.url) { URL.revokeObjectURL(p.url); p.url = null } }) }
function closePlayer() { audio.pause(); $('#sheet').classList.remove('open'); state.playing = null; cur = null; render() }
$('#closeP').onclick = closePlayer; $('#moreP').onclick = () => cur && recOptions(cur.id);
$('#pp').onclick = () => audio.paused ? audio.play() : audio.pause();
$('#back10').onclick = () => gSeek(gTime() - 10);
$('#fwd10').onclick = () => gSeek(gTime() + 10);
audio.onplay = () => $('#ppIco').innerHTML = ICON.pause; audio.onpause = () => $('#ppIco').innerHTML = ICON.play;
audio.onended = () => {
  if (!cur) return;
  if (pi + 1 < cur.parts.length) loadPart(pi + 1, 0, true);
  else if (loopOn) loadPart(0, 0, true);
  else $('#ppIco').innerHTML = ICON.play;
};
audio.ontimeupdate = () => { const d = gDur(); $('#tCur').textContent = fmt(gTime()); $('#tDur').textContent = fmt(d); $('#seek').value = d ? Math.min(1000, gTime() / d * 1000) : 0; drawPeaks() };
$('#seek').oninput = e => { const d = gDur(); if (d > 0) gSeek(e.target.value / 1000 * d) };
$('#loopBtn').onclick = e => { loopOn = !loopOn; e.currentTarget.classList.toggle('on', loopOn) };
$('#pitchBtn').onclick = e => { pitchOn = !e.currentTarget.classList.contains('on'); e.currentTarget.classList.toggle('on', pitchOn); audio.preservesPitch = pitchOn };
pw.onclick = e => { const r = pw.getBoundingClientRect(), x = 1 - (e.clientX - r.left) / r.width, d = gDur(); if (d > 0) gSeek(Math.min(1, Math.max(0, x)) * d) };

/* ---------- markers ---------- */
function renderRecMarks() {
  const el = $('#recMarks'); el.innerHTML = '';
  el.classList.toggle('hidden', !recMarks.length);
  recMarks.forEach(m => {
    const b = document.createElement('button'); b.className = 'mchip'; b.textContent = '⚑ ' + fmt(m.t) + ' · ' + m.name;
    b.onclick = () => askText('اسم العلامة', m.name, v => { m.name = v; renderRecMarks() });
    el.appendChild(b);
  });
  el.scrollLeft = -el.scrollWidth;
}
$('#flagBtn').onclick = () => {
  if (!busy) return;
  const m = { id: nid(), t: elapsedSec(), name: 'علامة ' + (recMarks.length + 1) };
  recMarks.push(m); renderRecMarks();
  if (navigator.vibrate) navigator.vibrate(30);
  toast('علامة عند ' + fmt(m.t) + ' · اضغط عليها لتسميتها');
};
function renderMarks() {
  const el = $('#mkList'); el.innerHTML = '';
  if (!cur) return;
  const ms = (cur.markers || []).slice().sort((a, b) => a.t - b.t);
  if (!ms.length) { el.innerHTML = '<div class="mk-empty">مفيش علامات. وقّف على الموضع اللي عايزه واضغط «+ علامة هنا».</div>'; return }
  ms.forEach(m => {
    const row = document.createElement('div'); row.className = 'mk-row';
    row.innerHTML = '<button class="jump"><span class="mk-t"></span><span class="mk-n"></span></button><button class="more" aria-label="خيارات العلامة">⋮</button>';
    row.querySelector('.mk-t').textContent = fmt(m.t); row.querySelector('.mk-n').textContent = m.name;
    row.querySelector('.jump').onclick = () => { gSeek(m.t); audio.play().catch(() => { }) };
    row.querySelector('.more').onclick = () => markOptions(m);
    el.appendChild(row);
  });
}
function markOptions(m) {
  openModal(`<h3></h3><button class="opt" id="k1">${ico('edit')}إعادة تسمية العلامة</button><button class="opt danger" id="k2">${ico('del')}حذف العلامة</button>`);
  $('#modal h3').textContent = fmt(m.t) + ' · ' + m.name;
  $('#k1').onclick = () => { closeModal(); askText('اسم العلامة', m.name, v => { m.name = v; renderMarks(); render() }) };
  $('#k2').onclick = () => { cur.markers = cur.markers.filter(x => x !== m); closeModal(); renderMarks(); drawPeaks(); render(); toast('اتحذفت العلامة') };
}
$('#addMk').onclick = () => {
  if (!cur) return;
  cur.markers = cur.markers || [];
  const m = { id: nid(), t: gTime(), name: 'علامة ' + (cur.markers.length + 1) };
  cur.markers.push(m); renderMarks(); drawPeaks(); render();
  askText('اسم العلامة عند ' + fmt(m.t), m.name, v => { m.name = v; renderMarks(); render() });
};

/* ---------- recording quality ---------- */
function extFor(t) {
  t = t || '';
  if (/mp4|m4a/.test(t)) return '.m4a';
  if (/aac/.test(t)) return '.aac';
  if (/wav/.test(t)) return '.wav';
  return '.webm';
}
function recOpts() {
  const o = { audioBitsPerSecond: state.quality === 'm4a-mid' ? 128000 : 256000 };
  const types = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'];
  const mt = window.MediaRecorder && MediaRecorder.isTypeSupported ? types.find(t => MediaRecorder.isTypeSupported(t)) : null;
  if (mt) o.mimeType = mt; return o;
}

/* ---------- settings screen ---------- */
const QUALS = [
  ['m4a-mid', 'متوسطة (128 كيلوبت/ث)', 'حوالي 1 ميجا للدقيقة، مناسبة للكلام'],
  ['m4a-high', 'عالية (256 كيلوبت/ث، الافتراضي)', 'حوالي 2 ميجا للدقيقة، وضوح أعلى']
];
function renderSettings() {
  const q = $('#qOpts'); q.innerHTML = '';
  QUALS.forEach(([id, t, s]) => {
    const b = document.createElement('button'); b.className = 'optrow' + (state.quality === id ? ' on' : '');
    b.innerHTML = '<span class="dot"></span><span class="ot"><b></b><small></small></span>';
    b.querySelector('b').textContent = t; b.querySelector('small').textContent = s;
    b.onclick = () => { state.quality = id; renderSettings() }; q.appendChild(b);
  });
  $('#nsSw').classList.toggle('on', state.denoise);
  $('#qOpts').classList.toggle('hidden', isNative);
  $('#nsRow').classList.toggle('hidden', isNative);
  $('#qDesc').textContent = isNative ? 'على الموبايل التسجيل بيتعمل بصيغة AAC (ADTS) بجودة ثابتة وواضحة، وكل جزء بيتكتب على الملف وقت التسجيل.' : 'الأعلى جودة أوضح وأكبر حجماً. الصيغة بتتحدد حسب المتصفح.';
  $('#shBtn').classList.toggle('hidden', isNative);
  $('#exTxt').textContent = isNative ? 'تصدير النسخة (مشاركة / حفظ)' : 'تصدير نسخة (ZIP)';
  const mb = state.recs.reduce((a, r) => a + (r.size || 0), 0) / 1048576;
  $('#stRec').textContent = state.recs.length; $('#stFol').textContent = state.folders.length; $('#stMb').textContent = mb < 10 ? mb.toFixed(1) : Math.round(mb);
  const lb = $('#lastBk');
  if (state.lastBackup) { lb.textContent = 'آخر نسخة: ' + dateStr(state.lastBackup); lb.className = 'desc' }
  else if (state.recs.length) { lb.textContent = 'لسه ماعملتش نسخة احتياطية. النسخة هي الأمان الوحيد لو التطبيق اتحذف.'; lb.className = 'desc warn' }
  else { lb.textContent = 'مفيش تسجيلات لسه.'; lb.className = 'desc' }
}
$('#nsRow').onclick = () => { state.denoise = !state.denoise; renderSettings() };
$('#gearBtn').onclick = () => show('settings');
$('#sBack').onclick = () => show('home');

/* ---------- export / import (streaming: a file is read in pieces, never all at once) ---------- */
const bkName = () => 'recorder-backup-' + new Date().toISOString().slice(0, 10) + '.zip';
const safeName = s => (String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim().slice(0, 80)) || 'تسجيل';
const CH = 3 * 1024 * 1024; // multiple of 3 so each base64 piece is independent

// Writes the backup as a series of pieces. Only the parts that still have audio are included.
// folderId: export only that folder (its recordings and its name); otherwise everything.
async function writeBackup(sink, folderId = null) {
  const ids = await listBlobIds();
  const scope = folderId ? subtreeIds(folderId) : null;
  const source = scope ? state.recs.filter(r => scope.has(r.folderId)) : state.recs;
  const recs = source.map(r => ({ r, parts: r.parts.filter(p => ids.has(p.key)) })).filter(x => x.parts.length);
  if (!recs.length) throw new Error('مفيش صوت متخزن');
  const folders = scope ? state.folders.filter(f => scope.has(f.id)) : state.folders;
  const manifest = {
    app: 'recorder', version: 2, exportedAt: new Date().toISOString(),
    folders: folders.map(f => ({ id: f.id, name: f.name, parentId: f.id === folderId ? null : (f.parentId || null) })),
    recordings: recs.map(({ r, parts }) => ({
      id: r.id, name: r.name, folderId: r.folderId, order: r.order, date: r.date.toISOString(), markers: r.markers || [],
      parts: parts.map(p => ({ key: p.key, ext: p.ext, dur: p.dur, size: p.size, file: 'audio/' + p.key + p.ext }))
    }))
  };
  const w = new ZipWriter(sink);
  await w.addFile('manifest.json', new TextEncoder().encode(JSON.stringify(manifest, null, 1)));
  for (const { parts } of recs) {
    for (const p of parts) {
      const b = await getBlob(p.key);
      if (!b) throw new Error('audio missing');
      await w.addFile('audio/' + p.key + p.ext, b);
    }
  }
  await w.finish();
}
function toB64(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s) }
// Android: each piece is appended to a file in the app cache (Capacitor's Filesystem takes base64).
function cacheSink(path) {
  let first = true;
  const write = async u8 => {
    const data = toB64(u8);
    if (first) { await Filesystem.writeFile({ path, data, directory: Directory.Cache, recursive: true }); first = false }
    else await Filesystem.appendFile({ path, data, directory: Directory.Cache });
  };
  return async piece => {
    if (piece instanceof Blob) {
      for (let p = 0; p < piece.size; p += CH) await write(new Uint8Array(await piece.slice(p, Math.min(piece.size, p + CH)).arrayBuffer()));
    } else await write(piece);
  };
}
function downloadBlob(b, name) {
  const url = URL.createObjectURL(b);
  const a = document.createElement('a'); a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
async function shareCacheFiles(paths, title) {
  const uris = [];
  for (const p of paths) uris.push((await Filesystem.getUri({ path: p, directory: Directory.Cache })).uri);
  await Share.share({ title, dialogTitle: title, files: uris });
}
async function shareRecording(r) {
  try {
    if (isNative) {
      const paths = [];
      for (let i = 0; i < r.parts.length; i++) {
        const p = r.parts[i], b = await getBlob(p.key);
        if (!b) throw new Error('missing audio');
        const path = 'share/' + Date.now() + '-' + i + '-' + safeName(r.name) + (r.parts.length > 1 ? ' (' + (i + 1) + ')' : '') + p.ext;
        await cacheSink(path)(b);
        paths.push(path);
      }
      await shareCacheFiles(paths, r.name);
    } else {
      for (let i = 0; i < r.parts.length; i++) {
        const p = r.parts[i], b = await getBlob(p.key);
        if (!b) throw new Error('missing audio');
        downloadBlob(b, safeName(r.name) + (r.parts.length > 1 ? ' (' + (i + 1) + ')' : '') + p.ext);
      }
    }
  } catch (e) { toast('ما قدرناش نشارك الملف') }
}
$('#exBtn').onclick = async () => {
  if (!state.recs.length) { toast('مفيش تسجيلات تتصدّر لسه'); return }
  if (exporting) return; exporting = true;
  toast('بنجهّز النسخة… ممكن ياخد وقت للتسجيلات الكبيرة');
  try {
    const name = bkName();
    if (isNative) {
      await writeBackup(cacheSink(name));
      await shareCacheFiles([name], 'نسخة احتياطية - A.R صوتي');
    } else {
      const pieces = [];
      await writeBackup(async p => { pieces.push(p) });
      downloadBlob(new Blob(pieces, { type: BACKUP_TYPE }), name);
    }
    state.lastBackup = new Date(); render(); toast('اتصدّرت النسخة');
  } catch (e) {
    console.error(e);
    toast('ما اتصدّرتش النسخة' + (e && e.message ? ': ' + e.message : ''));
  } finally { exporting = false }
};
$('#shBtn').onclick = async () => {
  if (!state.recs.length) { toast('مفيش تسجيلات تتصدّر لسه'); return }
  try {
    const pieces = [];
    await writeBackup(async p => { pieces.push(p) });
    const f = new File(pieces, bkName(), { type: BACKUP_TYPE });
    if (navigator.canShare && navigator.canShare({ files: [f] })) {
      await navigator.share({ files: [f], title: 'نسخة احتياطية - A.R صوتي' }); state.lastBackup = new Date(); render();
    } else toast('المشاركة مش مدعومة هنا. استخدم «تصدير» وارفع الملف على درايف');
  } catch (e) { }
};
async function exportFolder(folderId) {
  const f = state.folders.find(x => x.id === folderId);
  if (!f) return;
  if (!countTree(folderId)) { toast('الفولدر ده فاضي'); return }
  if (exporting) return; exporting = true;
  toast('بنجهّز ملف «' + f.name + '»…');
  try {
    const name = safeName(f.name) + ' - ' + new Date().toISOString().slice(0, 10) + '.zip';
    if (isNative) {
      await writeBackup(cacheSink(name), folderId);
      await shareCacheFiles([name], f.name);
    } else {
      const pieces = [];
      await writeBackup(async p => { pieces.push(p) }, folderId);
      downloadBlob(new Blob(pieces, { type: BACKUP_TYPE }), name);
    }
    toast('اتجهّز ملف الفولدر');
  } catch (e) {
    console.error(e);
    toast('ما اتصدّرش الفولدر' + (e && e.message ? ': ' + e.message : ''));
  } finally { exporting = false }
}
$('#imBtn').onclick = () => $('#imFile').click();
$('#imFile').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) importZip(f) };
const MIME = { '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.webm': 'audio/webm' };
async function importZip(file) {
  let entries, m;
  try {
    entries = await readZipIndex(file);
    if (!entries['manifest.json']) throw new Error('manifest');
    m = JSON.parse(await entryBlob(file, entries['manifest.json']).text());
    if (!m || m.app !== 'recorder' || !Array.isArray(m.recordings)) throw new Error('app');
  } catch (e) { toast('الملف ده مش نسخة من التطبيق'); return }
  let nf = 0, nr = 0, failed = false;
  try {
    const fmap = {};
    // Folders are placed parents-first. Names are matched only inside the same parent.
    const place = (f, newParent) => {
      let ex = state.folders.find(x => x.name === f.name && (x.parentId || null) === newParent);
      if (!ex) { ex = { id: nid(), name: f.name, parentId: newParent }; state.folders.push(ex); nf++ }
      fmap[f.id] = ex.id;
    };
    const pending = (m.folders || []).filter(f => f && typeof f.name === 'string' && f.name.trim());
    let progress = true;
    while (pending.length && progress) {
      progress = false;
      for (let i = 0; i < pending.length; i++) {
        const f = pending[i];
        if (f.parentId != null && !(f.parentId in fmap)) continue; // its parent is not placed yet
        place(f, f.parentId != null ? fmap[f.parentId] : null);
        pending.splice(i, 1); i--; progress = true;
      }
    }
    for (const f of pending) place(f, null); // parent missing or a loop: put it at the top level
    const fallback = state.folders[0].id; // there is always at least one folder
    for (const r of m.recordings) {
      if (!r || typeof r.id !== 'string' || !r.id) continue;
      if (state.recs.some(x => x.id === r.id)) continue;
      // version 1 backups had one file per recording; version 2 has a list of parts
      const rawParts = Array.isArray(r.parts) && r.parts.length ? r.parts
        : [{ key: r.id, ext: r.ext, dur: r.dur, size: undefined, file: r.file }];
      const stored = [];
      try {
        for (const p of rawParts) {
          if (!p || typeof p.file !== 'string') continue;
          const key = typeof p.key === 'string' ? p.key : r.id;
          const ext = typeof p.ext === 'string' ? p.ext : '.webm';
          const entry = entries[p.file];
          if (!entry) continue;
          const blob = entryBlob(file, entry, MIME[ext] || '');
          await putBlob(key, blob);
          stored.push({ key, ext, dur: Number(p.dur) || 0, size: blob.size });
        }
        if (!stored.length) continue;
      } catch (e) {
        await deleteBlobs(stored.map(s => s.key)).catch(() => { });
        throw e;
      }
      const d = new Date(r.date);
      const date = isNaN(d) ? new Date() : d;
      const rec = {
        id: r.id, name: String(r.name || 'تسجيل'), folderId: fmap[r.folderId] || fallback,
        order: typeof r.order === 'number' ? r.order : date.getTime(), date,
        markers: Array.isArray(r.markers) ? r.markers : [], parts: stored
      };
      syncRec(rec);
      state.recs.push(rec);
      nr++;
    }
  } catch (e) {
    failed = true;
    console.error('Import failed', e);
  } finally {
    render(); // save whatever was imported so the library stays consistent
  }
  if (failed) toast(`حصلت مشكلة أثناء الاستيراد. اتستورد ${nr} تسجيل قبل ما تقف`);
  else toast(nr || nf ? `اتستورد ${nr} تسجيل و${nf} فولدر جديد` : 'كل التسجيلات دي موجودة بالفعل');
}

/* ---------- Android: hardware back button ---------- */
async function setupNative() {
  if (!isNative) return;
  await AudioRecorder.addListener('recordingInterrupted', onNativeInterrupted);
  await AudioRecorder.addListener('recordingStopped', () => { if (busy) { toast('اتوقف التسجيل من الإشعار. اتحفظ'); stopRec() } });
  await CapApp.addListener('backButton', () => {
    if ($('#sheet').classList.contains('open')) { closePlayer(); return }
    if ($('#scrim').classList.contains('open')) { if (!modalLock) closeModal(); return }
    if (busy) { toast('أنهِ التسجيل أو الغيه الأول'); return }
    if (state.screen === 'fview') { goUp(); return }
    const up = { recpage: 'home', files: 'home', settings: 'home' }[state.screen];
    if (up) show(up); else CapApp.exitApp();
  });
}

// Android: recordings left in the temp folder by a killed process. Each one is saved as a new recording.
async function recoverOrphans() {
  if (!isNative) return;
  let res;
  try { res = await AudioRecorder.listOrphans() } catch (e) { return }
  const files = (res && res.files) || [];
  let n = 0;
  for (const f of files) {
    try {
      const blob = await (await fetch(Capacitor.convertFileSrc(f.path))).blob();
      if (!blob.size) continue;
      const id = nid(), d = new Date();
      await putBlob(id, blob);
      const rec = {
        id, name: 'تسجيل مسترجع · ' + dateStr(d), folderId: state.folders[0].id, order: Date.now(), date: d, markers: [],
        parts: [{ key: id, ext: '.aac', dur: (Number(f.msDuration) || 0) / 1000, size: blob.size }]
      };
      syncRec(rec);
      state.recs.push(rec);
      n++;
      await AudioRecorder.deleteOrphan({ path: f.path }).catch(() => { });
    } catch (e) { console.error('Could not recover a recording', e) }
  }
  if (n) { render(); toast(`لقينا ${n} تسجيل اتقطع واسترجعناه، وبقوا في أول فولدر`) }
}

/* ---------- init ---------- */
async function init() {
  // If loading the saved state fails, the app still opens; saving stays disabled so nothing is overwritten.
  try { await hydrate() } catch (e) { console.error('Could not load saved recordings', e); toast('تعذّر تحميل التسجيلات المحفوظة. جرّب تفتح التطبيق تاني') }
  await setupNative();
  render(); idleWave();
  const resumed = await recoverNative();
  if (!resumed) await recoverOrphans();
}
init();
