import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../relay/cloudflare-worker.js';
import { isAllowedHost, isAllowedMuzonovHost, validMirror, fetchAllowed } from '../relay/upstream.js';
import { parseMuzonovTracks } from '../relay/policy.js';

test('different paths under one Muzonov host have stable, distinct IDs', async () => {
  const html = ['a', 'b'].map(t => '<div class="top-song"><span class="mp3-link" rel="https://muzonov.net/music/' + t + '.mp3"></span></div>').join('');
  const tracks = await parseMuzonovTracks(html);
  assert.equal(tracks.length, 2);
  assert.notEqual(tracks[0].id, tracks[1].id);
  assert.deepEqual(await parseMuzonovTracks(html), tracks);
});

test('upstream restrictions use domain boundaries, HTTPS and mirror origins', () => {
  assert.equal(validMirror('https://two.imusic.fm'), true);
  assert.equal(validMirror('https://two.imusic.fm/test'), false);
  assert.equal(isAllowedHost('https://cdn-m.imusic.fm/music'), true);
  assert.equal(isAllowedHost('http://two.imusic.fm'), false);
  assert.equal(isAllowedMuzonovHost('https://testmuzonov.net'), false);
  assert.equal(isAllowedMuzonovHost('https://cdn.muzave.com'), true);
});

test('check every redirect before issuing the next request', async (t) => {
  let calls = 0;
  t.mock.method(global, 'fetch', async (target, options) => {
    assert.equal(options.redirect, 'manual');
    calls++;
    return Response.redirect('https://example.invalid');
  });
  await assert.rejects(fetchAllowed('https://two.imusic.fm', {}), /Недопустимый/);
  assert.equal(calls, 1);
});

test('verification checks credentials, private responses are not cacheable', async () => {
  const env = { PERSONAL_TOKEN: 'test-only' };
  const url = 'https://relay.invalid/api/auth/verify';
  assert.equal((await worker.fetch(new Request(url), env)).status, 401);
  const response = await worker.fetch(new Request(url, { headers: { 'X-Personal-Token': env.PERSONAL_TOKEN } }), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
});
