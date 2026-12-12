require('./load.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { localAccess, clearRememberedAuth } = require('../src/core/authLock.ts');
const { libraryRefresh } = require('../src/core/libraryRefresh.ts');

test('offline grant requires a verified public relay, respects logout and policy changes', async () => {
  const data = new Map();
  global.localStorage = {
    getItem: k => data.get(k), setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k),
  };
  const relay = 'https://relay.invalid';
  const offline = async () => { throw new TypeError('offline'); };
  const online = async () => Response.json({ authRequired: false });
  global.fetch = offline;
  await assert.rejects(localAccess(relay));
  global.fetch = online;
  assert.equal(await localAccess(relay), 'public');
  global.fetch = offline;
  assert.equal(await localAccess(relay), 'offline');
  await assert.rejects(localAccess('https://other.invalid'));
  global.fetch = async () => new Response(null, { status: 401 });
  await assert.rejects(localAccess(relay));
  global.fetch = async () => Response.json({ authRequired: true });
  assert.equal(await localAccess(relay), 'protected');
  global.fetch = offline;
  await assert.rejects(localAccess(relay));
  global.fetch = online;
  await localAccess(relay);
  clearRememberedAuth();
  global.fetch = offline;
  await assert.rejects(localAccess(relay));
});

test('overlapping refreshes publish only the latest snapshot, preserve queue intent and recover from errors', async () => {
  const first = Promise.withResolvers();
  const results = [];
  let reads = 0;
  const refresh = libraryRefresh(async () => {
    reads++;
    if (reads === 1) return first.promise;
    if (reads === 3) throw Error('db');
    return reads;
  }, (...args) => results.push(args));
  const pending = refresh(true);
  await new Promise(setImmediate);
  const next = refresh();
  first.resolve(1);
  await Promise.all([pending, next]);
  assert.deepEqual(results, [[2, true, false]]);
  await assert.rejects(refresh(), /db/);
  await refresh();
  assert.deepEqual(results[1], [4, false, false]);
  await refresh(true, 'download');
  assert.deepEqual(results[2], [5, true, true]);
});
