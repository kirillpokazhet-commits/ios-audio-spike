require('./load.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { ArtworkCache } = require('../src/adapters/pwa/ArtworkCache.ts');
const read = async () => new Blob(['cover']);

test('artwork coalesces reads, pins current track and revokes evicted blob URLs', async () => {
  const cache = new ArtworkCache(3);
  cache.pinned = 'current';
  const current = await cache.get('current', read);
  const a = cache.get('a', read);
  assert.equal(a, cache.get('a', read));
  const url = await a;
  const old = await cache.get('b', read);
  assert.equal(cache.peek('a'), url);
  await cache.get('c', read);
  assert.equal(cache.peek('current'), current);
  assert.equal(cache.peek('b'), undefined);
  await assert.rejects(fetch(old));
  assert.equal(await (await fetch(url)).text(), 'cover');
  cache.clear();
  await assert.rejects(fetch(current));
  await assert.rejects(fetch(url));
});

test('deleting or clearing during a read invalidates only the old request', async () => {
  const cache = new ArtworkCache(3);
  const gate = Promise.withResolvers();
  const pending = cache.get('id', () => gate.promise);
  cache.delete('id');
  const replacement = await cache.get('id', read);
  gate.resolve(await read());
  assert.equal(await pending, null);
  assert.equal(cache.peek('id'), replacement);
  const other = cache.get('other', read);
  cache.clear();
  assert.equal(await other, null);
  assert.equal(cache.peek('other'), undefined);
});
