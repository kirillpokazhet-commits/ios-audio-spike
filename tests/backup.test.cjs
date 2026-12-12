require('./load.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { prepareFullLibraryBackup, restoreFromBackupFiles } = require('../src/core/backup/backupService.ts');
const { buildZipStoreBlob, readZipEntries } = require('../src/core/backup/zipUtil.ts');
const { parseManifestJson } = require('../src/core/backup/manifest.ts');

const bytes = ['a', 'b'].map(c => Buffer.alloc(4096, c));
const tracks = bytes.map((data, i) => ({
  id: 't' + i, fileName: i + '.mp3', title: 'Song ' + i, artist: 'Band', album: 'Album',
  addedAt: i + 1, opfsPath: i + '.mp3', mimeType: 'audio/mpeg', sizeBytes: data.length,
  durationSec: 123, sha256: createHash('sha256').update(data).digest('hex'), lyricsPlain: 'verse',
}));
const playlist = { id: 'p', name: 'Mix', createdAt: 1, trackIds: ['t1', 't0'] };
const source = {
  listTracks: async () => tracks, listPlaylists: async () => [playlist],
  ensureTrackHashes: async () => {}, getTrackCoverBlob: async () => null,
  getTrackPlayableFile: async (t) => new Blob([bytes[tracks.indexOf(t)]]),
};

function destination() {
  const library = [], lists = new Map();
  return {
    library, lists, ensureTrackHashes: async () => {}, listTracks: async () => library,
    listPlaylists: async () => [...lists.values()], upsertPlaylist: async pl => lists.set(pl.id, pl),
    findTrackBySha256: async sha => library.find(t => t.sha256 === sha),
    saveAudioFile: async (file, meta) => { library.push(meta); return meta; },
  };
}

test('missing source or mismatched source SHA prevents successful full backup', async () => {
  for (const getTrackPlayableFile of [async () => { throw Error('missing'); }, async () => new Blob([bytes[0]])]) {
    await assert.rejects(prepareFullLibraryBackup({ ...source, getTrackPlayableFile }), /Song 1/);
  }
});

test('multipart backup requires every part, restores order and is idempotent', async () => {
  const files = await prepareFullLibraryBackup(source, undefined, 6500);
  assert.equal(files.length, 2);
  assert.ok(files.every(f => f.size <= 6500));
  const db = destination();
  await assert.rejects(restoreFromBackupFiles([files[0]], db), /все части/);
  await assert.rejects(restoreFromBackupFiles([...files, files[0]], db), /Повтор/);
  assert.equal(db.library.length, 0);
  const result = await restoreFromBackupFiles(files.reverse(), db);
  assert.equal(result.failedFiles, 0);
  assert.equal(result.restoredTracks, 2);
  assert.equal(db.library[0].lyricsPlain, 'verse');
  assert.deepEqual(db.lists.get('p').trackIds, [db.library[1].id, db.library[0].id]);
  assert.equal((await restoreFromBackupFiles(files, db)).skippedDuplicates, 2);
  assert.equal(db.library.length, 2);
});

test('CRC damage is reported and corrupt audio never reaches storage', async () => {
  const [file] = await prepareFullLibraryBackup(source);
  const raw = Buffer.from(await file.arrayBuffer());
  raw[raw.indexOf(bytes[0])] ^= 1;
  const db = destination();
  const result = await restoreFromBackupFiles([new File([raw], 'broken.zip')], db);
  assert.equal(result.failedFiles, 1);
  assert.match(result.issues[0], /CRC32/);
  assert.equal(db.library.length, 1);
});

test('missing entry and wrong SHA with valid CRC are reported', async () => {
  const [file] = await prepareFullLibraryBackup(source);
  const entries = await readZipEntries(file);
  const zip = await buildZipStoreBlob([
    { name: entries[0].name, data: await entries[0].getBlob() },
    { name: entries[1].name, data: new Blob([bytes[1]]) },
  ]);
  const db = destination();
  const result = await restoreFromBackupFiles([new File([zip], 'bad.zip')], db);
  assert.equal(result.failedFiles, 2);
  assert.equal(db.library.length, 0);
});

test('validate schema, identifiers and playlist references', async () => {
  const [file] = await prepareFullLibraryBackup(source);
  const manifest = parseManifestJson(await (await readZipEntries(file))[0].getText());
  for (const patch of [{ schemaVersion: 9 }, { playlists: [{ ...playlist, id: 'bad"id' }] },
    { playlists: [{ ...playlist, trackIds: ['unknown'] }] }]) {
    assert.throws(() => parseManifestJson(JSON.stringify({ ...manifest, ...patch })));
  }
});

test('round trip preserves a mixed playlist, dates, cover, lyrics and old Muzonov references', async () => {
  const remote = { ...tracks[0], id: 'cloud', sourceTrackId: 'muzonov:old',
    remoteDownloadUrl: 'https://muzonov.net/one.mp3', remoteSourceId: 'muzonov',
    sha256: undefined, isDownloaded: false, opfsPath: '', sizeBytes: 0 };
  const local = { ...tracks[1], coverOpfsPath: 'art.jpg' };
  const files = await prepareFullLibraryBackup({
    ...source, listTracks: async () => [remote, local],
    listPlaylists: async () => [{ ...playlist, trackIds: ['cloud', 't1'] }],
    getTrackPlayableFile: async () => new Blob([bytes[1]]),
    getTrackCoverBlob: async () => new Blob(['art']),
  });
  const db = destination();
  const save = db.saveAudioFile;
  db.saveAudioFile = async (file, meta, cover) => {
    assert.equal(await cover.text(), 'art');
    return save(file, meta);
  };
  db.saveRemoteTrack = async (candidate, addedAt) => {
    assert.match(candidate.id, /^muzonov:[0-9a-f]{64}$/);
    const t = { ...remote, id: 'restored', sourceTrackId: candidate.id, addedAt };
    db.library.push(t);
    return t;
  };
  db.saveTrackLyrics = async (id, meta) => assert.equal(meta.lyricsPlain, 'verse');
  const result = await restoreFromBackupFiles(files, db);
  assert.equal(result.failedFiles, 0);
  assert.equal(result.restoredTracks, 2);
  assert.deepEqual(db.lists.get('p').trackIds, ['restored', db.library[0].id]);
  assert.deepEqual(db.library.map(t => t.addedAt), [2, 1]);
  assert.equal((await restoreFromBackupFiles(files, db)).skippedDuplicates, 2);
});

test('ZIP32 size and count limits are enforced before reading data', async () => {
  const entry = { name: 'test', data: { size: 2 ** 30 } };
  await assert.rejects(buildZipStoreBlob(Array(4).fill(entry)), /ZIP32/);
  await assert.rejects(buildZipStoreBlob(Array(65535).fill(entry)), /ZIP32/);
});
