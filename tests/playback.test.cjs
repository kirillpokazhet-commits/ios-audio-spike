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

const { PreviewAudioEngine } = require('../src/adapters/pwa/PreviewAudioEngine.ts');

function makePreview(coordinator, engine, fileFor, stream = item => 'https://music.invalid/' + item.id) {
  const audio = new FakeAudio();
  document.createElement = () => audio;
  return new PreviewAudioEngine(coordinator, {
    stream, file: fileFor, changed() {}, progress() {}, error: assert.fail,
    stopped: restore => { if (restore) engine.restoreSession(); },
  });
}

test('closing preview during OPFS restores library lockscreen actions without autoplay', async () => {
  const gate = Promise.withResolvers();
  const {engine, audio, coordinator, actions} = setup(() => gate.promise);
  const preview = makePreview(coordinator, engine, () => undefined);
  const pending = engine.playTracks([track('local')]);
  preview.select([track('preview',false)], 0);
  preview.stop();
  gate.resolve(file());
  await pending;
  assert.equal(audio.starts, 0);
  assert.equal(coordinator.owns('library'), true);
  actions.play();
  await new Promise(setImmediate);
  assert.equal(audio.starts, 1);
  engine.stop();
});

test('a downloaded preview preserves position, pause and the next item', async () => {
  for (const paused of [true,false]) {
    const {engine, coordinator} = setup();
    let local = false;
    const preview = makePreview(coordinator, engine, id => local && id === 'a' ? Promise.resolve(file()) : undefined);
    preview.select([track('a',false),track('b',false)],0);
    preview.audio.currentTime = 36;
    if (paused) preview.toggle();
    local = true;
    await preview.downloaded('a');
    assert.match(preview.audio.src,/^blob:/);
    assert.equal(preview.audio.paused,paused);
    assert.equal(preview.position,36);
    preview.next();
    assert.match(preview.audio.src,/\/b$/);
    preview.stop();
  }
});

test('a late remote ticket cannot replace the active preview or restart a paused track', async () => {
  const gate = Promise.withResolvers();
  const {engine, coordinator, audio} = setup();
  const preview = makePreview(coordinator, engine, () => undefined, t => t.id === 'a' ? gate.promise : 'https://music.invalid/b');
  preview.select([track('a'),track('b')],0);
  preview.next();
  const second = new Html5AudioEngine({}, () => gate.promise, coordinator);
  const pending = second.playTracks([track('a',false)]);
  second.pause();
  gate.resolve('https://music.invalid/a');
  await pending;
  assert.equal(preview.candidate,null);
  assert.equal(audio.starts,0);
  assert.equal(second.getState().status,'paused');
  assert.ok(preview.audio.paused);
});

test('mixed queues survive reload and early advance only applies while hidden', async () => {
  const {engine,audio} = setup();
  const tracks = [track('local'),track('cloud',false)];
  await engine.playTracks([tracks[0]]);
  engine.playNext(tracks[1]);
  const saved = engine.queueSnapshot(true);
  assert.equal(saved.downloadsOnly,false);
  const {decodeQueue} = require('../src/adapters/pwa/PlaybackPersistence.ts');
  assert.equal(decodeQueue(saved,tracks).active.length,2);
  audio.currentTime = 199.8;
  audio.dispatchEvent(new Event('timeupdate'));
  assert.equal(engine.getState().currentIndex,0);
  document.visibilityState = 'hidden';
  audio.dispatchEvent(new Event('timeupdate'));
  assert.equal(engine.getState().currentIndex,1);
  engine.stop();
});

test('pausing while OPFS opens the preview keeps a paused local file', async () => {
  const {engine, coordinator} = setup();
  const gate = Promise.withResolvers();
  let local = false;
  const preview = makePreview(coordinator, engine, () => local ? gate.promise : undefined);
  preview.select([track('a',false)],0);
  preview.audio.currentTime = 12;
  local = true;
  const pending = preview.downloaded('a');
  preview.toggle();
  gate.resolve(file());
  await pending;
  assert.equal(preview.audio.paused,true);
  assert.match(preview.audio.src,/^blob:/);
  assert.equal(preview.position,12);
  preview.stop();
});

test('moving upcoming songs preserves the playing occurrence, time and restored order', async () => {
  memoryStorage();
  const {engine,audio} = setup();
  const store = new PlaybackPersistence(engine);
  store.restore([]);
  const a = track('a'), b = track('b'), c = track('c');
  await engine.playTracks([b,a,b,c,a],1);
  audio.currentTime = 28;
  const starts = audio.starts;
  for (const [from,to] of [[1,3],[2,1],[0,2],[3,5],[2.1,3],[2,2]]) assert.equal(engine.moveUpcoming(from,to),false);
  assert.ok(engine.moveUpcoming(4,2));
  assert.deepEqual(engine.getQueue().map(t=>t.id),['b','a','a','b','c']);
  assert.equal(engine.getState().currentIndex,1);
  assert.equal(audio.currentTime,28);
  assert.equal(audio.starts,starts);
  engine.setShuffle(true);
  const before = engine.queueSnapshot(false);
  assert.ok(engine.moveUpcoming(1,2));
  const after = engine.queueSnapshot(false);
  assert.deepEqual(after.ids,before.ids);
  assert.equal(after.order[2],before.order[1]);
  store.save(engine.getState(),false);
  const next = setup();
  new PlaybackPersistence(next.engine).restore([a,b,c]);
  assert.deepEqual(next.engine.queueSnapshot(false),after);
  next.engine.setShuffle(false);
  assert.deepEqual(next.engine.getQueue().map(t=>t.id),before.ids);
});
