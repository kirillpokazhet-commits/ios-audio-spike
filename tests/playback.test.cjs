require('./load.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { Html5AudioEngine } = require('../src/adapters/pwa/Html5AudioEngine.ts');
const { PlaybackCoordinator } = require('../src/adapters/pwa/PlaybackCoordinator.ts');

const track = (id, local = true) => ({
  id, title: id, artist: 'Artist', album: '', durationSec: 200,
  isDownloaded: local, opfsPath: local ? id + '.mp3' : '',
});
const file = () => new Blob(['audio']);
class FakeAudio extends EventTarget {
  currentTime = 0;
  duration = 200;
  readyState = 4;
  paused = true;
  ended = false;
  starts = 0;
  src = '';
  setAttribute() {}
  removeAttribute() { this.src = ''; }
  load() { this.currentTime = 0; this.ended = false; this.error = null; }
  pause() { this.paused = true; }
  async play() {
    this.starts++;
    this.paused = false;
    this.dispatchEvent(new Event('play'));
    this.dispatchEvent(new Event('playing'));
  }
}

function setup(read = async () => file()) {
  const audio = new FakeAudio();
  const actions = {};
  global.document = Object.assign(new EventTarget(), { visibilityState: 'visible', createElement: () => audio });
  navigator.mediaSession = {
    setActionHandler(name, fn) { actions[name] = fn; },
    setPositionState(data) { this.position = data; },
  };
  navigator.audioSession = Object.assign(new EventTarget(), { state: 'active', type: 'auto' });
  const coordinator = new PlaybackCoordinator();
  const engine = new Html5AudioEngine({ getTrackPlayableFile: read }, () => 'https://music.invalid/test', coordinator);
  return { engine, coordinator, audio, actions };
}

test('pause from lock screen during OPFS read wins, resume loads the selected track', async () => {
  const gate = Promise.withResolvers();
  const {engine, audio, actions} = setup(() => gate.promise);
  await engine.playTracks([track('old', false)]);
  const pending = engine.playTracks([track('new')]);
  actions.pause();
  gate.resolve(file());
  await pending;
  assert.equal(audio.starts, 1);
  assert.ok(audio.paused);
  assert.equal(engine.getState().status, 'paused');
  await engine.togglePlayPause();
  assert.match(audio.src, /^blob:/);
  assert.equal(audio.starts, 2);
  engine.stop();
});

test('a late play promise and a late OPFS read cannot restart a paused or stopped player', async () => {
  const gate = Promise.withResolvers();
  const {engine, audio} = setup();
  audio.play = () => gate.promise;
  const pending = engine.playTracks([track('a', false)]);
  await engine.togglePlayPause();
  gate.resolve();
  await pending;
  assert.equal(engine.getState().status, 'paused');
  const read = engine.playTracks([track('b')]);
  engine.stop();
  await read;
  assert.equal(engine.getState().status, 'idle');
  assert.equal(audio.src, '');
});

test('most recent track wins even when OPFS resolves out of order', async () => {
  const gate = Promise.withResolvers();
  const {engine, audio} = setup(() => gate.promise);
  const old = engine.playTracks([track('a')]);
  await engine.playTracks([track('b', false)]);
  gate.resolve(file());
  await old;
  assert.equal(audio.starts, 1);
  assert.equal(engine.getState().currentTrack.id, 'b');
  assert.match(audio.src, /^https:/);
});

test('preview preserves position, stale actions ignored, interrupt requires manual resume', async () => {
  const {engine, audio, coordinator, actions} = setup();
  await engine.playTracks([track('a', false), track('b', false)]);
  audio.currentTime = 42;
  const stale = actions.nexttrack;
  coordinator.claim('preview', {pause() {}}, () => {});
  stale();
  assert.ok(audio.paused);
  assert.equal(engine.getState().currentTrack.id, 'a');
  assert.equal(engine.getState().currentTime, 42);
  coordinator.release('preview');
  engine.restoreSession();
  assert.equal(navigator.mediaSession.position.position, 42);
  await engine.togglePlayPause();
  for (const state of ['interrupted', 'active']) {
    navigator.audioSession.state = state;
    navigator.audioSession.dispatchEvent(new Event('statechange'));
  }
  assert.equal(engine.getState().status, 'paused');
  assert.ok(audio.paused);
  assert.equal(navigator.mediaSession.playbackState, 'paused');
});

test('download replaces live URL and keeps position, paused download stays paused', async () => {
  for (const paused of [false, true]) {
    const {engine, audio} = setup();
    await engine.playTracks([track('a', false)]);
    audio.currentTime = 57;
    if (paused) engine.pause();
    engine.syncTrackMetadata(track('a'));
    await new Promise(setImmediate);
    assert.equal(audio.paused, paused);
    if (paused) await engine.togglePlayPause();
    assert.match(audio.src, /^blob:/);
    assert.equal(audio.currentTime, 57);
    engine.stop();
  }
});

test('buffering, failure, retry, end without repeat release the session', async () => {
  const {engine, audio, actions} = setup();
  await engine.playTracks([track('stream', false)]);
  engine.setRepeat('off');
  audio.dispatchEvent(new Event('waiting'));
  assert.equal(engine.getState().status, 'loading');
  audio.dispatchEvent(new Event('playing'));
  assert.equal(engine.getState().status, 'playing');
  audio.currentTime = 17;
  audio.error = {code: 2};
  audio.dispatchEvent(new Event('error'));
  assert.equal(engine.getState().status, 'error');
  assert.equal(navigator.mediaSession.playbackState, 'none');
  assert.equal(navigator.audioSession.type, 'auto');
  await engine.togglePlayPause();
  assert.equal(audio.currentTime, 17);
  audio.ended = true;
  audio.dispatchEvent(new Event('ended'));
  assert.equal(engine.getState().status, 'idle');
  assert.equal(engine.getState().errorMessage, null);
  assert.equal(actions.play, null);
  assert.equal(navigator.audioSession.type, 'auto');
});

const { PlaybackPersistence } = require('../src/adapters/pwa/PlaybackPersistence.ts');

function memoryStorage() {
  const data = new Map();
  global.localStorage = {
    setItem: (k, v) => data.set(k, v),
    getItem: (k) => data.get(k) ?? null,
    removeItem: (k) => data.delete(k),
  };
  return data;
}

test('reload preserves selected occurrence, order and position without autoplay', async () => {
  const data = memoryStorage();
  const a = track('a'), b = track('b');
  const {engine, audio} = setup();
  const store = new PlaybackPersistence(engine);
  store.restore([]);
  await engine.playTracks([a, b, a], 2);
  engine.setShuffle(true);
  engine.setRepeat('one');
  engine.setTransitionMode('ended');
  audio.currentTime = 42;
  engine.pause();
  store.save(engine.getState(), true);
  const next = setup();
  const restored = new PlaybackPersistence(next.engine);
  assert.equal(restored.restore([a,b]), true);
  assert.deepEqual(next.engine.queueSnapshot(true), engine.queueSnapshot(true));
  assert.equal(next.audio.starts, 0);
  assert.equal(next.engine.getState().status, 'paused');
  next.engine.setShuffle(false);
  assert.equal(next.engine.getState().currentIndex, 2);
  await next.engine.togglePlayPause();
  assert.equal(next.audio.currentTime, 42);
  const filtered = setup();
  new PlaybackPersistence(filtered.engine).restore([a, track('b', false)]);
  assert.deepEqual(filtered.engine.getQueue().map(t => t.id), ['a','a']);
  const missing = setup();
  new PlaybackPersistence(missing.engine).restore([b]);
  assert.equal(missing.engine.getState().currentTrack, null);
  restored.clear();
  assert.ok(!data.has('gem_music_queue_v1'));
  assert.ok(!data.has('gem_music_position_v1'));
  engine.stop();
  next.engine.stop();
});

test('damaged queue and full localStorage do not block playback', async () => {
  const data = memoryStorage();
  const {engine} = setup();
  const store = new PlaybackPersistence(engine);
  data.set('gem_music_queue_v1', '{');
  assert.equal(store.restore([]), false);
  localStorage.setItem = () => { throw new DOMException('Full','QuotaExceededError'); };
  engine.subscribe(state => store.save(state, false));
  await engine.playTracks([track('a',false)]);
  assert.equal(engine.getState().status, 'playing');
});
