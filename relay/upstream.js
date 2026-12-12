function permitted(value, domains) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      domains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain));
  } catch {
    return false;
  }
}

export const isAllowedHost = value => permitted(value, ['imusic.fm']);
export const isAllowedMuzonovHost = value => permitted(value, ['muzonov.net', 'muzave.com']);
export const isYouTubeMedia = value => permitted(value, ['googlevideo.com']);

export function validMirror(value) {
  if (!isAllowedHost(value)) return false;
  const url = new URL(value);
  return url.pathname === '/' && !url.search && !url.hash;
}

// Fetch follows redirects by default. Validate every hop before sending any request.
export async function fetchAllowed(value, options, allowed = isAllowedHost) {
  let target = value;
  for (let i = 0; i <= 4; i++) {
    if (!allowed(target)) throw new Error('Недопустимый адрес источника');
    const response = await fetch(target, { ...options, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location || location.includes('wrong_hash')) throw new Error('Источник отклонил ссылку');
    target = new URL(location, target).href;
  }
  throw new Error('Слишком много перенаправлений');
}
