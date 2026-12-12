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
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, X-Personal-Token');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Type, Content-Range, Accept-Ranges');
}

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
      id: `muzonov:${Buffer.from(downloadUrl).toString('base64').slice(0, 24)}`,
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
    return (
      u.protocol === 'https:' &&
      (u.hostname.endsWith('muzonov.net') || u.hostname.endsWith('muzave.com'))
    );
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
  const reader = upstream.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) res.write(Buffer.from(value));
  }
  res.end();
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
        ytDlp: YT_DLP_BIN,
        defaultOrigin: DEFAULT_ORIGIN,
      })
    );
    return;
  }

  if (expectedToken) {
    const provided = String(req.headers['x-personal-token'] || reqUrl.searchParams.get('token') || '');
    if (provided !== expectedToken) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Требуется корректный личный токен доступа (⚙️ Настройки)' }));
      return;
    }
  }

  if (reqUrl.pathname === '/api/auth/verify') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, authRequired: Boolean(expectedToken) }));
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
      const upstream = await fetch(targetUrl, {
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
        upstream = await fetch(directUrl, { headers: ytHeaders });
      } else {
        upstream = await fetch(target, { headers: upstreamHeaders });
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
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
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

      const upstream = await fetch(directUrl, { headers: upstreamHeaders });
      if (!upstream.ok || !upstream.body) {
        ytUrlCache.delete(videoId);
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `YouTube поток вернул HTTP ${upstream.status}` }));
        return;
      }

      await pipeUpstreamAudio(upstream, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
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
      const upstream = await fetch(targetUrl, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      });
      if (!upstream.ok) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Muzonov HTTP ${upstream.status}` }));
        return;
      }
      const html = await upstream.text();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ tracks: parseMuzonovTracks(html) }));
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

      const upstream = await fetch(target, { headers: upstreamHeaders });
      if (!upstream.ok || !upstream.body) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Muzonov download HTTP ${upstream.status}` }));
        return;
      }
      await pipeUpstreamAudio(upstream, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Stateless Music Relay listening on http://localhost:${PORT} (yt-dlp: ${YT_DLP_BIN})`);
});
