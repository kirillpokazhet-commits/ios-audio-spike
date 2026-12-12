require('./load.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { readTrack, readPlaylist } = require('../src/core/libraryRecords.ts');
const { selectTracks, groupLibrary } = require('../src/ui/library.ts');

test('damaged library rows stay searchable without changing original values', () => {
  const issues = [];
  const row = { id: 'legacy', title: null, artist: 7, fileName: 'test.mp3', opfsPath: 'a.mp3', sizeBytes: -1 };
  const t = readTrack(row, issues);
  assert.equal(t.isDownloaded, true);
  assert.equal(t.addedAt, 0);
  assert.equal(selectTracks([t], null, 'test', 'recent').length, 1);
  assert.equal(groupLibrary([t], [t], 'artists').length, 1);
  assert.equal(groupLibrary([t], [t], 'albums').length, 1);
  assert.equal(row.title, null);
  assert.equal(readTrack({ ...row, opfsPath: '../a.mp3' }).isDownloaded, false);
  assert.equal(readTrack({ id: null }, issues), null);
  assert.deepEqual(readPlaylist({ id: 'p', trackIds: [42, 'legacy'] }, issues).trackIds, ['legacy']);
  assert.equal(issues.length, 3);
});
