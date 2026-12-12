// Only media resources may be signed. Range requests reuse a ticket until it expires.
const routes = new Set(['/api/imusic/download', '/api/muzonov/download', '/api/yt/download']);
const lifetime = 30 * 60;
const encoder = new TextEncoder();

function keyFor(secret) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' },
    false, ['sign', 'verify']);
}

function message(url, expires) {
  const params = new URLSearchParams(url.search);
  params.delete('streamSig');
  params.delete('streamExp');
  return encoder.encode(JSON.stringify(['gem-stream-v1', url.pathname, params.toString(), expires]));
}

export async function issueTicket(request, secret) {
  const target = request.searchParams.get('target');
  if (!target?.startsWith('/api/') || target.length > 8192) return null;
  const url = new URL(target, request.origin);
  if (url.origin !== request.origin || !routes.has(url.pathname) || url.hash ||
      ['token', 'streamSig', 'streamExp'].some(name => url.searchParams.has(name))) return null;
  if (!secret) return { public: true };
  const expires = Math.floor(Date.now() / 1000) + lifetime;
  const bytes = await crypto.subtle.sign('HMAC', await keyFor(secret), message(url, expires));
  return { expires, signature: Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('') };
}

export async function validTicket(url, secret, method) {
  if (!secret || !routes.has(url.pathname) || !['GET', 'HEAD'].includes(method)) return false;
  const params = url.searchParams;
  const signature = params.get('streamSig');
  const expires = Number(params.get('streamExp'));
  const now = Math.floor(Date.now() / 1000);
  if (params.has('token') || !signature || !/^[0-9a-f]{64}$/.test(signature) ||
      params.getAll('streamSig').length !== 1 || params.getAll('streamExp').length !== 1 ||
      !Number.isSafeInteger(expires) || expires <= now || expires > now + lifetime) return false;
  const mac = Uint8Array.from(signature.match(/../g), byte => parseInt(byte, 16));
  return crypto.subtle.verify('HMAC', await keyFor(secret), mac, message(url, expires));
}
