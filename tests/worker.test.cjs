require('./load.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
let result;
global.self = { postMessage: message => { result = message; } };
require('../src/adapters/pwa/opfs.worker.ts');

async function run(handle, type = 'write') {
  const dir = {
    getDirectoryHandle: async () => dir, getFileHandle: async () => dir,
    createSyncAccessHandle: async () => handle, removeEntry: handle.removeEntry,
  };
  navigator.storage = { getDirectory: async () => dir };
  result = undefined;
  await self.onmessage({ data: { id: 'test', type, blob: new Blob(['abcdef']) } });
  return result;
}

test('retry short writes with the correct offset and close the handle', async () => {
  let bytes = '', closed = false;
  const response = await run({
    truncate() {}, flush() {}, close() { closed = true; }, getSize: () => bytes.length,
    write(data, { at }) {
      assert.equal(at, bytes.length);
      bytes += String.fromCharCode(data[0]);
      return 1;
    },
  });
  assert.equal(response.sizeBytes, 6);
  assert.equal(bytes, 'abcdef');
  assert.ok(closed);
});

test('reject zero writes, wrong file length and retain quota errors', async () => {
  const handle = { truncate() {}, flush() {}, close() {}, getSize: () => 5 };
  assert.equal((await run({ ...handle, write: () => 0 })).ok, false);
  assert.equal((await run({ ...handle, write: () => 6 })).ok, false);
  const fail = () => { throw new DOMException('full', 'QuotaExceededError'); };
  assert.equal((await run({ ...handle, write: fail })).name, 'QuotaExceededError');
});

test('ignore only NotFoundError on delete', async () => {
  for (const name of ['NotFoundError', 'NoModificationAllowedError']) {
    const response = await run({ removeEntry() { throw new DOMException('error', name); } }, 'delete');
    assert.equal(response.ok, name === 'NotFoundError');
  }
});
