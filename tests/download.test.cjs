require('./load.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { downloadCandidateToLibrary } = require('../src/core/sources/downloadService.ts');
const { ImusicProvider } = require('../src/core/sources/ImusicProvider.ts');
const config = { relayUrl: 'https://relay.invalid', relayToken: 'test-only', imusicOrigin: 'https://two.imusic.fm' };
const candidate = { id: '1', artist: '', title: '', downloadUrl: 'https://two.imusic.fm/a.mp3' };

async function load(mock, signal) {
  const original = global.fetch;
  global.fetch = mock;
  try {
    return await downloadCandidateToLibrary(candidate, new ImusicProvider(), config, {
      saveAudioFile: async (file, meta) => ({ ...meta, sizeBytes: file.size }),
    }, undefined, undefined, signal);
  } finally {
    global.fetch = original;
  }
}

test('refuse partial, empty, truncated and disguised HTML downloads', async () => {
  for (const [body, status, headers] of [
    ['ID3', 206, { 'content-range': 'bytes 0-2/10' }], ['ID3', 206, {}],
    ['ID3', 200, { 'content-length': '1000' }], ['', 200, {}], ['<html>', 200, {}],
  ]) {
    await assert.rejects(load(async () => new Response(body, { status, headers: { ...headers, 'content-type': 'audio/mpeg' } })));
  }
});

function wave() {
  const data = Buffer.alloc(8044);
  data.write('RIFF');
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24);
  data.writeUInt32LE(8000, 28);
  data.writeUInt16LE(1, 32);
  data.writeUInt16LE(8, 34);
  data.write('data', 36);
  data.writeUInt32LE(8000, 40);
  return data;
}

test('unknown length needs actual audio, and oversized transfers are refused', async () => {
  for (const body of ['ID3', 'ID3' + 'x'.repeat(4096), wave().subarray(0, 300)]) {
    await assert.rejects(load(async () => new Response(body, { headers: { 'content-type': 'audio/mpeg' } })));
  }
  await assert.rejects(load(async () => new Response(wave(), { headers: {
    'content-type': 'audio/wav', 'content-length': String(2 ** 31),
  } })), /1 ГиБ/);
  assert.equal((await load(async () => new Response(wave(), { headers: { 'content-type': 'audio/wav' } }))).track.sizeBytes, 8044);
});

test('complete range uses header authentication only', async () => {
  const result = await load(async (url, options) => {
    assert.equal(new URL(url).searchParams.has('token'), false);
    assert.equal(options.headers['X-Personal-Token'], config.relayToken);
    assert.equal(options.redirect, 'error');
    return new Response(wave(), { status: 206, headers: { 'content-type': 'audio/wav', 'content-range': 'bytes 0-8043/8044' } });
  });
  assert.equal(result.track.sizeBytes, 8044);
});

test('network interruption and manual cancellation reject cleanly', async () => {
  await assert.rejects(load(async () => new Response(new ReadableStream({ start(c) { c.error(Error('offline')); } }))), /offline/);
  const ctrl = new AbortController();
  const pending = load((url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason));
  }), ctrl.signal);
  ctrl.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});
