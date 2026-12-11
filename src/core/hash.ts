/**
 * Вычисляет SHA-256 (hex, 64 символа) для Blob/File через Web Crypto API.
 * Возвращает undefined в небезопасном контексте без crypto.subtle.
 */
export async function computeBlobSha256(blob: Blob): Promise<string | undefined> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    return undefined;
  }
  const buffer = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}
