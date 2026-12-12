import type { LocalTrack } from '../types';

export type TrackLyrics = Pick<LocalTrack, 'lyricsPlain' | 'lyricsSynced'>;
export interface LyricLine {
  time: number;
  text: string;
}

export function parseLrc(source: string): LyricLine[] {
  const offset = Number(source.match(/\[offset:\s*([+-]?\d+)\]/i)?.[1] ?? 0) / 1000;
  const lines: LyricLine[] = [];
  const stamp = /\[(\d+):([0-5]\d)(?:[.:](\d{1,3}))?\]/g;
  for (const raw of source.split(/\r?\n/)) {
    const text = raw.replace(stamp, '').trim();
    if (!text) continue;
    for (const [, minutes, seconds, fraction] of raw.matchAll(stamp)) {
      const time = Number(minutes) * 60 + Number(seconds) + Number('0.' + (fraction ?? '0')) - offset;
      if (Number.isFinite(time)) lines.push({ time: Math.max(0, time), text });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

interface RecordData {
  artistName?: string;
  trackName?: string;
  duration?: number;
  plainLyrics?: string;
  syncedLyrics?: string;
}

function lyricsOf(record: RecordData | null): TrackLyrics | null {
  const plain = typeof record?.plainLyrics === 'string' ? record.plainLyrics.trim() : '';
  const synced = typeof record?.syncedLyrics === 'string' ? record.syncedLyrics.trim() : '';
  if (synced && parseLrc(synced).length) return { lyricsSynced: synced, lyricsPlain: plain || undefined };
  return plain ? { lyricsPlain: plain } : null;
}

let retryAfter = 0;

async function request(endpoint: 'get' | 'search', params: URLSearchParams): Promise<unknown> {
  if (Date.now() < retryAfter) throw new Error('LRCLIB busy');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch('https://lrclib.net/api/' + endpoint + '?' + params, {
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { 'Lrclib-Client': 'Gem Music v0.1.0 (https://github.com/kirillpokazhet-commits/ios-audio-spike)' },
      signal: controller.signal,
    });
    if (response.status === 404 || response.status === 400) return null;
    if (response.status === 429 || response.status === 503) {
      const seconds = Number(response.headers.get('Retry-After')) || 60;
      retryAfter = Date.now() + seconds * (1000 + Math.random() * 200);
    }
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
      throw new Error('LRCLIB HTTP ' + response.status);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function normalize(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

export async function findLyrics(artist: string, title: string, duration: number): Promise<TrackLyrics | null> {
  const params = new URLSearchParams({ artist_name: artist.trim(), track_name: title.trim() });
  const seconds = Math.round(duration);
  if (seconds > 0 && seconds <= 3600) params.set('duration', String(seconds));
  const exact = lyricsOf(await request('get', params) as RecordData | null);
  if (exact?.lyricsSynced) return exact;

  // У /search нет параметра duration. Отсеиваем другие записи и версии песни локально.
  params.delete('duration');
  await new Promise((resolve) => setTimeout(resolve, 250));
  try {
    const results = await request('search', params);
    if (!Array.isArray(results)) return exact;
    const distance = (item: RecordData) => Math.abs((item.duration ?? seconds) - seconds);
    const matches = results.filter((item: RecordData) =>
      typeof item?.trackName === 'string' && typeof item.artistName === 'string' &&
      normalize(item.trackName) === normalize(title) && normalize(item.artistName) === normalize(artist) &&
      (!seconds || distance(item) <= 2)
    ).sort((a, b) => distance(a) - distance(b)).map(lyricsOf);
    return matches.find((lyrics) => lyrics?.lyricsSynced) ?? exact ?? matches.find(Boolean) ?? null;
  } catch (err) {
    if (exact) return exact;
    throw err;
  }
}
