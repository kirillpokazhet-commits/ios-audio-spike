require('./load.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { selectTracks, groupArtists, trackRow, trackCount } = require('../src/ui/library.ts');
const { ProgressiveList } = require('../src/ui/progressiveList.ts');
const tracks = Array.from({ length: 1000 }, (_, i) => ({
  id: String(i), artist: i % 2 ? 'Band' : 'Artist', title: 'Song ' + i, addedAt: i
}));

test('large list renders a batch while playback can access the entire sorted queue', () => {
  const selected = selectTracks(tracks, null, '', 'recent');
  const list = new ProgressiveList();
  let rendered = 0;
  const html = list.render(selected.length, (i) => {
    rendered++;
    return trackRow(selected[i], i, false, '', '');
  });
  assert.equal(rendered, 60);
  assert.match(html, /data-more-rows/);
  assert.match(html, /data-track-id="999"/);
  assert.equal(selected[999].id, '0');
  assert.equal(tracks[0].id, '0');
  const filtered = selectTracks(tracks, null, 'Song 12', 'title');
  assert.equal(filtered.length, 11);
  assert.equal(filtered[0].id, '12');
  assert.doesNotMatch(list.render(11, i => String(i)), /data-more-rows/);
  assert.equal(trackCount(11), '11 треков');
});

test('artist results include the full matching artist even after a title filter', () => {
  const groups = groupArtists(selectTracks(tracks, null, 'Song 995', 'recent'), tracks);
  assert.equal(groups.length, 1);
  assert.equal(groups[0][1].count, 500);
  assert.equal(selectTracks(tracks, groups[0][0], 'unrelated', 'title').length, 500);
});

test('playlist rows escape metadata and preserve absolute indices', () => {
  const row = trackRow({...tracks[0],title:'<img src="x">',artist:'A & B'}, 718, true, '', '');
  assert.doesNotMatch(row, /<img/);
  assert.match(row, /A &amp; B/);
  assert.match(row, /data-play-pl-idx="718"/);
});

test('virtual rows stay in bounds during fast jumps, filtering and reverse scrolling', () => {
  const { windowStart } = require('../src/ui/progressiveList.ts');
  for (const total of [61, 75, 998, 1000, 2500]) {
    for (let i = total - 1; i >= 0; i--) {
      const start = windowStart(i, total);
      assert.ok(start >= 0 && start + 60 <= total);
      assert.ok(start <= i && i < start + 60);
    }
    assert.equal(windowStart(-100, total), 0);
    assert.equal(windowStart(total + 50, total), total - 60);
  }
});
