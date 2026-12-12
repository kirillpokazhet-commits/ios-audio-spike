require('./load.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { searchSources } = require('../src/core/sources/search.ts');
const config = {relayUrl:'https://relay.invalid'};
const song = {id:'1',title:'Test',artist:'Band',sourceId:'imusic',sourceName:'iMusic',
  durationSec:92,album:'',coverUrl:'',downloadUrl:'https://example.invalid/song.mp3'};

test('unified search retains successful results when another provider fails', async () => {
  const providers = [
    {id:'imusic',search: async () => [song]},
    {id:'audius',search: async () => {throw new Error('offline');}},
  ];
  const signal = new AbortController().signal;
  const result = await searchSources(providers, 'all', 'Test', config, signal);
  assert.equal(result[0].title,'Test');
  await assert.rejects(searchSources(providers, 'audius', 'Test', config, signal), /offline/);
});

test('a new query cancels all sources and a late response cannot replace results', async () => {
  const controller = new AbortController();
  const signals = [];
  const gate = Promise.withResolvers();
  const providers = ['audius','youtube','imusic'].map(id => ({
    id, search: (_, config, signal) => { signals.push(signal); return gate.promise; }
  }));
  const pending = searchSources(providers, 'all', 'old', config, controller.signal);
  controller.abort();
  assert.equal(signals.length, 3);
  assert.ok(signals.every(signal => signal.aborted));
  gate.resolve([song]);
  assert.deepEqual(await pending, []);
});
