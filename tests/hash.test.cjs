require('./load.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { computeBlobSha256 } = require('../src/core/hash.ts');

test('large SHA-256 reads bounded slices and matches previous backups', async () => {
  const data = Buffer.alloc(5 * 1024 * 1024 + 77, 37);
  const blob = new Blob([data]);
  blob.arrayBuffer = () => assert.fail('whole file read');
  const slice = blob.slice.bind(blob);
  let calls = 0;
  blob.slice = (a, b) => {
    assert.ok(b - a <= 512 * 1024);
    calls++;
    return slice(a, b);
  };
  assert.equal(await computeBlobSha256(blob), createHash('sha256').update(data).digest('hex'));
  assert.equal(calls, 11);
});
