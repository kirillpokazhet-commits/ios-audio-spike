import { collectionResponse, parseImusicTracks } from './imusic.js';
import { issueTicket, validTicket } from './stream-ticket.js';
import { fetchAllowed, isAllowedHost, isAllowedMuzonovHost, validMirror } from './upstream.js';
import { parseMuzonovTracks } from './policy.js';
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
  'Cache-Control': 'private, no-store',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range, X-Personal-Token',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Type, Content-Range, Accept-Ranges',
};

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch {
      return Response.json({ error: 'Источник недоступен' }, { status: 502, headers: CORS_HEADERS });
    }
  },
};

async function handleRequest(request, env) {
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
      const provided = request.headers.get('X-Personal-Token');
      if (provided !== expectedToken && !await validTicket(reqUrl, expectedToken, request.method)) {
        return Response.json({ error: 'Требуется корректный личный токен доступа (⚙️ Настройки)' }, { status: 401, headers: CORS_HEADERS });
      }
    }

    if (reqUrl.pathname === '/api/stream-ticket') {
      const ticket = await issueTicket(reqUrl, expectedToken);
      return Response.json(ticket ?? { error: 'Недопустимый трек' }, { status: ticket ? 200 : 400, headers: CORS_HEADERS });
    }

    if (reqUrl.pathname === '/api/auth/verify') {
      return Response.json({ ok: true, authRequired: Boolean(expectedToken) }, { headers: CORS_HEADERS });
    }

    if (!validMirror(baseOrigin)) {
      return Response.json({ error: 'Недопустимое зеркало iMusic' }, { status: 400, headers: CORS_HEADERS });
    }
    if (reqUrl.pathname === '/api/imusic/collections' || reqUrl.pathname === '/api/imusic/collection') {
      const { status, body } = await collectionResponse(reqUrl, baseOrigin, UA);
      return Response.json(body, { status, headers: CORS_HEADERS });
    }

    if (reqUrl.pathname === '/api/imusic/search') {
      const q = (reqUrl.searchParams.get('q') || '').trim();
      if (!q) return Response.json({ tracks: [] }, { headers: CORS_HEADERS });

      const upstream = await fetchAllowed(`${baseOrigin}/search/${encodeURIComponent(q)}/`, {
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
            const refreshRes = await fetchAllowed(`${baseOrigin}/search/${encodeURIComponent(q)}/`, {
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
        upstream = await fetchAllowed(resolvedUrl, { headers: upstreamHeaders });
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

      const upstream = await fetchAllowed(`https://muzonov.net/index.php?do=search&subaction=search&story=${encodeURIComponent(q)}`, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      }, isAllowedMuzonovHost);
      if (!upstream.ok) {
        return Response.json({ error: `Muzonov HTTP ${upstream.status}` }, { status: 502, headers: CORS_HEADERS });
      }
      return Response.json({ tracks: await parseMuzonovTracks(await upstream.text()) }, { headers: CORS_HEADERS });
    }

    if (reqUrl.pathname === '/api/muzonov/download') {
      const target = reqUrl.searchParams.get('url') || '';
      if (!target || !isAllowedMuzonovHost(target)) {
        return Response.json({ error: 'Invalid Muzonov URL' }, { status: 400, headers: CORS_HEADERS });
      }
      const upstreamHeaders = { 'User-Agent': UA, Referer: 'https://muzonov.net/' };
      const rangeHeader = request.headers.get('Range');
      if (rangeHeader) upstreamHeaders.Range = rangeHeader;

      const upstream = await fetchAllowed(target, { headers: upstreamHeaders }, isAllowedMuzonovHost);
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
}
