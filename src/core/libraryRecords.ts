import { isDownloaded, type LocalTrack, type Playlist } from './types';

const text = (value: unknown, fallback = '') => typeof value === 'string' ? value : fallback;
const number = (value: number) => Number.isFinite(value) && value >= 0 ? value : 0;
const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9_-]{1,160}$/i.test(value);
const file = (value: unknown) => typeof value === 'string' && !/[\\/\0]/.test(value)
  && value !== '.' && value !== '..' ? value : '';

// Normalize copies for display only. Never replace the original damaged record on read.
export function readTrack(row: LocalTrack, issues?: string[]): LocalTrack | null {
  if (!row || !validId(row.id)) {
    issues?.push('Некорректный идентификатор трека');
    return null;
  }
  const t: LocalTrack = {
    ...row, title: text(row.title) || text(row.fileName) || 'Без названия',
    artist: text(row.artist, 'Неизвестный исполнитель'), album: text(row.album),
    fileName: text(row.fileName), mimeType: text(row.mimeType),
    durationSec: number(row.durationSec), addedAt: number(row.addedAt),
    sizeBytes: Number.isSafeInteger(row.sizeBytes) ? number(row.sizeBytes) : 0,
    opfsPath: file(row.opfsPath), coverOpfsPath: file(row.coverOpfsPath) || undefined,
    sha256: typeof row.sha256 === 'string' && /^[a-f0-9]{64}$/.test(row.sha256) ? row.sha256 : undefined,
  };
  for (const key of ['sourceTrackId', 'remoteSourceId', 'remoteDownloadUrl', 'remoteCoverUrl', 'lyricsPlain', 'lyricsSynced'] as const) {
    if (typeof t[key] !== 'string') t[key] = undefined;
  }
  t.isDownloaded = isDownloaded(t);
  if (Object.keys(t).some(k => k !== 'isDownloaded' && t[k as keyof LocalTrack] !== row[k as keyof LocalTrack]) ||
      (row.isDownloaded === true && !t.opfsPath)) issues?.push(t.title + ' — повреждены данные трека');
  return t;
}

export function readPlaylist(row: Playlist, issues?: string[]): Playlist | null {
  if (!row || !validId(row.id)) {
    issues?.push('Некорректный идентификатор плейлиста');
    return null;
  }
  const trackIds = Array.isArray(row.trackIds) ? row.trackIds.filter(validId) : [];
  const name = text(row.name, 'Без названия');
  if (!Array.isArray(row.trackIds) || trackIds.length !== row.trackIds.length ||
      name !== row.name || row.createdAt !== number(row.createdAt)) issues?.push(name + ' — повреждены данные плейлиста');
  return { ...row, name, createdAt: number(row.createdAt), trackIds, isSystem: row.id === 'sys-favorites' };
}
