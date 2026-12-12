export async function muzonovId(downloadUrl) {
  const url = new URL(downloadUrl);
  url.hash = '';
  const data = new TextEncoder().encode(url.href);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return 'muzonov:' + Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}
