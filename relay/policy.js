import { decodeHtmlEntities } from './imusic.js';
import { muzonovId } from './muzonov-id.js';

import { isAllowedMuzonovHost } from './upstream.js';

export async function parseMuzonovTracks(html) {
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

    if (!isAllowedMuzonovHost(downloadUrl)) continue;
    tracks.push({
      id: await muzonovId(downloadUrl),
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
