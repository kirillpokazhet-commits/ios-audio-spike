/**
 * Бесплатный Stateless Cloudflare Worker (0 байт хранения, $0/мес).
 * Проксирует поиск и потоковое скачивание с two.imusic.fm (или другого зеркала),
 * добавляя CORS-заголовки для PWA на iPhone.
 *
 * Деплой: cd relay && npx wrangler deploy
 */
const DEFAULT_ORIGIN = 'https://two.imusic.fm';
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range, X-Personal-Token',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Type, Content-Range, Accept-Ranges',
};

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&ndash;/g, '–')
    .replace(/&mdash;/g, '—')
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function parseImusicTracks(html, baseOrigin) {
  const tracks = [];
  const liRegex = /<li\s+class="track"([\s\S]*?)<\/li>/gi;
  let match;

  while ((match = liRegex.exec(html)) !== null) {
    const block = match[0];
    const idMatch = block.match(/data-id="([^"]+)"/i);
    const mp3Match = block.match(/data-mp3="([^"]+)"/i);
    const durMatch = block.match(/data-duration="(\d+)"/i);
    const imgMatch = block.match(/<img[^>]+src="([^"]+)"/i);
    const artistMatch = block.match(/<h2[^>]*class="playlist-name"[^>]*>[\s\S]*?<b>([\s\S]*?)<\/b>/i);
    const titleMatch = block.match(/<h2[^>]*class="playlist-name"[^>]*>[\s\S]*?<em>([\s\S]*?)<\/em>/i);

    if (!idMatch || !mp3Match) continue;

    const mp3Path = decodeHtmlEntities(mp3Match[1]);
    const artist = artistMatch ? decodeHtmlEntities(artistMatch[1].replace(/<[^>]+>/g, '')) : 'Unknown Artist';
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')) : 'Unknown Title';
    const durationSec = durMatch ? Math.round(Number(durMatch[1]) / 1000) : 0;
    const coverUrl = imgMatch ? decodeHtmlEntities(imgMatch[1]) : '';

    tracks.push({
      id: `imusic:${idMatch[1]}`,
      sourceId: 'imusic',
      title,
      artist,
      album: '',
      durationSec,
      coverUrl,
      downloadUrl: mp3Path.startsWith('http') ? mp3Path : `${baseOrigin}${mp3Path}`,
    });
  }

  tracks.sort((a, b) => {
    const aDirect = a.downloadUrl.includes('play_mp3.php') ? 0 : 1;
    const bDirect = b.downloadUrl.includes('play_mp3.php') ? 0 : 1;
    return aDirect - bDirect;
  });

  return tracks;
}

function parseMuzonovTracks(html) {
  const tracks = [];
  const blocks = html.split(/<div\s+class="top-song\b/i).slice(1);
  for (const raw of blocks) {
    const mp3Match = raw.match(/class="mp3-link"[^>]*rel="([^"]+\.mp3[^"]*)"/i);
    if (!mp3Match) continue;

    const artistMatch = raw.match(/class="[^"]*song-artist[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const titleMatch = raw.match(/class="[^"]*song-song[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const durMatch = raw.match(/<div\s+class="song-size">\s*(\d{1,2}:\d{2})\s*<\/div>/i);
    const imgMatch = raw.match(/<img[^>]+src="([^"]+)"/i);

    const downloadUrl = decodeHtmlEntities(mp3Match[1]);
    const artist = artistMatch ? decodeHtmlEntities(artistMatch[1].replace(/<[^>]+>/g, '')) : 'Unknown Artist';
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')) : 'Unknown Title';

    let durationSec = 0;
    if (durMatch) {
      const [m, s] = durMatch[1].split(':').map(Number);
      durationSec = (m || 0) * 60 + (s || 0);
    }

    let coverUrl = imgMatch ? decodeHtmlEntities(imgMatch[1]) : '';
    if (coverUrl.includes('no_image')) coverUrl = '';
    else if (coverUrl.startsWith('/')) coverUrl = `https://muzonov.net${coverUrl}`;

    tracks.push({
      id: `muzonov:${btoa(downloadUrl).slice(0, 24)}`,
      sourceId: 'muzonov',
      title,
      artist,
      album: '',
      durationSec,
      coverUrl,
      downloadUrl,
    });
  }
  return tracks;
}

function isAllowedMuzonovHost(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.protocol === 'https:' && (u.hostname.endsWith('muzonov.net') || u.hostname.endsWith('muzave.com'));
  } catch {
    return false;
  }
}

function isAllowedHost(urlStr, allowedBase) {
  try {
    const u = new URL(urlStr);
    const base = new URL(allowedBase);
    return (
      u.protocol === 'https:' &&
      (u.hostname === base.hostname || u.hostname.endsWith('.imusic.fm') || u.hostname === 'imusic.fm')
    );
  } catch {
    return false;
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const reqUrl = new URL(request.url);
    const baseOrigin = (reqUrl.searchParams.get('origin') || DEFAULT_ORIGIN).replace(/\/+$/, '');
    const expectedToken = (env && env.PERSONAL_TOKEN ? String(env.PERSONAL_TOKEN).trim() : '');

    if (reqUrl.pathname === '/health') {
      return Response.json(
        { ok: true, mode: 'cloudflare-worker', authRequired: Boolean(expectedToken), defaultOrigin: DEFAULT_ORIGIN },
        { headers: CORS_HEADERS }
      );
    }

    if (expectedToken) {
      const provided = request.headers.get('X-Personal-Token') || reqUrl.searchParams.get('token') || '';
      if (provided !== expectedToken) {
        return Response.json({ error: 'Требуется корректный личный токен доступа (⚙️ Настройки)' }, { status: 401, headers: CORS_HEADERS });
      }
    }

    if (reqUrl.pathname === '/api/auth/verify') {
      return Response.json({ ok: true, authRequired: Boolean(expectedToken) }, { headers: CORS_HEADERS });
    }

    if (reqUrl.pathname === '/api/imusic/search') {
      const q = (reqUrl.searchParams.get('q') || '').trim();
      if (!q) return Response.json({ tracks: [] }, { headers: CORS_HEADERS });

      const upstream = await fetch(`${baseOrigin}/search/${encodeURIComponent(q)}/`, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      });
      if (!upstream.ok) {
        return Response.json({ error: `Upstream HTTP ${upstream.status}` }, { status: 502, headers: CORS_HEADERS });
      }
      const html = await upstream.text();
      return Response.json({ tracks: parseImusicTracks(html, baseOrigin) }, { headers: CORS_HEADERS });
    }

    if (reqUrl.pathname === '/api/imusic/download') {
      let target = reqUrl.searchParams.get('url') || '';
      if (!target || !isAllowedHost(target, baseOrigin)) {
        return Response.json({ error: 'Invalid URL' }, { status: 400, headers: CORS_HEADERS });
      }

      const upstreamHeaders = { 'User-Agent': UA, Referer: `${baseOrigin}/` };
      const rangeHeader = request.headers.get('Range');
      if (rangeHeader) upstreamHeaders.Range = rangeHeader;

      let upstream = await fetch(target, { headers: upstreamHeaders, redirect: 'manual' });

      // Если two.imusic.fm вернул /#wrong_hash (из-за смены исходящего IP Cloudflare между /search и /download),
      // переполучаем свежий hash в рамках этого же запуска Worker
      const loc1 = upstream.headers.get('location') || '';
      if ((upstream.status >= 300 && upstream.status < 400 && loc1.includes('wrong_hash')) || target.includes('play_song3.php') && (upstream.headers.get('content-type') || '').includes('text/html') && upstream.status === 200) {
        try {
          const parsedTarget = new URL(target);
          const tid = parsedTarget.searchParams.get('id') || '';
          const q = `${parsedTarget.searchParams.get('artist') || ''} ${parsedTarget.searchParams.get('title') || ''}`.trim();
          if (tid && q) {
            const refreshRes = await fetch(`${baseOrigin}/search/${encodeURIComponent(q)}/`, {
              headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
            });
            if (refreshRes.ok) {
              const freshTracks = parseImusicTracks(await refreshRes.text(), baseOrigin);
              const matched = freshTracks.find((t) => t.id === `imusic:${tid}`);
              if (matched && matched.downloadUrl && isAllowedHost(matched.downloadUrl, baseOrigin)) {
                target = matched.downloadUrl;
                upstream = await fetch(target, { headers: upstreamHeaders, redirect: 'manual' });
              }
            }
          }
        } catch {
          // ignore refresh error
        }
      }

      // Если есть валидный редирект (например, на cdn-m.imusic.fm) — переходим по нему
      if (upstream.status >= 300 && upstream.status < 400) {
        const redirectLoc = upstream.headers.get('location') || '';
        if (!redirectLoc || redirectLoc.includes('wrong_hash')) {
          return Response.json(
            { error: 'Источник iMusic отклонил ссылку (wrong_hash). Попробуйте другой вариант трека.' },
            { status: 502, headers: CORS_HEADERS }
          );
        }
        const resolvedUrl = new URL(redirectLoc, target).toString();
        if (!isAllowedHost(resolvedUrl, baseOrigin)) {
          return Response.json({ error: 'Недопустимый редирект источника' }, { status: 502, headers: CORS_HEADERS });
        }
        upstream = await fetch(resolvedUrl, { headers: upstreamHeaders });
      }

      const ct = (upstream.headers.get('content-type') || '').toLowerCase();
      if (!upstream.ok || ct.includes('text/html') || ct.includes('text/plain')) {
        return Response.json(
          { error: `Источник iMusic не отдал аудиофайл (HTTP ${upstream.status}). Попробуйте другой вариант в списке.` },
          { status: 502, headers: CORS_HEADERS }
        );
      }

      const headers = new Headers(CORS_HEADERS);
      headers.set('Content-Type', upstream.headers.get('content-type') || 'audio/mpeg');
      headers.set('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      const len = upstream.headers.get('content-length');
      if (len) headers.set('Content-Length', len);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) headers.set('Content-Range', contentRange);

      return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
    }

    if (reqUrl.pathname === '/api/muzonov/search') {
      const q = (reqUrl.searchParams.get('q') || '').trim();
      if (!q) return Response.json({ tracks: [] }, { headers: CORS_HEADERS });

      const upstream = await fetch(`https://muzonov.net/index.php?do=search&subaction=search&story=${encodeURIComponent(q)}`, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      });
      if (!upstream.ok) {
        return Response.json({ error: `Muzonov HTTP ${upstream.status}` }, { status: 502, headers: CORS_HEADERS });
      }
      return Response.json({ tracks: parseMuzonovTracks(await upstream.text()) }, { headers: CORS_HEADERS });
    }

    if (reqUrl.pathname === '/api/muzonov/download') {
      const target = reqUrl.searchParams.get('url') || '';
      if (!target || !isAllowedMuzonovHost(target)) {
        return Response.json({ error: 'Invalid Muzonov URL' }, { status: 400, headers: CORS_HEADERS });
      }
      const upstreamHeaders = { 'User-Agent': UA, Referer: 'https://muzonov.net/' };
      const rangeHeader = request.headers.get('Range');
      if (rangeHeader) upstreamHeaders.Range = rangeHeader;

      const upstream = await fetch(target, { headers: upstreamHeaders });
      if (!upstream.ok) {
        return Response.json({ error: `Muzonov HTTP ${upstream.status}` }, { status: 502, headers: CORS_HEADERS });
      }
      const headers = new Headers(CORS_HEADERS);
      headers.set('Content-Type', upstream.headers.get('content-type') || 'audio/mpeg');
      headers.set('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      const len = upstream.headers.get('content-length');
      if (len) headers.set('Content-Length', len);
      const cr = upstream.headers.get('content-range');
      if (cr) headers.set('Content-Range', cr);
      return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
    }

    return Response.json({ error: 'Not found' }, { status: 404, headers: CORS_HEADERS });
  },
};
