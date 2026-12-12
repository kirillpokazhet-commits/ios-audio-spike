/**
 * Лёгкий потоковый ZIP-архиватор (STORE, без сжатия — мгновенно для MP3/M4A/JPG)
 * и ридер (поддерживает STORE и DEFLATE через DecompressionStream).
 * Память экономится за счёт Blob.slice и хранения ссылок на OPFS File без копирования в RAM.
 */

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32Bytes(bytes: Uint8Array, seed = 0): number {
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

async function crc32Blob(blob: Blob): Promise<number> {
  if (typeof blob.stream === 'function') {
    const reader = blob.stream().getReader();
    let crc = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        crc = crc32Bytes(value, crc);
      }
    }
    return crc;
  }
  const buf = await blob.arrayBuffer();
  return crc32Bytes(new Uint8Array(buf));
}

function toDosTimeDate(ms: number): { dosTime: number; dosDate: number } {
  const d = new Date(ms || Date.now());
  const year = Math.max(1980, d.getFullYear());
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

export interface ZipWriteEntry {
  name: string;
  data: Blob | Uint8Array;
  modifiedAt?: number;
}

const MAX_DIRECTORY = 32 * 1024 * 1024;
const MAX_ENTRY = 1024 ** 3;
export const MAX_MANIFEST = 16 * 1024 * 1024;

export function zipEntryBytes(entry: ZipWriteEntry): number {
  const name = new TextEncoder().encode(entry.name).length;
  const size = entry.data instanceof Uint8Array ? entry.data.byteLength : entry.data.size;
  if (name > 65535 || size > MAX_ENTRY) throw new Error('Слишком большой файл для ZIP: ' + entry.name);
  return 76 + 2 * name + size;
}

export async function buildZipStoreBlob(
  entries: ZipWriteEntry[],
  onProgress?: (done: number, total: number) => void
): Promise<Blob> {
  const size = entries.reduce((sum, entry) => sum + zipEntryBytes(entry), 22);
  if (entries.length >= 65535 || size >= 0xffffffff) throw new Error('Превышен предел ZIP32');
  const encoder = new TextEncoder();
  const parts: BlobPart[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  let centralSize = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const nameBytes = encoder.encode(entry.name);
    const { dosTime, dosDate } = toDosTimeDate(entry.modifiedAt ?? Date.now());

    let size: number;
    let crc: number;
    let payloadPart: BlobPart;

    if (entry.data instanceof Uint8Array) {
      size = entry.data.byteLength;
      crc = crc32Bytes(entry.data);
      payloadPart = entry.data.buffer.slice(
        entry.data.byteOffset,
        entry.data.byteOffset + entry.data.byteLength
      ) as ArrayBuffer;
    } else {
      size = entry.data.size;
      crc = await crc32Blob(entry.data);
      payloadPart = entry.data;
    }

    // Local File Header (30 + nameBytes.length)
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true); // signature
    lv.setUint16(4, 20, true); // version needed 2.0
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // method 0 = STORE
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // extra length
    lfh.set(nameBytes, 30);

    parts.push(lfh, payloadPart);

    // Central Directory Header (46 + nameBytes.length)
    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true); // signature
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // method STORE
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // extra
    cv.setUint16(32, 0, true); // comment
    cv.setUint16(34, 0, true); // disk start
    cv.setUint16(36, 0, true); // internal attrs
    cv.setUint32(38, 0, true); // external attrs
    cv.setUint32(42, offset, true); // local header offset
    cdh.set(nameBytes, 46);

    centralParts.push(cdh);
    centralSize += cdh.byteLength;
    offset += lfh.byteLength + size;

    onProgress?.(i + 1, entries.length);
  }

  for (const cdh of centralParts) {
    parts.push(cdh as unknown as BlobPart);
  }

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);
  parts.push(eocd);

  return new Blob(parts, { type: 'application/zip' });
}

export interface ZipReadEntry {
  name: string;
  compressionMethod: number;
  uncompressedSize: number;
  getBlob(mimeType?: string): Promise<Blob>;
  getText(): Promise<string>;
}

export async function readZipEntries(zipFile: Blob): Promise<ZipReadEntry[]> {
  const fileSize = zipFile.size;
  if (fileSize < 22) {
    throw new Error('Файл слишком маленький для ZIP-архива');
  }

  // Ищем EOCD в последних 65557 байтах файла
  const tailLen = Math.min(fileSize, 65557);
  const tailOffset = fileSize - tailLen;
  const tailBuf = await zipFile.slice(tailOffset, fileSize).arrayBuffer();
  const tailView = new DataView(tailBuf);

  let eocdPos = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tailView.getUint32(i, true) === 0x06054b50 && i + 22 + tailView.getUint16(i + 20, true) === tailLen) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error('Повреждённый или неподдерживаемый ZIP-архив (не найден EOCD)');
  }

  const totalEntries = tailView.getUint16(eocdPos + 10, true);
  const cdSize = tailView.getUint32(eocdPos + 12, true);
  const cdOffset = tailView.getUint32(eocdPos + 16, true);

  if (tailView.getUint32(eocdPos + 4, true) !== 0 || totalEntries === 65535 ||
      tailView.getUint16(eocdPos + 8, true) !== totalEntries || cdSize > MAX_DIRECTORY ||
      cdOffset + cdSize !== tailOffset + eocdPos) {
    throw new Error('Недопустимый каталог ZIP или неподдерживаемый ZIP64');
  }
  const cdBuf = await zipFile.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
  const cdView = new DataView(cdBuf);
  const cdBytes = new Uint8Array(cdBuf);
  const decoder = new TextDecoder('utf-8');

  const result: ZipReadEntry[] = [];
  const names = new Set<string>();
  let expanded = 0;
  let ptr = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (ptr + 46 > cdSize || cdView.getUint32(ptr, true) !== 0x02014b50) throw new Error('Повреждён каталог ZIP');
    if (cdView.getUint16(ptr + 8, true) & 1) throw new Error('Зашифрованный ZIP не поддерживается');
    const crc = cdView.getUint32(ptr + 16, true);
    const compressionMethod = cdView.getUint16(ptr + 10, true);
    const compressedSize = cdView.getUint32(ptr + 20, true);
    const uncompressedSize = cdView.getUint32(ptr + 24, true);
    const nameLen = cdView.getUint16(ptr + 28, true);
    const extraLen = cdView.getUint16(ptr + 30, true);
    const commentLen = cdView.getUint16(ptr + 32, true);
    const localHeaderOffset = cdView.getUint32(ptr + 42, true);

    const name = decoder.decode(cdBytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    expanded += uncompressedSize;
    if (ptr > cdSize || localHeaderOffset + 30 > cdOffset || names.has(name) ||
        uncompressedSize > MAX_ENTRY || expanded >= 0xffffffff ||
        (compressionMethod === 0 && compressedSize !== uncompressedSize)) {
      throw new Error('Размеры или записи ZIP недопустимы: ' + name);
    }
    names.add(name);
    if (!name || name.endsWith('/') || name.startsWith('__MACOSX/')) continue;

    result.push({
      name,
      compressionMethod,
      uncompressedSize,
      async getBlob(mimeType = 'application/octet-stream'): Promise<Blob> {
        const lhBuf = await zipFile.slice(localHeaderOffset, localHeaderOffset + 30).arrayBuffer();
        const lhView = new DataView(lhBuf);
        if (lhView.getUint32(0, true) !== 0x04034b50) {
          throw new Error(`Повреждённый заголовок файла "${name}" в ZIP`);
        }
        const lNameLen = lhView.getUint16(26, true);
        const lExtraLen = lhView.getUint16(28, true);
        const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
        if (dataStart + compressedSize > cdOffset || lhView.getUint16(8, true) !== compressionMethod ||
            decoder.decode(await zipFile.slice(localHeaderOffset + 30, localHeaderOffset + 30 + lNameLen).arrayBuffer()) !== name) {
          throw new Error('Повреждены границы или имя файла: ' + name);
        }
        const raw = zipFile.slice(dataStart, dataStart + compressedSize, mimeType);
        let result = raw;
        if (compressionMethod === 8 && typeof DecompressionStream !== 'undefined') {
          let count = 0;
          const limit = new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              count += chunk.byteLength;
              if (count > uncompressedSize) throw new Error('Превышен размер записи ZIP');
              controller.enqueue(chunk);
            },
          });
          const stream = raw.stream().pipeThrough(new DecompressionStream('deflate-raw')).pipeThrough(limit);
          result = (await new Response(stream).blob()).slice(0, undefined, mimeType);
        } else if (compressionMethod !== 0) {
          throw new Error('Неподдерживаемый метод сжатия: ' + compressionMethod);
        }
        if (result.size !== uncompressedSize || await crc32Blob(result) !== crc) {
          throw new Error('Ошибка размера или CRC32: ' + name);
        }
        return result;
      },
      async getText(): Promise<string> {
        if (uncompressedSize > MAX_MANIFEST) throw new Error('Манифест слишком большой');
        const blob = await this.getBlob('text/plain;charset=utf-8');
        return blob.text();
      },
    });
  }

  if (ptr !== cdSize) throw new Error('Не совпадает размер каталога ZIP');
  return result;
}
