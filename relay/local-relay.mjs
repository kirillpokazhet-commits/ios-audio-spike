import http from 'node:http';

const PORT = Number(process.env.PORT || 8787);
const DEFAULT_ORIGIN = 'https://two.imusic.fm';
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Personal-Token');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Type');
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
    const artistMatch = block.match(/<h2[^>]*class="playlist-name"[^>]*>[\s\S]*?<b><a[^>]*>([\s\S]*?)<\/a><\/b>/i);
    const titleMatch = block.match(/<h2[^>]*class="playlist-name"[^>]*>[\s\S]*?<em><a[^>]*>([\s\S]*?)<\/a><\/em>/i);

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

  return tracks;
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

const server = http.createServer(async (req, res) => {
  setCors(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
  const baseOrigin = (reqUrl.searchParams.get('origin') || DEFAULT_ORIGIN).replace(/\/+$/, '');

  if (reqUrl.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, mode: 'local-relay', defaultOrigin: DEFAULT_ORIGIN }));
    return;
  }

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

  if (reqUrl.pathname === '/api/imusic/download') {
    const target = reqUrl.searchParams.get('url') || '';
    if (!target || !isAllowedHost(target, baseOrigin)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid or disallowed target URL' }));
      return;
    }

    try {
      const upstream = await fetch(target, {
        headers: {
          'User-Agent': UA,
          Referer: `${baseOrigin}/`,
        },
      });

      if (!upstream.ok || !upstream.body) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Download HTTP ${upstream.status}` }));
        return;
      }

      const headers = {
        'Content-Type': upstream.headers.get('content-type') || 'audio/mpeg',
      };
      const len = upstream.headers.get('content-length');
      if (len) headers['Content-Length'] = len;

      res.writeHead(200, headers);
      const reader = upstream.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) res.write(Buffer.from(value));
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      }
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Stateless Music Relay listening on http://localhost:${PORT}`);
});
