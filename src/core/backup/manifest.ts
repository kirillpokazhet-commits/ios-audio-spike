import type { PlaylistsBackupManifest } from './backupService';
import { MAX_MANIFEST, readZipEntries, type ZipReadEntry } from './zipUtil';

type RecordValue = Record<string, unknown>;
function object(value: unknown): value is RecordValue {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_-]{1,160}$/i.test(value);
}

function hash(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function validUrl(value: unknown): boolean {
  if (value === '' || value === undefined) return true;
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function path(value: unknown) {
  return value === undefined || (typeof value === 'string' && !value.includes('\\') &&
    value.split('/').every((part) => part && part !== '.' && part !== '..'));
}

export function parseManifestJson(raw: string): PlaylistsBackupManifest {
  const invalid = new Error('Некорректный манифест резервной копии');
  if (raw.length > MAX_MANIFEST) throw invalid;
  const data: unknown = JSON.parse(raw);
  if (!object(data) || data.app !== 'gem-music-pwa' || data.schemaVersion !== 1 ||
      typeof data.exportedAt !== 'string' || !Array.isArray(data.tracks) || !Array.isArray(data.playlists) ||
      data.tracksCount !== data.tracks.length || data.playlistsCount !== data.playlists.length) throw invalid;

  const tracks = new Set<string>();
  const audioPaths = new Set<string>();
  for (const t of data.tracks) {
    if (!object(t) || !id(t.id) || tracks.has(t.id) ||
        !['title', 'artist', 'album', 'fileName', 'mimeType'].every((k) => typeof t[k] === 'string') ||
        !['addedAt', 'durationSec', 'sizeBytes'].every((k) => typeof t[k] === 'number' && Number.isFinite(t[k]) && t[k] >= 0) ||
        !['sourceTrackId', 'remoteSourceId', 'lyricsPlain', 'lyricsSynced'].every((k) => t[k] === undefined || typeof t[k] === 'string') ||
        !Number.isSafeInteger(t.sizeBytes) ||
        (t.isDownloaded !== undefined && typeof t.isDownloaded !== 'boolean') ||
        (t.sha256 !== undefined && !hash(t.sha256)) ||
        !validUrl(t.remoteDownloadUrl) || (t.remoteCoverUrl !== undefined && typeof t.remoteCoverUrl !== 'string') ||
        !path(t.archiveAudioPath) || !path(t.archiveCoverPath) ||
        (t.isDownloaded === false && (!t.sourceTrackId || !t.remoteSourceId || !t.remoteDownloadUrl || t.archiveAudioPath))) throw invalid;
    if (typeof t.archiveAudioPath === 'string') {
      if (audioPaths.has(t.archiveAudioPath)) throw invalid;
      audioPaths.add(t.archiveAudioPath);
    }
    tracks.add(t.id);
  }
  const playlists = new Set<string>();
  for (const pl of data.playlists) {
    if (!object(pl) || !id(pl.id) || playlists.has(pl.id) || typeof pl.name !== 'string' ||
        typeof pl.createdAt !== 'number' || !Number.isFinite(pl.createdAt) ||
        (pl.isSystem !== undefined && typeof pl.isSystem !== 'boolean') ||
        (pl.isSystem === true && pl.id !== 'sys-favorites') ||
        !Array.isArray(pl.trackIds) || !pl.trackIds.every((key) => id(key) && tracks.has(key)) ||
        !Array.isArray(pl.trackSha256s) || !pl.trackSha256s.every(hash)) throw invalid;
    playlists.add(pl.id);
  }
  return data as unknown as PlaylistsBackupManifest;
}

type Archive = { entries: ZipReadEntry[]; manifest?: PlaylistsBackupManifest; prefix: string };

export async function openBackupArchives(files: File[]): Promise<Archive[]> {
  const result: Archive[] = [];
  const sets = new Map<string, { archive: Archive; raw: string; total: number; seen: Set<number> }>();
  for (const file of files) {
    const entries = await readZipEntries(file);
    const manifests = entries.filter((entry) => /(^|\/)playlists-backup\.json$/.test(entry.name));
    if (manifests.length > 1) throw new Error('Несколько манифестов в одном архиве');
    const item = manifests[0];
    const raw = item ? await item.getText() : '';
    const manifest = item ? parseManifestJson(raw) : undefined;
    const prefix = item ? item.name.slice(0, -'playlists-backup.json'.length) : '';
    const part = entries.find((entry) => entry.name === prefix + 'gem-part.json');
    if (!part) {
      if (!manifest && file.name.startsWith('gem-music-backup-')) throw new Error('Нет манифеста ZIP');
      result.push({ entries, manifest, prefix });
      continue;
    }
    const info = JSON.parse(await part.getText());
    if (!manifest || !object(info) || !id(info.setId) || typeof info.index !== 'number' ||
        typeof info.total !== 'number' || !Number.isSafeInteger(info.index) || !Number.isSafeInteger(info.total) ||
        info.index < 1 || info.index > info.total) throw new Error('Повреждена опись частей ZIP');
    let set = sets.get(info.setId);
    if (!set) {
      set = { archive: { entries: [], manifest, prefix }, raw, total: info.total, seen: new Set() };
      sets.set(info.setId, set);
      result.push(set.archive);
    }
    if (set.raw !== raw || prefix !== set.archive.prefix || set.total !== info.total || set.seen.has(info.index)) {
      throw new Error('Повторяющиеся или несовместимые части ZIP');
    }
    set.seen.add(info.index);
    for (const entry of entries) if (entry !== item && entry !== part) set.archive.entries.push(entry);
  }
  for (const { archive, seen, total } of sets.values()) {
    if (seen.size !== total) throw new Error('Выберите все части бэкапа. Найдено ' + seen.size + ' из ' + total);
    if (new Set(archive.entries.map((e) => e.name)).size !== archive.entries.length) throw new Error('Повтор файла в наборе ZIP');
  }
  return result;
}
