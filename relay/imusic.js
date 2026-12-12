import { fetchAllowed } from './upstream.js';
import collections from './collections.json' with { type: 'json' };

export function decodeHtmlEntities(str) {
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

export function parseImusicTracks(html, baseOrigin) {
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

export async function collectionResponse(url, origin, userAgent) {
  if (url.pathname === '/api/imusic/collections') {
    return { status: 200, body: { collections: collections.map(({ id, title }) => ({ id, title })) } };
  }
  const item = collections.find(({ id }) => id === url.searchParams.get('id'));
  if (!item) return { status: 404, body: { error: 'Подборка не найдена' } };

  try {
    const response = await fetchAllowed(origin + item.path, {
      headers: { 'User-Agent': userAgent, Accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) return { status: 502, body: { error: 'iMusic HTTP ' + response.status } };
    const tracks = parseImusicTracks(await response.text(), origin);
    if (tracks.length) return { status: 200, body: { tracks } };
  } catch {
    // Не передаём клиенту внутренние ошибки сети.
  }
  return { status: 502, body: { error: 'Не удалось загрузить треки iMusic' } };
}
