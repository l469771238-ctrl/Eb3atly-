// Smoke tests for the real UI: builds src/main.js, runs it in jsdom with an in-memory
// IndexedDB and a stubbed microphone, then checks save / reload / folder rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'vite';
import { JSDOM } from 'jsdom';
import { TextEncoder, TextDecoder } from 'node:util';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const fake = require('fake-indexeddb');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-smoke-'));
await build({
  root, configFile: false, logLevel: 'silent',
  build: {
    outDir, emptyOutDir: true, minify: false,
    lib: { entry: path.join(root, 'src/main.js'), formats: ['iife'], name: 'MainApp', fileName: () => 'main.js' },
  },
});
const bundle = fs.readFileSync(path.join(outDir, 'main.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace(/<script[\s\S]*?<\/script>/, '');

function canvasStub() {
  const noop = () => {};
  const grad = { addColorStop: noop };
  return new Proxy({}, { get: (t, k) => (k === 'createLinearGradient' ? () => grad : k in t ? t[k] : noop), set: (t, k, v) => { t[k] = v; return true; } });
}

async function boot({ meta = null, blobs = {} } = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`, { pretendToBeVisual: true, runScripts: 'dangerously', url: 'http://localhost/' });
  const w = dom.window;
  const errors = [];
  w.addEventListener('error', e => errors.push(String(e.error || e.message)));
  w.indexedDB = fake.indexedDB; w.IDBKeyRange = fake.IDBKeyRange;
  w.HTMLCanvasElement.prototype.getContext = canvasStub;
  w.HTMLCanvasElement.prototype.getBoundingClientRect = () => ({ width: 300, height: 60 });
  w.HTMLElement.prototype.scrollTo = () => {};
  w.devicePixelRatio = 1;
  // jsdom lacks these browser APIs (real browsers have them)
  if (!w.Blob.prototype.arrayBuffer) {
    w.Blob.prototype.arrayBuffer = function () {
      return new Promise((res, rej) => { const fr = new w.FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error); fr.readAsArrayBuffer(this); });
    };
  }
  w.TextEncoder = TextEncoder; w.TextDecoder = TextDecoder;
  w.URL.createObjectURL = () => 'blob:test'; w.URL.revokeObjectURL = () => {};
  w.HTMLMediaElement.prototype.play = () => Promise.resolve();
  w.HTMLMediaElement.prototype.pause = () => {};
  // fake microphone + MediaRecorder
  w.__gumCalls = 0;
  w.navigator.mediaDevices = { getUserMedia: async () => { w.__gumCalls++; await new Promise(r => setTimeout(r, 40)); return { getTracks: () => [{ stop() {} }] }; } };
  w.AudioContext = class {
    createMediaStreamSource() { return { connect() {} }; }
    createAnalyser() { return { fftSize: 256, frequencyBinCount: 128, getByteTimeDomainData(b) { b.fill(140); }, connect() {} }; }
    close() {}
  };
  w.MediaRecorder = class {
    static isTypeSupported() { return false; }
    constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; }
    start() { this.state = 'recording'; }
    pause() { this.state = 'paused'; }
    resume() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable && this.ondataavailable({ data: new w.Blob([new Uint8Array(4000)], { type: 'audio/webm' }) });
      this.onstop && this.onstop();
    }
  };
  if (meta) w.localStorage.setItem('recorder.meta.v1', typeof meta === 'string' ? meta : JSON.stringify(meta));
  if (Object.keys(blobs).length) {
    await new Promise((res, rej) => {
      const req = fake.indexedDB.open('recorder', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('blobs');
      req.onsuccess = () => {
        const t = req.result.transaction('blobs', 'readwrite');
        for (const [k, v] of Object.entries(blobs)) t.objectStore("blobs").put(v, k);
        t.oncomplete = res; t.onerror = rej;
      };
      req.onerror = rej;
    });
  }
  w.eval(bundle);
  await sleep(250);
  const $ = s => w.document.querySelector(s);
  const readMeta = () => JSON.parse(w.localStorage.getItem('recorder.meta.v1'));
  return { w, $, errors, meta: readMeta, metaSoon: async () => { await sleep(320); return readMeta() } };
}

test('fresh install starts empty and persists the default folders', async () => {
  const app = await boot();
  assert.deepEqual(app.errors, []);
  assert.ok(app.$('#homeSub').textContent.includes('سجّل وخزّن'));
  assert.equal((await app.metaSoon()).folders.length, 3);
  app.w.close();
});

test('a saved recording comes back after a reload', async () => {
  const meta = {
    folders: [{ id: 'f1', name: 'عام' }, { id: 'f2', name: 'شغل' }],
    recs: [{ id: 'r1', name: 'اختبار', folderId: 'f1', dur: 3, date: new Date().toISOString(), ext: '.wav', markers: [] }],
  };
  const app = await boot({ meta, blobs: { r1: new Uint8Array([1, 2, 3, 4]) } });
  assert.ok(app.$('#homeSub').textContent.includes('1 تسجيل في 2 فولدرات'));
  app.$('#tFiles').click(); await sleep(30);
  app.w.document.querySelector('#folList .fbtn').click(); await sleep(30);
  assert.ok(app.$('#list').textContent.includes('اختبار'));
  app.w.close();
});

test('a recording without audio in storage is dropped instead of breaking the app', async () => {
  const meta = { folders: [{ id: 'f1', name: 'عام' }], recs: [{ id: 'ghost', name: 'مفقود', folderId: 'f1', dur: 1, date: new Date().toISOString(), markers: [] }] };
  const app = await boot({ meta });
  assert.deepEqual(app.errors, []);
  assert.ok(app.$('#homeSub').textContent.includes('سجّل وخزّن'));
  app.w.close();
});

test('record -> pause -> stop -> save persists the recording', async () => {
  const app = await boot();
  app.$('#tRec').click(); await sleep(30);
  app.$('#micBtn').click(); await sleep(60);
  assert.ok(!app.$('#rpRow').classList.contains('hidden'), 'record controls visible');
  app.$('#pauseBtn').click(); await sleep(20);
  assert.ok(app.$('#rpState').textContent.includes('متوقف'));
  app.$('#pauseBtn').click(); await sleep(20);
  app.$('#stopBtn').click(); await sleep(80);
  app.$('#sn').value = 'تسجيل تجريبي';
  app.$('#sn').dispatchEvent(new app.w.Event('input'));
  app.$('#ss').click(); await sleep(150);
  const recs = (await app.metaSoon()).recs;
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, 'تسجيل تجريبي');
  assert.deepEqual(app.errors, []);
  app.w.close();
});

test('the last remaining folder cannot be deleted', async () => {
  const app = await boot({ meta: { folders: [{ id: 'only', name: 'وحيد' }], recs: [] } });
  app.$('#tFiles').click(); await sleep(30);
  app.w.document.querySelector('#folList .fbtn').click(); await sleep(30);
  app.$('#fvMore').click(); await sleep(30);
  app.w.document.querySelector('#o2').click(); await sleep(30);
  assert.ok(app.$('#toast').textContent.includes('فولدر واحد على الأقل'));
  assert.equal((await app.metaSoon()).folders.length, 1);
  app.w.close();
});

test('double tap on the mic starts only one recording', async () => {
  const app = await boot();
  app.$('#tRec').click(); await sleep(30);
  app.$('#micBtn').click();
  app.$('#micBtn').click();
  await sleep(120);
  assert.equal(app.w.__gumCalls, 1);
  app.w.close();
});

test('marker rename and delete are saved, not just shown', async () => {
  const meta = {
    folders: [{ id: 'f1', name: 'عام' }],
    recs: [{ id: 'r1', name: 'محاضرة', folderId: 'f1', dur: 60, date: new Date().toISOString(), ext: '.wav', markers: [{ id: 'm1', t: 5, name: 'قديم' }, { id: 'm2', t: 9, name: 'اتحذف' }] }],
  };
  const app = await boot({ meta, blobs: { r1: new Uint8Array([1, 2]) } });
  app.$('#tFiles').click(); await sleep(30);
  app.w.document.querySelector('#folList .fbtn').click(); await sleep(30);
  app.w.document.querySelector('#list .play').click(); await sleep(60);
  // rename the first marker
  app.w.document.querySelectorAll('#mkList .more')[0].click(); await sleep(20);
  app.w.document.querySelector('#k1').click(); await sleep(20);
  app.$('#mi').value = 'جديد'; app.w.document.querySelector('#mo').click(); await sleep(30);
  // delete the second marker
  app.w.document.querySelectorAll('#mkList .more')[1].click(); await sleep(20);
  app.w.document.querySelector('#k2').click(); await sleep(30);
  const saved = (await app.metaSoon()).recs[0].markers;
  assert.equal(saved.length, 1, JSON.stringify(saved));
  assert.equal(saved[0].name, 'جديد');
  app.w.close();
});

test('search ignores letter case', async () => {
  const meta = {
    folders: [{ id: 'f1', name: 'عام' }],
    recs: [{ id: 'r1', name: 'Meeting Notes', folderId: 'f1', dur: 3, date: new Date().toISOString(), markers: [] }],
  };
  const app = await boot({ meta, blobs: { r1: new Uint8Array([1]) } });
  app.$('#tFiles').click(); await sleep(30);
  app.w.document.querySelector('#folList .fbtn').click(); await sleep(30);
  app.$('#q').value = 'meeting';
  app.$('#q').dispatchEvent(new app.w.Event('input')); await sleep(20);
  assert.ok(app.$('#list').textContent.includes('Meeting Notes'));
  app.w.close();
});

test('the old WAV quality setting falls back to the default', async () => {
  const app = await boot({ meta: { folders: [{ id: 'f1', name: 'عام' }], recs: [], quality: 'wav' } });
  assert.equal((await app.metaSoon()).quality, 'm4a-high');
  app.$('#gearBtn').click(); await sleep(30);
  assert.equal(app.w.document.querySelectorAll('#qOpts .optrow').length, 2);
  app.w.close();
});

test('audio is read from storage only when a recording is opened', async () => {
  const meta = {
    folders: [{ id: 'f1', name: 'عام' }],
    recs: [{ id: 'r1', name: 'ملف كبير', folderId: 'f1', dur: 30, date: new Date().toISOString(), ext: '.webm', size: 4000, markers: [] }],
  };
  const app = await boot({ meta, blobs: { r1: new Uint8Array(4000) } });
  assert.equal((await app.metaSoon()).recs[0].size, 4000);
  app.$('#tFiles').click(); await sleep(30);
  app.w.document.querySelector('#folList .fbtn').click(); await sleep(30);
  app.w.document.querySelector('#list .play').click(); await sleep(80);
  assert.equal(app.$('#pTitle').textContent, 'ملف كبير');
  assert.deepEqual(app.errors, []);
  app.w.close();
});

test('continuing a recording adds a part to it instead of making a new one', async () => {
  const meta = {
    folders: [{ id: 'f1', name: 'عام' }],
    recs: [{ id: 'r1', name: 'محاضرة', folderId: 'f1', dur: 3, date: new Date().toISOString(), ext: '.webm', markers: [] }],
  };
  const app = await boot({ meta, blobs: { r1: new Uint8Array(4000) } });
  app.$('#tFiles').click(); await sleep(30);
  app.w.document.querySelector('#folList .fbtn').click(); await sleep(30);
  app.w.document.querySelector('#list .more').click(); await sleep(20);
  app.w.document.querySelector('#o5').click(); await sleep(30);
  assert.ok(!app.$('#recpage').classList.contains('hidden'), 'record page opened');
  app.$('#micBtn').click(); await sleep(60);
  app.$('#stopBtn').click(); await sleep(150);
  const recs = (await app.metaSoon()).recs;
  assert.equal(recs.length, 1, 'still one recording');
  assert.equal(recs[0].parts.length, 2, 'two parts now');
  assert.equal(recs[0].parts[0].key, 'r1');
  assert.notEqual(recs[0].parts[1].key, 'r1');
  assert.deepEqual(app.errors, []);
  app.w.close();
});

test('recordings inside a folder can be moved up and down', async () => {
  const day = 86400000, now = Date.now();
  const rec = (id, name, order) => ({ id, name, folderId: 'f1', dur: 1, order, date: new Date(now - day).toISOString(), ext: '.webm', size: 1, markers: [] });
  const meta = {
    folders: [{ id: 'f1', name: 'عام' }],
    recs: [rec('r1', 'الأول', 1), rec('r2', 'التاني', 2), rec('r3', 'التالت', 3)],
  };
  const app = await boot({ meta, blobs: { r1: new Uint8Array([1]), r2: new Uint8Array([2]), r3: new Uint8Array([3]) } });
  app.$('#tFiles').click(); await sleep(30);
  app.w.document.querySelector('#folList .fbtn').click(); await sleep(30);
  const names = async () => (await app.metaSoon()).recs.slice().sort((a, b) => b.order - a.order).map(r => r.name);
  assert.deepEqual(await names(), ['التالت', 'التاني', 'الأول']);
  app.w.document.querySelectorAll('#list .more')[2].click(); await sleep(20); // the last one ("الأول")
  app.w.document.querySelector('#o6').click(); await sleep(30);              // move up
  assert.deepEqual(await names(), ['التالت', 'الأول', 'التاني']);
  app.w.document.querySelectorAll('#list .more')[0].click(); await sleep(20); // "التالت" is first
  app.w.document.querySelector('#o6').click(); await sleep(30);              // already first: nothing changes
  assert.ok(app.$('#toast').textContent.includes('أول تسجيل'));
  assert.deepEqual(await names(), ['التالت', 'الأول', 'التاني']);
  app.w.close();
});

test('the recording timer stays correct after a pause', async () => {
  const app = await boot();
  app.$('#tRec').click(); await sleep(30);
  app.$('#micBtn').click(); await sleep(260);
  app.$('#pauseBtn').click(); await sleep(260);
  assert.equal(app.$('#timer').textContent, '00:00');
  app.w.close();
});

test('an audio file from the device is imported into the chosen folder', async () => {
  const app = await boot({ meta: { folders: [{ id: 'f1', name: 'عام' }], recs: [] } });
  app.$('#tFiles').click(); await sleep(30);
  app.w.document.querySelector('#folList .fbtn').click(); await sleep(30);
  app.$('#fvMore').click(); await sleep(20);
  app.w.document.querySelector('#o3').click(); await sleep(20);
  const input = app.$('#adFile');
  const file = new app.w.File([new Uint8Array(500)], 'محاضرة الصبح.m4a', { type: 'audio/mp4' });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new app.w.Event('change'));
  await sleep(3400); // the duration probe waits up to 3 s in jsdom (no real media decoder)
  const recs = (await app.metaSoon()).recs;
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, 'محاضرة الصبح');
  assert.equal(recs[0].folderId, 'f1');
  assert.equal(recs[0].parts[0].ext, '.m4a');
  assert.equal(recs[0].parts[0].size, 500);
  assert.deepEqual(app.errors, []);
  app.w.close();
});

test('a folder can be exported as a ZIP with only its recordings', async () => {
  const { readZipIndex, entryBlob } = await import('../src/zip.js');
  const day = new Date().toISOString();
  const meta = {
    folders: [{ id: 'f1', name: 'شغل' }, { id: 'f2', name: 'بيت' }],
    recs: [
      { id: 'a1', name: 'اجتماع', folderId: 'f1', dur: 2, order: 1, date: day, ext: '.webm', markers: [] },
      { id: 'a2', name: 'ملاحظات', folderId: 'f1', dur: 2, order: 2, date: day, ext: '.webm', markers: [] },
      { id: 'b1', name: 'وصفة', folderId: 'f2', dur: 2, order: 3, date: day, ext: '.webm', markers: [] },
    ],
  };
  const app = await boot({ meta, blobs: { a1: new Uint8Array([1, 2]), a2: new Uint8Array([3]), b1: new Uint8Array([4]) } });
  let captured = null;
  app.w.URL.createObjectURL = b => { captured = b; return 'blob:x'; };
  app.$('#tFiles').click(); await sleep(30);
  app.w.document.querySelector('#folList .fbtn').click(); await sleep(30); // شغل
  app.$('#fvMore').click(); await sleep(20);
  app.w.document.querySelector('#o4').click(); await sleep(150);
  assert.ok(captured, 'a zip was produced');
  const idx = await readZipIndex(captured);
  const names = Object.keys(idx).sort();
  assert.ok(names.includes('manifest.json'));
  assert.equal(names.filter(n => n.startsWith('audio/')).length, 2, 'only the two recordings of this folder');
  const manifest = JSON.parse(new TextDecoder().decode(new Uint8Array(await entryBlob(captured, idx['manifest.json']).arrayBuffer())));
  assert.deepEqual(manifest.folders.map(f => f.name), ['شغل']);
  assert.deepEqual(manifest.recordings.map(r => r.name).sort(), ['اجتماع', 'ملاحظات']);
  assert.deepEqual(app.errors, []);
  app.w.close();
});

const treeMeta = () => ({
  folders: [{ id: 'f1', name: 'شغل', parentId: null }, { id: 'f2', name: 'بيت', parentId: null }, { id: 'f3', name: 'مشاريع', parentId: 'f1' }],
  recs: [
    { id: 'a1', name: 'اجتماع', folderId: 'f1', dur: 2, order: 1, date: new Date().toISOString(), ext: '.webm', markers: [{ id: 'm', t: 1, name: 'x' }] },
    { id: 'a2', name: 'ملاحظات', folderId: 'f1', dur: 3, order: 2, date: new Date().toISOString(), ext: '.webm', markers: [] },
    { id: 'b1', name: 'مشروع أ', folderId: 'f3', dur: 2, order: 3, date: new Date().toISOString(), ext: '.webm', markers: [] },
    { id: 'c1', name: 'وصفة', folderId: 'f2', dur: 2, order: 4, date: new Date().toISOString(), ext: '.webm', markers: [] },
  ],
});
const treeBlobs = { a1: new Uint8Array([1, 2]), a2: new Uint8Array([3]), b1: new Uint8Array([4]), c1: new Uint8Array([5]) };

test('a folder can contain folders, and the folder view walks down and back up', async () => {
  const app = await boot({ meta: treeMeta(), blobs: treeBlobs });
  const d = app.w.document;
  app.$('#tFiles').click(); await sleep(30);
  assert.equal(d.querySelectorAll('#folList .fbtn:not(.add)').length, 2, 'top level shows only top folders');
  d.querySelectorAll('#folList .fbtn')[0].click(); await sleep(30); // شغل
  assert.equal(d.querySelectorAll('#subF .fbtn').length, 1, 'sub-folder is shown inside');
  assert.equal(d.querySelectorAll('#list .rec').length, 2, 'only direct recordings here');
  d.querySelector('#subF .fbtn').click(); await sleep(30); // مشاريع
  assert.equal(app.$('#fvTitle').textContent, 'شغل › مشاريع');
  assert.equal(d.querySelectorAll('#list .rec').length, 1);
  app.$('#vBack').click(); await sleep(30);
  assert.equal(app.$('#fvTitle').textContent, 'شغل', 'back goes up one level');
  app.$('#vBack').click(); await sleep(30);
  assert.equal(app.w.document.querySelector('#files').classList.contains('hidden'), false, 'then back to files');
  assert.deepEqual(app.errors, []);
  app.w.close();
});

test('two recordings merge into one, in the chosen order, and markers move with them', async () => {
  const app = await boot({ meta: treeMeta(), blobs: treeBlobs });
  const d = app.w.document;
  app.$('#tFiles').click(); await sleep(30);
  d.querySelectorAll('#folList .fbtn')[0].click(); await sleep(30);
  d.querySelectorAll('#list .rec .more')[1].click(); await sleep(20); // اجتماع (a1)
  d.querySelector('#o8').click(); await sleep(20);
  [...d.querySelectorAll('#ml button')].find(b => b.textContent.includes('ملاحظات')).click(); await sleep(20);
  d.querySelector('#m2').click(); await sleep(50); // ملاحظات first, then اجتماع
  const recs = (await app.metaSoon()).recs;
  assert.equal(recs.length, 3, 'one recording fewer');
  assert.equal(recs.find(r => r.id === 'a1'), undefined);
  const merged = recs.find(r => r.id === 'a2');
  assert.equal(merged.name, 'ملاحظات');
  assert.deepEqual(merged.parts.map(p => p.key), ['a2', 'a1']);
  assert.equal(merged.dur, 5);
  assert.equal(recs.find(r => r.id === 'b1') !== undefined, true);
  assert.deepEqual(app.errors, []);
  app.w.close();
});

test('deleting a folder moves its recordings to the parent and keeps its sub-folders', async () => {
  const app = await boot({ meta: treeMeta(), blobs: treeBlobs });
  const d = app.w.document;
  app.$('#tFiles').click(); await sleep(30);
  d.querySelectorAll('#folList .fbtn')[0].click(); await sleep(30); // شغل (top level, so recordings go to بيت)
  app.$('#fvMore').click(); await sleep(20);
  d.querySelector('#o2').click(); await sleep(20);
  d.querySelector('#mo').click(); await sleep(50);
  const m = (await app.metaSoon());
  assert.deepEqual(m.folders.map(f => f.id).sort(), ['f2', 'f3']);
  assert.equal(m.folders.find(f => f.id === 'f3').parentId, null, 'sub-folder moved up to the top');
  assert.equal(m.recs.find(r => r.id === 'a1').folderId, 'f2');
  assert.equal(m.recs.find(r => r.id === 'b1').folderId, 'f3');
  assert.deepEqual(app.errors, []);
  app.w.close();
});

test('a folder ZIP includes the recordings of its sub-folders', async () => {
  const { readZipIndex } = await import('../src/zip.js');
  const app = await boot({ meta: treeMeta(), blobs: treeBlobs });
  let captured = null;
  app.w.URL.createObjectURL = b => { captured = b; return 'blob:x'; };
  app.$('#tFiles').click(); await sleep(30);
  app.w.document.querySelectorAll('#folList .fbtn')[0].click(); await sleep(30);
  app.$('#fvMore').click(); await sleep(20);
  app.w.document.querySelector('#o4').click(); await sleep(150);
  assert.ok(captured, 'a zip was produced');
  const idx = await readZipIndex(captured);
  assert.deepEqual(Object.keys(idx).filter(n => n.startsWith('audio/')).length, 3, 'a1, a2 and b1');
  const manifest = JSON.parse(new TextDecoder().decode(new Uint8Array(await captured.slice(idx['manifest.json'].start, idx['manifest.json'].start + idx['manifest.json'].size).arrayBuffer())));
  assert.deepEqual(manifest.folders.map(f => [f.name, f.parentId]), [['شغل', null], ['مشاريع', 'f1']]);
  app.w.close();
});

test('unreadable saved metadata is copied aside, not silently overwritten', async () => {
  const app = await boot({ meta: '{broken json', blobs: {} });
  const keys = Object.keys(app.w.localStorage);
  assert.ok(keys.some(k => k.startsWith('recorder.meta.v1.unreadable-')), 'a backup copy exists');
  const copy = keys.find(k => k.startsWith('recorder.meta.v1.unreadable-'));
  assert.equal(app.w.localStorage.getItem(copy), '{broken json');
  app.w.close();
});
