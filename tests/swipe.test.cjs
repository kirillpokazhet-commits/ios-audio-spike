require('./load.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { swipeDirection, passesThreshold } = require('../src/ui/swipe.ts');

test('reject ambiguous diagonals and vertical scrolling on a detail page', () => {
  for (const surface of ['detail','mini','sheet']) {
    assert.equal(swipeDirection(surface, 70, 75), null);
  }
  assert.equal(swipeDirection('detail', 12, 140), null);
  assert.equal(swipeDirection('sheet', -10, -130), null);
  assert.equal(passesThreshold('detail', 'right', 93, 20), true);
  assert.equal(passesThreshold('sheet', 'down', 4, 100), true);
});

test('a swipe must finish in its initial direction beyond the action threshold', () => {
  assert.equal(passesThreshold('mini','left',-62,5), true);
  assert.equal(passesThreshold('mini','left',65,2), false);
  assert.equal(passesThreshold('mini','right',50,0), false);
  assert.equal(passesThreshold('mini','down',1,42), false);
  assert.equal(passesThreshold('mini','down',4,65), false);
  assert.equal(passesThreshold('mini','down',4,80), true);
  assert.equal(passesThreshold('mini','up',1,-45), true);
});
