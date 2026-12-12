import { muzonovId } from '../../../relay/muzonov-id.js';
import type { IStoragePort } from '../ports/IStoragePort';
import { isDownloaded, type LocalTrack, type Playlist } from '../types';
import { remoteCandidate } from '../sources/remoteTrack';
import { computeBlobSha256 } from '../hash';
import { diagLog } from '../logger';
import { openBackupArchives, parseManifestJson } from './manifest';
import { buildZipStoreBlob, MAX_MANIFEST, zipEntryBytes, type ZipWriteEntry } from './zipUtil';

export type ShareOutcome = 'shared' | 'downloaded' | 'cancelled';

export interface BackupTrackEntry extends Omit<LocalTrack, 'opfsPath' | 'coverOpfsPath'> {
  archiveAudioPath?: string;
  archiveCoverPath?: string;
}

export interface BackupPlaylistEntry {
  id: string;
  name: string;
  trackIds: string[];
  trackSha256s: string[];
  createdAt: number;
  isSystem?: boolean;
}

export interface PlaylistsBackupManifest {
  schemaVersion: 1;
  app: 'gem-music-pwa';
  exportedAt: string;
  tracksCount: number;
  playlistsCount: number;
  tracks: BackupTrackEntry[];
  playlists: BackupPlaylistEntry[];
}

export interface RestoreSummary {
  restoredTracks: number;
  skippedDuplicates: number;
  restoredPlaylists: number;
  failedFiles: number;
  missingLinks: number;
  stoppedForSpace: boolean;
  cancelled: boolean;
  issues: string[];
}

export interface RestoreSpace {
  required: number;
  available: number | null;
}

async function backupSnapshot(storage: IStoragePort) {
  const issues: string[] = [];
  const [tracks, playlists] = await Promise.all([storage.listTracks(issues), storage.listPlaylists(issues)]);
  if (issues.length) throw new Error('Сначала проверьте медиатеку. ' + issues.join(' · '));
  return { tracks, playlists };
}

function sanitizeFileName(name: string): string {
  return name
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function guessExtFromMime(mimeType: string, fallbackName = ''): string {
  const dot = fallbackName.lastIndexOf('.');
  if (dot > 0 && dot < fallbackName.length - 1) {
    const ext = fallbackName.slice(dot).toLowerCase();
    if (/^\.[a-z0-9]{2,5}$/.test(ext)) return ext;
  }
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('mp4') || lower.includes('m4a')) return '.m4a';
  if (lower.includes('wav')) return '.wav';
  if (lower.includes('flac')) return '.flac';
  if (lower.includes('aac')) return '.aac';
  if (lower.includes('webm')) return '.webm';
  if (lower.includes('ogg')) return '.ogg';
  return '.mp3';
}

function guessMimeFromName(fileName: string, fallback = 'audio/mpeg'): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.m4a') || lower.endsWith('.mp4')) return 'audio/mp4';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.aac')) return 'audio/aac';
  if (lower.endsWith('.webm')) return 'audio/webm';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  return fallback;
}

function parseArtistTitle(fileName: string): { artist: string; title: string } {
  const base = fileName.replace(/\.[^/.]+$/, '').replace(/[_]+/g, ' ').trim();
  const dash = base.indexOf(' - ');
  if (dash > 0) {
    return { artist: base.slice(0, dash).trim(), title: base.slice(dash + 3).trim() };
  }
  return { artist: 'Локальный файл', title: base || 'Трек' };
}

function triggerBrowserDownload(file: File): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 5000);
}

/**
 * Открывает системный iOS Share Sheet («Сохранить в Файлы» / AirDrop) через navigator.share,
 * а на десктопах без поддержки files-share автоматически скачивает файл.
 */
export async function shareOrDownloadFile(file: File, title?: string): Promise<ShareOutcome> {
  const nav = navigator as Navigator & {
    canShare?: (data?: ShareData) => boolean;
    share?: (data?: ShareData) => Promise<void>;
  };

  if (typeof nav.share === 'function') {
    const shareData: ShareData = {
      files: [file],
      title: title || file.name,
    };
    const canShareFiles = typeof nav.canShare === 'function' ? nav.canShare(shareData) : false;
    if (canShareFiles) {
      try {
        await nav.share(shareData);
        return 'shared';
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return 'cancelled';
        }
        // Если Share Sheet отказал по другой причине — пробуем прямое скачивание
        diagLog.log('BACKUP', `navigator.share fallback на скачивание: ${String(err)}`);
      }
    }
  }

  triggerBrowserDownload(file);
  return 'downloaded';
}

/**
 * Экспорт / «Поделиться» отдельным треком в «Файлы» iOS.
 */
export async function exportTrackToFiles(track: LocalTrack, storage: IStoragePort): Promise<ShareOutcome> {
  const rawFile = await storage.getTrackPlayableFile(track);
  const ext = guessExtFromMime(track.mimeType || rawFile.type, track.fileName);
  const baseName = sanitizeFileName(`${track.artist} - ${track.title}`) || sanitizeFileName(track.fileName.replace(/\.[^/.]+$/, '')) || 'track';
  const exportName = `${baseName}${ext}`;
  const mime = track.mimeType || rawFile.type || guessMimeFromName(exportName);
  const exportFile = new File([rawFile], exportName, { type: mime, lastModified: track.addedAt || Date.now() });

  const outcome = await shareOrDownloadFile(exportFile, `${track.artist} — ${track.title}`);
  if (outcome !== 'cancelled') {
    diagLog.log('BACKUP', `Экспорт трека "${exportName}" (${outcome})`);
  }
  return outcome;
}

function portableMetadata(track: BackupTrackEntry) {
  return {
    addedAt: track.addedAt,
    sourceTrackId: track.sourceTrackId,
    remoteSourceId: track.remoteSourceId,
    remoteDownloadUrl: track.remoteDownloadUrl,
    remoteCoverUrl: track.remoteCoverUrl,
    lyricsPlain: track.lyricsPlain,
    lyricsSynced: track.lyricsSynced,
  };
}

function buildManifest(
  tracks: LocalTrack[],
  playlists: Playlist[],
  archivePathMap?: Map<string, { audio?: string; cover?: string }>
): PlaylistsBackupManifest {
  const trackById = new Map(tracks.map((t) => [t.id, t]));

  const backupTracks: BackupTrackEntry[] = tracks.map((t) => {
    const paths = archivePathMap?.get(t.id);
    return {
      id: t.id,
      ...portableMetadata(t),
      isDownloaded: isDownloaded(t),
      sha256: t.sha256,
      title: t.title,
      artist: t.artist,
      album: t.album,
      fileName: t.fileName,
      mimeType: t.mimeType,
      sizeBytes: t.sizeBytes,
      durationSec: t.durationSec,
      addedAt: t.addedAt,
      archiveAudioPath: paths?.audio,
      archiveCoverPath: paths?.cover,
    };
  });

  const backupPlaylists: BackupPlaylistEntry[] = playlists.map((pl) => ({
    id: pl.id,
    name: pl.name,
    trackIds: [...pl.trackIds],
    trackSha256s: pl.trackIds
      .map((id) => trackById.get(id)?.sha256 || '')
      .filter((h) => h.length > 0),
    createdAt: pl.createdAt,
    isSystem: pl.isSystem,
  }));

  return {
    schemaVersion: 1,
    app: 'gem-music-pwa',
    exportedAt: new Date().toISOString(),
    tracksCount: backupTracks.length,
    playlistsCount: backupPlaylists.length,
    tracks: backupTracks,
    playlists: backupPlaylists,
  };
}

/**
 * Быстрый экспорт только структуры плейлистов и метаданных (`playlists-backup.json`).
 */
export async function exportPlaylistsJsonBackup(storage: IStoragePort): Promise<ShareOutcome> {
  await storage.ensureTrackHashes();
  const { tracks, playlists } = await backupSnapshot(storage);
  const manifest = buildManifest(tracks, playlists);
  const jsonText = JSON.stringify(manifest, null, 2);
  parseManifestJson(jsonText);
  if (new Blob([jsonText]).size > MAX_MANIFEST) throw new Error('Манифест превышает 16 МиБ');
  const file = new File([jsonText], 'playlists-backup.json', {
    type: 'application/json',
    lastModified: Date.now(),
  });

  const outcome = await shareOrDownloadFile(file, 'playlists-backup.json');
  if (outcome !== 'cancelled') {
    diagLog.log('BACKUP', `Экспортирован playlists-backup.json (${tracks.length} треков, ${playlists.length} плейлистов)`);
  }
  return outcome;
}

/**
 * Полный бэкап всей медиатеки (аудиофайлы + обложки + `playlists-backup.json`) в единый ZIP-архив
 * для сохранения в iCloud Drive / «Файлы» iOS.
 */
export async function prepareFullLibraryBackup(
  storage: IStoragePort,
  onProgress?: (stage: string) => void,
  maxPartBytes = 1024 ** 3
): Promise<File[]> {
  onProgress?.('Подготовка хэшей SHA-256...');
  await storage.ensureTrackHashes();

  const { tracks, playlists } = await backupSnapshot(storage);
  if (tracks.length === 0 && playlists.length === 0) {
    throw new Error('Медиатека пуста — нечего сохранять в бэкап');
  }

  const zipEntries: ZipWriteEntry[] = [];
  const missing: string[] = [];
  const archivePathMap = new Map<string, { audio?: string; cover?: string }>();
  const usedNames = new Set<string>();

  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    if (!isDownloaded(t)) continue;
    onProgress?.(`Сбор файлов ${i + 1}/${tracks.length}...`);

    const ext = guessExtFromMime(t.mimeType, t.fileName);
    const cleanBase = sanitizeFileName(`${t.artist} - ${t.title}`) || sanitizeFileName(t.id);
    let candidateName = `${cleanBase}${ext}`;
    let suffix = 2;
    while (usedNames.has(candidateName.toLowerCase())) {
      candidateName = `${cleanBase} (${suffix++})${ext}`;
    }
    usedNames.add(candidateName.toLowerCase());

    const audioPath = `audio/${candidateName}`;
    let coverPath: string | undefined;

    try {
      const audioFile = await storage.getTrackPlayableFile(t);
      if (!t.sha256 || !audioFile.size || audioFile.size !== t.sizeBytes || await computeBlobSha256(audioFile) !== t.sha256) {
        throw new Error('Не совпадает размер или SHA-256');
      }
      zipEntries.push({ name: audioPath, data: audioFile, modifiedAt: t.addedAt });
    } catch (err) {
      missing.push(t.title);
      diagLog.log('ERROR', `Бэкап: не удалось прочитать аудио "${t.title}": ${String(err)}`);
      continue;
    }

    const coverBlob = await storage.getTrackCoverBlob(t);
    if (t.coverOpfsPath && !coverBlob?.size) missing.push('Обложка — ' + t.title);
    if (coverBlob && coverBlob.size > 0) {
      coverPath = `covers/${t.id}.jpg`;
      zipEntries.push({ name: coverPath, data: coverBlob, modifiedAt: t.addedAt });
    }

    archivePathMap.set(t.id, { audio: audioPath, cover: coverPath });
  }

  if (missing.length) throw new Error('Бэкап остановлен. Недоступны или повреждены: ' + missing.join(', '));
  const encoder = new TextEncoder();
  const json = JSON.stringify(buildManifest(tracks, playlists, archivePathMap));
  parseManifestJson(json);
  const manifest = { name: 'playlists-backup.json', data: encoder.encode(json) };
  if (manifest.data.length > MAX_MANIFEST) throw new Error('Манифест превышает 16 МиБ');
  const setId = crypto.randomUUID();
  const partInfo = (index: number, total: number) => ({
    name: 'gem-part.json', data: encoder.encode(JSON.stringify({ setId, index, total })),
  });
  const overhead = 22 + zipEntryBytes(manifest) + zipEntryBytes(partInfo(999999, 999999));
  const parts: ZipWriteEntry[][] = [[]];
  let used = overhead;
  for (const entry of zipEntries) {
    const bytes = zipEntryBytes(entry);
    if (bytes + overhead > maxPartBytes) throw new Error('Файл не помещается в часть бэкапа: ' + entry.name);
    if (used + bytes > maxPartBytes || parts.at(-1)!.length >= 65000) {
      parts.push([]);
      used = overhead;
    }
    parts.at(-1)!.push(entry);
    used += bytes;
  }
  const result: File[] = [];
  const date = new Date().toISOString().slice(0, 10);
  for (const [i, part] of parts.entries()) {
    const batch = [manifest, ...part];
    if (parts.length > 1) batch.unshift(partInfo(i + 1, parts.length));
    const blob = await buildZipStoreBlob(batch, (done, count) =>
      onProgress?.(`Часть ${i + 1}/${parts.length} · упаковка ${done}/${count}`));
    const suffix = parts.length > 1 ? '-' + setId.slice(0, 8) + '-' + (i + 1) + '-of-' + parts.length : '';
    result.push(new File([blob], 'gem-music-backup-' + date + suffix + '.zip', { type: 'application/zip' }));
  }
  return result;
}

function isAudioFileName(name: string): boolean {
  return /\.(mp3|m4a|mp4|wav|flac|aac|ogg|webm)$/i.test(name);
}

async function mergeManifestPlaylists(
  manifest: PlaylistsBackupManifest,
  storage: IStoragePort,
  idMap: Map<string, string>,
  summary: RestoreSummary
): Promise<void> {
  const [currentTracks, currentPlaylists] = await Promise.all([
    storage.listTracks(),
    storage.listPlaylists(),
  ]);

  const trackBySha = new Map<string, LocalTrack | null>();
  const trackById = new Map<string, LocalTrack>();
  const trackByFileName = new Map<string, LocalTrack | null>();
  for (const t of currentTracks) {
    trackById.set(t.id, t);
    if (t.sha256) trackBySha.set(t.sha256, trackBySha.has(t.sha256) ? null : t);
    const name = t.fileName.toLowerCase();
    trackByFileName.set(name, trackByFileName.has(name) ? null : t);
  }

  const manifestTrackById = new Map(manifest.tracks.map((t) => [t.id, t]));
  const existingById = new Map(currentPlaylists.map((p) => [p.id, p]));

  for (const bpl of manifest.playlists) {
    const resolvedTrackIds: string[] = [];
    const seen = new Set<string>();

    for (const oldId of bpl.trackIds) {
      const meta = manifestTrackById.get(oldId)!;
      const sameId = trackById.get(oldId);
      let id = idMap.get(oldId);
      if (!id && meta.sha256) {
        id = sameId?.sha256 === meta.sha256 ? oldId : trackBySha.get(meta.sha256)?.id;
      } else if (!id && meta.isDownloaded !== false) {
        id = sameId?.fileName === meta.fileName ? oldId : trackByFileName.get(meta.fileName.toLowerCase())?.id;
      }
      if (!id || !trackById.has(id) || seen.has(id)) {
        summary.missingLinks++;
        summary.issues.push('«' + bpl.name + '» — не удалось связать «' + meta.title + '» (' + oldId + ')');
        continue;
      }
      seen.add(id);
      resolvedTrackIds.push(id);
    }

    if (bpl.trackIds.length && !resolvedTrackIds.length) continue;
    const existing = existingById.get(bpl.id);

    if (existing) {
      const mergedIds = [...existing.trackIds];
      const mergedSet = new Set(mergedIds);
      for (const tid of resolvedTrackIds) {
        if (!mergedSet.has(tid)) {
          mergedSet.add(tid);
          mergedIds.push(tid);
        }
      }
      await storage.upsertPlaylist({ ...existing, trackIds: mergedIds });
      summary.restoredPlaylists++;
    } else {
      const newPl: Playlist = {
        id: bpl.id || (crypto.randomUUID ? crypto.randomUUID() : `pl-${Date.now()}-${Math.random()}`),
        name: bpl.name || 'Восстановленный плейлист',
        trackIds: resolvedTrackIds,
        createdAt: bpl.createdAt,
        isSystem: bpl.isSystem,
      };
      await storage.upsertPlaylist(newPl);
      summary.restoredPlaylists++;
    }
  }

}

/**
 * Восстановление медиатеки из:
 * - полного ZIP-бэкапа (`gem-music-backup-*.zip`),
 * - файла `playlists-backup.json`,
 * - и/или набора аудиофайлов из «Файлы» iOS.
 * Все треки автоматически проверяются на дубли по SHA-256.
 */
export async function restoreFromBackupFiles(
  files: File[],
  storage: IStoragePort,
  onProgress?: (stage: string) => void,
  confirmSpace?: (space: RestoreSpace) => boolean
): Promise<RestoreSummary> {
  const summary: RestoreSummary = {
    restoredTracks: 0,
    skippedDuplicates: 0,
    restoredPlaylists: 0,
    failedFiles: 0,
    missingLinks: 0,
    stoppedForSpace: false,
    cancelled: false,
    issues: [],
  };

  if (files.length === 0) return summary;

  try {
    return await restoreFiles(files, storage, summary, onProgress, confirmSpace);
  } catch (error) {
    if (!(error instanceof Error && error.name === 'QuotaExceededError')) throw error;
    summary.stoppedForSpace = true;
    summary.issues.push('Не хватило места. Уже сохранено треков — ' + summary.restoredTracks +
      ', плейлистов — ' + summary.restoredPlaylists +
      '. Освободите место и снова выберите весь комплект. Сохранённые треки будут учтены.');
    return summary;
  }
}

async function restoreFiles(
  files: File[], storage: IStoragePort, summary: RestoreSummary,
  onProgress?: (stage: string) => void, confirmSpace?: (space: RestoreSpace) => boolean
): Promise<RestoreSummary> {

  const manifests: PlaylistsBackupManifest[] = [];
  const idMap = new Map<string, string>();
  const looseAudioFiles: File[] = [];

  // Проверяем весь комплект до первой записи в библиотеку.
  const archives = await openBackupArchives(files.filter((file) => /\.zip$/i.test(file.name)));
  for (const file of files) {
    if (/\.json$/i.test(file.name)) {
      if (file.size > MAX_MANIFEST) throw new Error('Слишком большой JSON');
      manifests.push(parseManifestJson(await file.text()));
    } else if (isAudioFileName(file.name) || file.type.startsWith('audio/')) {
      looseAudioFiles.push(file);
    }
  }
  const current = await storage.listTracks();
  const byId = new Map(current.map(t => [t.id, t]));
  const manifestIds = new Map<string, BackupTrackEntry>();
  for (const manifest of [...manifests, ...archives.flatMap(a => a.manifest ? [a.manifest] : [])]) {
    for (const track of manifest.tracks) {
      if (track.remoteSourceId === 'muzonov' && track.remoteDownloadUrl) {
        track.sourceTrackId = await muzonovId(track.remoteDownloadUrl);
      }
      const previous = manifestIds.get(track.id);
      if (previous && (previous.sha256 !== track.sha256 || previous.sourceTrackId !== track.sourceTrackId)) {
        throw new Error('Выбраны разные версии одного трека. Восстановите копии по очереди.');
      }
      manifestIds.set(track.id, track);
    }
  }

  if (confirmSpace) {
    const hashes = new Set(current.filter(isDownloaded).map(t => t.sha256).filter(Boolean));
    let required = looseAudioFiles.reduce((total, file) => total + file.size, 0);
    for (const { entries, manifest, prefix } of archives) {
      if (!manifest) {
        for (const entry of entries) if (isAudioFileName(entry.name)) required += entry.uncompressedSize;
        continue;
      }
      const sizes = new Map(entries.map(e => [e.name, e.uncompressedSize]));
      for (const t of manifest.tracks) {
        if (t.isDownloaded === false) continue;
        if (!t.sha256 || !hashes.has(t.sha256)) required += t.sizeBytes;
        if (t.sha256) hashes.add(t.sha256);
        if (t.archiveCoverPath && (!t.sha256 || byId.get(t.id)?.sha256 !== t.sha256)) {
          required += sizes.get(t.archiveCoverPath) ?? sizes.get(prefix + t.archiveCoverPath) ?? 0;
        }
      }
    }
    const { usageBytes, quotaBytes, opfsSupported } = await storage.getQuotaInfo();
    if (required && opfsSupported === false) {
      throw new Error('Браузер не поддерживает хранение аудио (OPFS). Откройте приложение в Safari на iPhone.');
    }
    const available = quotaBytes ? Math.max(0, quotaBytes - usageBytes) : null;
    if (!confirmSpace({ required, available })) {
      summary.cancelled = true;
      return summary;
    }
  }
  onProgress?.('Проверка существующих хэшей...');
  if (await storage.ensureTrackHashes()) {
    for (const track of await storage.listTracks()) byId.set(track.id, track);
  }

  for (const { entries, manifest: zipManifest, prefix } of archives) {
    const entryByPath = new Map(entries.map((e) => [e.name, e]));
    if (zipManifest) {
      manifests.push(zipManifest);
      for (let i = 0; i < zipManifest.tracks.length; i++) {
        const meta = zipManifest.tracks[i];
        onProgress?.(`Восстановление ${i + 1}/${zipManifest.tracks.length}: ${meta.title}`);

        const audioPath = meta.archiveAudioPath
          ? entryByPath.has(meta.archiveAudioPath)
            ? meta.archiveAudioPath
            : entryByPath.has(`${prefix}${meta.archiveAudioPath}`)
              ? `${prefix}${meta.archiveAudioPath}`
              : undefined
          : undefined;

        if (meta.isDownloaded === false) continue;
        if (!audioPath) {
          summary.failedFiles++;
          summary.issues.push(meta.title + ' — нет файла в ZIP');
          continue;
        }

        try {
          const audioEntry = entryByPath.get(audioPath)!;
          const audioBlob = await audioEntry.getBlob(meta.mimeType || guessMimeFromName(meta.fileName));
          const sha256 = await computeBlobSha256(audioBlob);
          if (!sha256 || !audioBlob.size || meta.sizeBytes !== audioBlob.size || (meta.sha256 && sha256 !== meta.sha256)) {
            throw new Error('Размер или SHA-256 не совпадает с манифестом');
          }

          let coverBlob: Blob | null = null;
          if (meta.archiveCoverPath) {
            const cEntry =
              entryByPath.get(meta.archiveCoverPath) ||
              entryByPath.get(`${prefix}${meta.archiveCoverPath}`);
            if (!cEntry) throw new Error('Нет обложки из манифеста');
            coverBlob = await cEntry.getBlob('image/jpeg');
          }

          // Preserve card identity, even if two entries share the exact audio bytes.
          const shared = await storage.findTrackBySha256(sha256);
          const conflict = byId.get(meta.id);
          const newId = conflict && conflict.sha256 !== sha256 &&
            !(meta.sourceTrackId && conflict.sourceTrackId === meta.sourceTrackId && !isDownloaded(conflict))
            ? 'rst-' + await computeBlobSha256(new Blob([meta.id, sha256])) : meta.id;
          const same = byId.get(newId);
          if (same && same.sha256 !== sha256 && (isDownloaded(same) || !meta.sourceTrackId ||
              same.sourceTrackId !== meta.sourceTrackId)) throw new Error('Конфликт идентификатора трека');

          let intact = shared?.id === newId;
          if (!intact && shared && same?.sha256 === sha256) {
            try {
              const file = await storage.getTrackPlayableFile(same);
              intact = file.size === meta.sizeBytes && await computeBlobSha256(file) === sha256;
            } catch { /* Restore this card from the validated copy. */ }
          }
          if (intact && same && (!coverBlob || (await storage.getTrackCoverBlob(same))?.size)) {
            idMap.set(meta.id, same.id);
            summary.skippedDuplicates++;
            continue;
          }

          const saved = await storage.saveAudioFile(
            audioBlob,
            {
              id: newId,
              ...portableMetadata(meta),
              sha256,
              title: meta.title,
              artist: meta.artist,
              album: meta.album,
              fileName: meta.fileName,
              mimeType: meta.mimeType || guessMimeFromName(meta.fileName),
              durationSec: meta.durationSec,
            },
            coverBlob,
            { shareWith: shared ?? undefined, repair: same }
          );
          byId.set(saved.id, saved);
          idMap.set(meta.id, saved.id);
          summary.restoredTracks++;
        } catch (err) {
          if (err instanceof Error && err.name === 'QuotaExceededError') throw err;
          summary.failedFiles++;
          summary.issues.push(meta.title + ' — ' + String(err));
          diagLog.log('ERROR', `Ошибка восстановления "${meta.title}": ${String(err)}`);
        }
      }
    }

    // Архив с манифестом восстанавливаем только по описи.
    const extraAudio = zipManifest ? [] : entries.filter((e) => isAudioFileName(e.name));
    for (let i = 0; i < extraAudio.length; i++) {
      const entry = extraAudio[i];
      const baseName = entry.name.split('/').pop() || entry.name;
      onProgress?.(`Импорт из ZIP ${i + 1}/${extraAudio.length}: ${baseName}`);
      try {
        const mime = guessMimeFromName(baseName);
        const blob = await entry.getBlob(mime);
        const sha256 = await computeBlobSha256(blob);
        if (sha256 && (await storage.findTrackBySha256(sha256))) {
          summary.skippedDuplicates++;
          continue;
        }
        const { artist, title } = parseArtistTitle(baseName);
        await storage.saveAudioFile(blob, {
          id: crypto.randomUUID ? crypto.randomUUID() : `zip-${Date.now()}-${Math.random()}`,
          sha256,
          title,
          artist,
          album: 'Бэкап',
          fileName: baseName,
          mimeType: mime,
          durationSec: 0,
        });
        summary.restoredTracks++;
      } catch (err) {
        if (err instanceof Error && err.name === 'QuotaExceededError') throw err;
        summary.failedFiles++;
        summary.issues.push(baseName + ' — ' + String(err));
        diagLog.log('ERROR', `Ошибка чтения "${baseName}" из ZIP: ${String(err)}`);
      }
    }
  }

  // Если вместе с playlists-backup.json выбрали отдельные аудиофайлы — обогащаем их метаданными из манифеста
  const manifestBySha = new Map<string, BackupTrackEntry>();
  const manifestByName = new Map<string, BackupTrackEntry>();
  for (const m of manifests) {
    for (const t of m.tracks) {
      if (t.sha256) manifestBySha.set(t.sha256, t);
      if (t.fileName) manifestByName.set(t.fileName.toLowerCase(), t);
    }
  }

  for (let i = 0; i < looseAudioFiles.length; i++) {
    const file = looseAudioFiles[i];
    onProgress?.(`Импорт файла ${i + 1}/${looseAudioFiles.length}: ${file.name}`);
    try {
      const sha256 = await computeBlobSha256(file);
      const matchedMeta =
        (sha256 ? manifestBySha.get(sha256) : undefined) || manifestByName.get(file.name.toLowerCase());
      if (matchedMeta?.sha256 && matchedMeta.sha256 !== sha256) throw new Error('Не совпадает SHA-256');

      if (sha256) {
        const existing = await storage.findTrackBySha256(sha256);
        if (existing) {
          if (matchedMeta) idMap.set(matchedMeta.id, existing.id);
          summary.skippedDuplicates++;
          continue;
        }
      }

      const fallback = parseArtistTitle(file.name);
      const saved = await storage.saveAudioFile(file, {
        id: crypto.randomUUID ? crypto.randomUUID() : `rst-${Date.now()}-${Math.random()}`,
        ...(matchedMeta && portableMetadata(matchedMeta)),
        sha256,
        title: matchedMeta?.title || fallback.title,
        artist: matchedMeta?.artist || fallback.artist,
        album: matchedMeta?.album || 'Импорт',
        fileName: matchedMeta?.fileName || file.name,
        mimeType: file.type || matchedMeta?.mimeType || guessMimeFromName(file.name),
        durationSec: matchedMeta?.durationSec || 0,
      });
      if (matchedMeta) idMap.set(matchedMeta.id, saved.id);
      summary.restoredTracks++;
    } catch (err) {
      if (err instanceof Error && err.name === 'QuotaExceededError') throw err;
      summary.failedFiles++;
      summary.issues.push(file.name + ' — ' + String(err));
      diagLog.log('ERROR', `Ошибка импорта "${file.name}": ${String(err)}`);
    }
  }

  // Облачные треки не имеют файлов и SHA-256. Связываем их с плейлистами по исходному ID.
  const bySource = new Map((await storage.listTracks()).map((track) => [track.sourceTrackId, track]));
  for (const manifest of manifests) {
    for (const meta of manifest.tracks) {
      if (meta.isDownloaded !== false || idMap.has(meta.id)) continue;
      const candidate = remoteCandidate(meta);
      if (!candidate) {
        summary.failedFiles++;
          summary.issues.push(meta.title + ' — не удалось определить онлайн-источник');
        continue;
      }
      try {
        const existing = bySource.get(candidate.id);
        const saved = existing || await storage.saveRemoteTrack(candidate, meta.addedAt);
        idMap.set(meta.id, saved.id);
        if (existing) {
          summary.skippedDuplicates++;
        } else {
          bySource.set(candidate.id, saved);
          summary.restoredTracks++;
          if (meta.lyricsPlain || meta.lyricsSynced) await storage.saveTrackLyrics(saved.id, meta);
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'QuotaExceededError') throw err;
        summary.failedFiles++;
        summary.issues.push(meta.title + ' — ' + String(err));
        diagLog.log('ERROR', `Ошибка восстановления "${meta.title}": ${String(err)}`);
      }
    }
    onProgress?.('Восстановление плейлистов...');
    await mergeManifestPlaylists(manifest, storage, idMap, summary);
  }

  diagLog.log(
    'BACKUP',
    `Восстановление завершено: треков +${summary.restoredTracks}, дублей пропущено ${summary.skippedDuplicates}, плейлистов ${summary.restoredPlaylists}`
  );
  return summary;
}
