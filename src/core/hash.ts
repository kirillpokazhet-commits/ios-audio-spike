// Small files keep the native fast path. Large audio never needs one contiguous buffer.
export async function computeBlobSha256(blob: Blob): Promise<string | undefined> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return undefined;
  if (blob.size <= 1024 ** 2) {
    const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
  }
  if (typeof Worker !== 'undefined') {
    try {
      const { default: HashWorker } = await import('../adapters/pwa/hash.worker?worker');
      const worker = new HashWorker();
      try {
        return await new Promise<string>((resolve, reject) => {
          worker.onmessage = ({ data }) => data ? resolve(data) : reject(new Error('Ошибка чтения файла'));
          worker.onerror = worker.onmessageerror = () => reject(new Error('Ошибка проверки файла'));
          worker.postMessage(blob);
        });
      } finally {
        worker.terminate();
      }
    } catch { /* Use the same chunked algorithm if workers are unavailable. */ }
  }
  const { hashChunks } = await import('./hashChunks');
  return hashChunks(blob);
}
