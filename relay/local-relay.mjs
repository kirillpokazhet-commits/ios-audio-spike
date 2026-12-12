import { collectionResponse, parseImusicTracks } from './imusic.js';
import { issueTicket, validTicket } from './stream-ticket.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fetchAllowed, isYouTubeMedia, isAllowedHost, isAllowedMuzonovHost, validMirror } from './upstream.js';
import { parseMuzonovTracks } from './policy.js';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT || 8787);
const DEFAULT_ORIGIN = 'https://two.imusic.fm';
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

// Кэш прямых ссылок yt-dlp на 10 минут (ускоряет превью + последующее скачивание)
const ytUrlCache = new Map();

function findYtDlpBin() {
  const localApp = process.env.LOCALAPPDATA || '';
  const candidates = [
    process.env.YTDLP_PATH,
    path.join(localApp, 'Microsoft', 'WinGet', 'Links', 'yt-dlp.exe'),
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  // Автопоиск в WinGet\Packages\yt-dlp.*
  const pkgsDir = path.join(localApp, 'Microsoft', 'WinGet', 'Packages');
  if (fs.existsSync(pkgsDir)) {
    try {
      for (const entry of fs.readdirSync(pkgsDir)) {
        if (entry.toLowerCase().startsWith('yt-dlp')) {
          const p = path.join(pkgsDir, entry, 'yt-dlp.exe');
          if (fs.existsSync(p)) return p;
        }
      }
    } catch {
      // ignore
    }
  }
  return 'yt-dlp';
}

const YT_DLP_BIN = findYtDlpBin();

function setCors(res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, X-Personal-Token');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Type, Content-Range, Accept-Ranges');
}

async function resolveYtDirectAudioUrl(videoId) {
  const cached = ytUrlCache.get(videoId);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.url;
  }

  const { stdout } = await execFileAsync(
    YT_DLP_BIN,
    ['-f', 'bestaudio[ext=m4a]/bestaudio', '-g', '--no-warnings', `https://www.youtube.com/watch?v=${videoId}`],
    { timeout: 25000 }
  );

  const directUrl = stdout.trim().split(/\r?\n/)[0];
  if (!directUrl || !directUrl.startsWith('http')) {
    throw new Error('Не удалось получить аудиопоток YouTube');
  }

  ytUrlCache.set(videoId, { url: directUrl, expiresAt: Date.now() + 10 * 60 * 1000 });
  return directUrl;
}

async function pipeUpstreamAudio(upstream, res) {
  const headers = {
    'Content-Type': upstream.headers.get('content-type') || 'audio/mpeg',
    'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
  };
  const len = upstream.headers.get('content-length');
  if (len) headers['Content-Length'] = len;
  const contentRange = upstream.headers.get('content-range');
  if (contentRange) headers['Content-Range'] = contentRange;

  res.writeHead(upstream.status === 206 ? 206 : 200, headers);
  // On an interrupted upstream, close the socket instead of appending JSON to audio.
  await pipeline(Readable.fromWeb(upstream.body), res);
}

const server = http.createServer(async (req, res) => {
  setCors(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
  const baseOrigin = (reqUrl.searchParams.get('origin') || DEFAULT_ORIGIN).replace(/\/+$/, '');
  const expectedToken = (process.env.PERSONAL_TOKEN || '').trim();

  if (reqUrl.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        mode: 'local-relay',
        authRequired: Boolean(expectedToken),
        ytDlp: Boolean(YT_DLP_BIN),
        defaultOrigin: DEFAULT_ORIGIN,
      })
    );
    return;
  }

  if (expectedToken) {
    const provided = req.headers['x-personal-token'];
    if (provided !== expectedToken && !await validTicket(reqUrl, expectedToken, req.method).catch(() => false)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Требуется корректный личный токен доступа (⚙️ Настройки)' }));
      return;
    }
  }

  if (reqUrl.pathname === '/api/stream-ticket') {
    const ticket = await issueTicket(reqUrl, expectedToken).catch(() => null);
    res.writeHead(ticket ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(ticket ?? { error: 'Недопустимый трек' }));
    return;
  }

  if (reqUrl.pathname === '/api/auth/verify') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, authRequired: Boolean(expectedToken) }));
    return;
  }

  if (!validMirror(baseOrigin)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Недопустимое зеркало iMusic' }));
    return;
  }
  if (reqUrl.pathname === '/api/imusic/collections' || reqUrl.pathname === '/api/imusic/collection') {
    const { status, body } = await collectionResponse(reqUrl, baseOrigin, UA);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
    return;
  }

  // --- 1. iMusic Search ---
  if (reqUrl.pathname === '/api/imusic/search') {
    const q = (reqUrl.searchParams.get('q') || '').trim();
    if (!q) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ tracks: [] }));
      return;
    }

    try {
      const targetUrl = `${baseOrigin}/search/${encodeURIComponent(q)}/`;
      const upstream = await fetchAllowed(targetUrl, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      });
      if (!upstream.ok) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Upstream HTTP ${upstream.status}` }));
        return;
      }
      const html = await upstream.text();
      const tracks = parseImusicTracks(html, baseOrigin);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ tracks }));
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }

  // --- 2. iMusic Download / Preview ---
  if (reqUrl.pathname === '/api/imusic/download') {
    const target = reqUrl.searchParams.get('url') || '';
    if (!target || !isAllowedHost(target, baseOrigin)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid or disallowed target URL' }));
      return;
    }

    try {
      // Если это внешний play_song3.php трек с 11-символьным YouTube ID, и two.imusic.fm отдаёт 500,
      // автоматически подхватываем аудиопоток через yt-dlp без ошибки для пользователя.
      const targetUrlObj = new URL(target);
      const song3YtId =
        targetUrlObj.pathname.includes('song3.php') && /^[a-zA-Z0-9_-]{11}$/.test(targetUrlObj.searchParams.get('id') || '')
          ? targetUrlObj.searchParams.get('id')
          : null;

      const upstreamHeaders = { 'User-Agent': UA, Referer: `${baseOrigin}/` };
      if (req.headers.range) upstreamHeaders.Range = String(req.headers.range);

      let upstream = null;
      if (song3YtId) {
        // Сразу идём через быстрый yt-dlp fallback, не тратя время на заведомый 500 от play_song3.php
        const directUrl = await resolveYtDirectAudioUrl(song3YtId);
        const ytHeaders = { 'User-Agent': UA };
        if (req.headers.range) ytHeaders.Range = String(req.headers.range);
        upstream = await fetchAllowed(directUrl, { headers: ytHeaders }, isYouTubeMedia);
      } else {
        upstream = await fetchAllowed(target, { headers: upstreamHeaders });
      }

      if (!upstream || !upstream.ok || !upstream.body) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            error: `Источник вернул HTTP ${upstream?.status ?? 'ERR'} (попробуйте источник YouTube Music)`,
          })
        );
        return;
      }

      await pipeUpstreamAudio(upstream, res);
    } catch (err) {
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }

  // --- 3. YouTube Music Search (via yt-dlp) ---
  if (reqUrl.pathname === '/api/yt/search') {
    const q = (reqUrl.searchParams.get('q') || '').trim();
    if (!q) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ tracks: [] }));
      return;
    }

    try {
      const { stdout } = await execFileAsync(
        YT_DLP_BIN,
        ['--flat-playlist', '--dump-single-json', '--no-warnings', `ytsearch12:${q}`],
        { timeout: 25000, maxBuffer: 8 * 1024 * 1024 }
      );
      const parsed = JSON.parse(stdout);
      const entries = Array.isArray(parsed.entries) ? parsed.entries : [];

      const tracks = entries
        .filter((e) => e && e.id && e.title)
        .map((e) => {
          let artist = e.channel || e.uploader || 'YouTube';
          let title = String(e.title);
          const dash = title.indexOf(' - ');
          if (dash > 0 && dash < 45) {
            artist = title.slice(0, dash).trim();
            title = title.slice(dash + 3).trim();
          }
          const thumb =
            (Array.isArray(e.thumbnails) && e.thumbnails.length > 0 ? e.thumbnails[0].url : '') ||
            `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`;

          return {
            id: `yt:${e.id}`,
            sourceId: 'youtube',
            title,
            artist: artist.replace(/\s*-\s*Topic$/i, '').trim(),
            durationSec: Math.round(Number(e.duration || 0)),
            coverUrl: thumb,
            downloadUrl: `https://www.youtube.com/watch?v=${e.id}`,
          };
        });

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ tracks }));
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `Ошибка YouTube поиска: ${err instanceof Error ? err.message : String(err)}` }));
    }
    return;
  }

  // --- 4. YouTube Music Download / Preview (M4A AAC) ---
  if (reqUrl.pathname === '/api/yt/download') {
    const videoId = (reqUrl.searchParams.get('id') || '').trim();
    if (!/^[a-zA-Z0-9_-]{8,16}$/.test(videoId)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Некорректный ID трека' }));
      return;
    }

    try {
      const directUrl = await resolveYtDirectAudioUrl(videoId);
      const upstreamHeaders = { 'User-Agent': UA };
      if (req.headers.range) upstreamHeaders.Range = String(req.headers.range);

      const upstream = await fetchAllowed(directUrl, { headers: upstreamHeaders }, isYouTubeMedia);
      if (!upstream.ok || !upstream.body) {
        ytUrlCache.delete(videoId);
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `YouTube поток вернул HTTP ${upstream.status}` }));
        return;
      }

      await pipeUpstreamAudio(upstream, res);
    } catch (err) {
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
    return;
  }

  // --- 5. Muzonov.net Search ---
  if (reqUrl.pathname === '/api/muzonov/search') {
    const q = (reqUrl.searchParams.get('q') || '').trim();
    if (!q) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ tracks: [] }));
      return;
    }

    try {
      const targetUrl = `https://muzonov.net/index.php?do=search&subaction=search&story=${encodeURIComponent(q)}`;
      const upstream = await fetchAllowed(targetUrl, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      }, isAllowedMuzonovHost);
      if (!upstream.ok) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Muzonov HTTP ${upstream.status}` }));
        return;
      }
      const html = await upstream.text();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ tracks: await parseMuzonovTracks(html) }));
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }

  // --- 6. Muzonov.net Download / Preview ---
  if (reqUrl.pathname === '/api/muzonov/download') {
    const target = reqUrl.searchParams.get('url') || '';
    if (!target || !isAllowedMuzonovHost(target)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid Muzonov URL' }));
      return;
    }

    try {
      const upstreamHeaders = { 'User-Agent': UA, Referer: 'https://muzonov.net/' };
      if (req.headers.range) upstreamHeaders.Range = String(req.headers.range);

      const upstream = await fetchAllowed(target, { headers: upstreamHeaders }, isAllowedMuzonovHost);
      if (!upstream.ok || !upstream.body) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Muzonov download HTTP ${upstream.status}` }));
        return;
      }
      await pipeUpstreamAudio(upstream, res);
    } catch (err) {
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, process.env.PERSONAL_TOKEN?.trim() ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`Stateless Music Relay listening on http://localhost:${PORT} (yt-dlp: ${YT_DLP_BIN})`);
});
