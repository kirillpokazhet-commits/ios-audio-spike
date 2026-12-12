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

test('stream ticket is scoped to one file, survives Range requests and expires', async t => {
  const env = { PERSONAL_TOKEN: 'unit-test-only-key' };
  const origin = 'https://relay.invalid';
  const target = '/api/imusic/download?url=' + encodeURIComponent('https://two.imusic.fm/song.mp3?a=b&c=d');
  const endpoint = origin + '/api/stream-ticket?target=' + encodeURIComponent(target);
  const headers = { 'X-Personal-Token': env.PERSONAL_TOKEN };
  const call = (url, headers) => worker.fetch(new Request(url, {headers}), env);
  assert.equal((await call(endpoint)).status, 401);
  assert.equal((await call(endpoint + '&token=' + env.PERSONAL_TOKEN)).status, 401);
  assert.equal((await call(origin + '/api/stream-ticket?target=/api/auth/verify', headers)).status, 400);
  const ticket = await call(endpoint, headers);
  assert.match(ticket.headers.get('cache-control'), /no-store/);
  const { signature, expires } = await ticket.json();
  assert.equal(signature.length, 64);
  const signed = origin + target + '&streamExp=' + expires + '&streamSig=' + signature;
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(options.headers.Range, 'bytes=0-1');
    assert.equal(options.headers['X-Personal-Token'], undefined);
    return new Response('OK', {status:206, headers:{'Content-Type':'audio/mpeg'}});
  });
  for (let i = 0; i < 2; i++) assert.equal((await call(signed, { Range:'bytes=0-1' })).status, 206);
  assert.equal((await call(signed.replace('song.mp3','other.mp3'))).status, 401);
  assert.equal((await call(signed.replace('download','search'))).status, 401);
  assert.equal((await call(signed + '&streamExp=' + expires)).status, 401);
  t.mock.method(Date, 'now', () => (expires + 1) * 1000);
  assert.equal((await call(signed)).status, 401);
});
