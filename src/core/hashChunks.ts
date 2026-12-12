import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';

export async function hashChunks(blob: Blob): Promise<string> {
  const hash = sha256.create();
  const step = 512 * 1024;
  for (let offset = 0; offset < blob.size; offset += step) {
    const part = await blob.slice(offset, offset + step).arrayBuffer();
    hash.update(new Uint8Array(part));
  }
  return bytesToHex(hash.digest());
}
