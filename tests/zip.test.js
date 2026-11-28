import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, ZipWriter, readZipIndex, entryBlob } from '../src/zip.js';

const enc = s => new TextEncoder().encode(s);

// Collects the writer's pieces into one Blob, the same way the browser export does.
async function writeZip(files) {
  const pieces = [];
  const w = new ZipWriter(async p => { pieces.push(p) });
  for (const [name, data] of files) await w.addFile(name, data);
  await w.finish();
  return new Blob(pieces, { type: 'application/zip' });
}

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(enc('123456789')), 0xcbf43926);
});

test('zip round-trip keeps names (Arabic too) and binary content', async () => {
  const audio = new Uint8Array(70000).map((_, i) => (i * 37) & 255);
  const zip = await writeZip([
    ['manifest.json', enc(JSON.stringify({ app: 'recorder', name: 'تسجيل' }))],
    ['audio/ملف.m4a', audio],
  ]);
  const idx = await readZipIndex(zip);
  assert.deepEqual(Object.keys(idx).sort(), ['audio/ملف.m4a', 'manifest.json']);
  const manifest = JSON.parse(await entryBlob(zip, idx['manifest.json']).text());
  assert.equal(manifest.name, 'تسجيل');
  const back = new Uint8Array(await entryBlob(zip, idx['audio/ملف.m4a']).arrayBuffer());
  assert.deepEqual(back, audio);
});

test('a Blob is written and read back without being loaded whole', async () => {
  const blob = new Blob([new Uint8Array(9 * 1024 * 1024).fill(7), new Uint8Array(5).fill(9)]);
  const zip = await writeZip([['audio/big.m4a', blob]]);
  const idx = await readZipIndex(zip);
  assert.equal(idx['audio/big.m4a'].size, blob.size);
  const tail = new Uint8Array(await entryBlob(zip, idx['audio/big.m4a']).slice(-5).arrayBuffer());
  assert.deepEqual([...tail], [9, 9, 9, 9, 9]);
});

test('readZipIndex rejects data that is not a zip', async () => {
  await assert.rejects(readZipIndex(new Blob([enc('hello world, this is not a zip file at all')])));
});

test('readZipIndex rejects a truncated zip', async () => {
  const zip = await writeZip([['a.txt', enc('abcdef')]]);
  const cut = zip.slice(0, zip.size - 30);
  await assert.rejects(readZipIndex(cut));
});

test('an empty archive still reads back as empty', async () => {
  const zip = await writeZip([]);
  assert.equal(Object.keys(await readZipIndex(zip)).length, 0);
});
