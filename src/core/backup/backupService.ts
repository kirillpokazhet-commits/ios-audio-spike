import type { IStoragePort } from '../ports/IStoragePort';
import { isDownloaded, type LocalTrack, type Playlist } from '../types';
import { remoteCandidate } from '../sources/remoteTrack';
import { computeBlobSha256 } from '../hash';
import { diagLog } from '../logger';
import { buildZipStoreBlob, readZipEntries, type ZipWriteEntry } from './zipUtil';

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
  const [tracks, playlists] = await Promise.all([storage.listTracks(), storage.listPlaylists()]);
  const manifest = buildManifest(tracks, playlists);
  const jsonText = JSON.stringify(manifest, null, 2);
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
export async function exportFullLibraryBackup(
  storage: IStoragePort,
  onProgress?: (stage: string) => void
): Promise<{ outcome: ShareOutcome; tracksCount: number; sizeBytes: number }> {
  onProgress?.('Подготовка хэшей SHA-256...');
  await storage.ensureTrackHashes();

  const [tracks, playlists] = await Promise.all([storage.listTracks(), storage.listPlaylists()]);
  if (tracks.length === 0 && playlists.length === 0) {
    throw new Error('Медиатека пуста — нечего сохранять в бэкап');
  }

  const zipEntries: ZipWriteEntry[] = [];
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
      zipEntries.push({ name: audioPath, data: audioFile, modifiedAt: t.addedAt });
    } catch (err) {
      diagLog.log('ERROR', `Бэкап: не удалось прочитать аудио "${t.title}": ${String(err)}`);
      continue;
    }

    const coverBlob = await storage.getTrackCoverBlob(t);
    if (coverBlob && coverBlob.size > 0) {
      coverPath = `covers/${t.id}.jpg`;
      zipEntries.push({ name: coverPath, data: coverBlob, modifiedAt: t.addedAt });
    }

    archivePathMap.set(t.id, { audio: audioPath, cover: coverPath });
  }

  const manifest = buildManifest(tracks, playlists, archivePathMap);
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
  zipEntries.unshift({
    name: 'playlists-backup.json',
    data: manifestBytes,
    modifiedAt: Date.now(),
  });

  onProgress?.('Упаковка ZIP-архива...');
  const zipBlob = await buildZipStoreBlob(zipEntries, (done, total) => {
    onProgress?.(`Упаковка ZIP ${done}/${total}...`);
  });

  const dateTag = new Date().toISOString().slice(0, 10);
  const zipFile = new File([zipBlob], `gem-music-backup-${dateTag}.zip`, {
    type: 'application/zip',
    lastModified: Date.now(),
  });

  onProgress?.('Открытие «Файлы» iOS...');
  const outcome = await shareOrDownloadFile(zipFile, zipFile.name);
  if (outcome !== 'cancelled') {
    diagLog.log(
      'BACKUP',
      `Полный бэкап "${zipFile.name}" (${tracks.length} треков, ${(zipFile.size / 1048576).toFixed(1)} MB, ${outcome})`
    );
  }
  return { outcome, tracksCount: tracks.length, sizeBytes: zipFile.size };
}

function isAudioFileName(name: string): boolean {
  return /\.(mp3|m4a|mp4|wav|flac|aac|ogg|webm)$/i.test(name);
}

function parseManifestJson(rawText: string): PlaylistsBackupManifest | null {
  try {
    const parsed = JSON.parse(rawText) as Partial<PlaylistsBackupManifest>;
    if (parsed && Array.isArray(parsed.playlists) && Array.isArray(parsed.tracks)) {
      return parsed as PlaylistsBackupManifest;
    }
  } catch {
    // ignore invalid json
  }
  return null;
}

async function mergeManifestPlaylists(
  manifest: PlaylistsBackupManifest,
  storage: IStoragePort,
  idMap: Map<string, string>
): Promise<number> {
  const [currentTracks, currentPlaylists] = await Promise.all([
    storage.listTracks(),
    storage.listPlaylists(),
  ]);

  const trackBySha = new Map<string, LocalTrack>();
  const trackById = new Map<string, LocalTrack>();
  const trackByFileName = new Map<string, LocalTrack>();
  for (const t of currentTracks) {
    trackById.set(t.id, t);
    if (t.sha256) trackBySha.set(t.sha256, t);
    trackByFileName.set(t.fileName.toLowerCase(), t);
  }

  const manifestTrackById = new Map(manifest.tracks.map((t) => [t.id, t]));
  const existingById = new Map(currentPlaylists.map((p) => [p.id, p]));
  const existingByName = new Map(currentPlaylists.map((p) => [p.name.trim().toLowerCase(), p]));

  let restoredCount = 0;

  for (const bpl of manifest.playlists) {
    const resolvedTrackIds: string[] = [];
    const seen = new Set<string>();

    const pushIfValid = (localId: string | undefined) => {
      if (localId && trackById.has(localId) && !seen.has(localId)) {
        seen.add(localId);
        resolvedTrackIds.push(localId);
      }
    };

    for (const oldId of bpl.trackIds || []) {
      const mapped = idMap.get(oldId);
      if (mapped) {
        pushIfValid(mapped);
        continue;
      }
      if (trackById.has(oldId)) {
        pushIfValid(oldId);
        continue;
      }
      const mTrack = manifestTrackById.get(oldId);
      if (mTrack?.sha256 && trackBySha.has(mTrack.sha256)) {
        pushIfValid(trackBySha.get(mTrack.sha256)!.id);
        continue;
      }
      if (mTrack?.fileName && trackByFileName.has(mTrack.fileName.toLowerCase())) {
        pushIfValid(trackByFileName.get(mTrack.fileName.toLowerCase())!.id);
      }
    }

    // Дополнительный проход по trackSha256s на случай если trackIds были неполными
    for (const sha of bpl.trackSha256s || []) {
      const match = trackBySha.get(sha);
      if (match) pushIfValid(match.id);
    }

    const existing =
      existingById.get(bpl.id) ||
      (!bpl.isSystem ? existingByName.get(bpl.name.trim().toLowerCase()) : undefined);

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
      restoredCount++;
    } else {
      const newPl: Playlist = {
        id: bpl.id || (crypto.randomUUID ? crypto.randomUUID() : `pl-${Date.now()}-${Math.random()}`),
        name: bpl.name || 'Восстановленный плейлист',
        trackIds: resolvedTrackIds,
        createdAt: bpl.createdAt || Date.now(),
        isSystem: bpl.isSystem,
      };
      await storage.upsertPlaylist(newPl);
      restoredCount++;
    }
  }

  return restoredCount;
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
  onProgress?: (stage: string) => void
): Promise<RestoreSummary> {
  const summary: RestoreSummary = {
    restoredTracks: 0,
    skippedDuplicates: 0,
    restoredPlaylists: 0,
    failedFiles: 0,
  };

  if (files.length === 0) return summary;

  onProgress?.('Проверка существующих хэшей...');
  await storage.ensureTrackHashes();

  const manifests: PlaylistsBackupManifest[] = [];
  const idMap = new Map<string, string>();
  const looseAudioFiles: File[] = [];

  for (const file of files) {
    const lower = file.name.toLowerCase();

    if (lower.endsWith('.zip')) {
      onProgress?.(`Чтение архива ${file.name}...`);
      try {
        const entries = await readZipEntries(file);
        const entryByPath = new Map(entries.map((e) => [e.name, e]));

        // Ищем playlists-backup.json (в корне или во вложенной папке)
        const manifestEntry = entries.find(
          (e) => e.name === 'playlists-backup.json' || e.name.endsWith('/playlists-backup.json')
        );
        let zipManifest: PlaylistsBackupManifest | null = null;
        if (manifestEntry) {
          zipManifest = parseManifestJson(await manifestEntry.getText());
          if (zipManifest) manifests.push(zipManifest);
        }

        const handledAudioPaths = new Set<string>();

        if (zipManifest) {
          const prefix = manifestEntry && manifestEntry.name.includes('/')
            ? manifestEntry.name.slice(0, manifestEntry.name.lastIndexOf('/') + 1)
            : '';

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

            if (!audioPath) continue;
            handledAudioPaths.add(audioPath);

            try {
              const audioEntry = entryByPath.get(audioPath)!;
              const audioBlob = await audioEntry.getBlob(meta.mimeType || guessMimeFromName(meta.fileName));
              const sha256 = (await computeBlobSha256(audioBlob)) || meta.sha256;

              if (sha256) {
                const existing = await storage.findTrackBySha256(sha256);
                if (existing) {
                  idMap.set(meta.id, existing.id);
                  summary.skippedDuplicates++;
                  continue;
                }
              }

              let coverBlob: Blob | null = null;
              if (meta.archiveCoverPath) {
                const cEntry =
                  entryByPath.get(meta.archiveCoverPath) ||
                  entryByPath.get(`${prefix}${meta.archiveCoverPath}`);
                if (cEntry) {
                  coverBlob = await cEntry.getBlob('image/jpeg');
                }
              }

              const newId = crypto.randomUUID ? crypto.randomUUID() : `rst-${Date.now()}-${Math.random()}`;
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
                coverBlob
              );
              idMap.set(meta.id, saved.id);
              summary.restoredTracks++;
            } catch (err) {
              summary.failedFiles++;
              diagLog.log('ERROR', `Ошибка восстановления "${meta.title}": ${String(err)}`);
            }
          }
        }

        // Импортируем оставшиеся аудиофайлы в ZIP, если они не были упомянуты в манифесте
        const extraAudio = entries.filter((e) => !handledAudioPaths.has(e.name) && isAudioFileName(e.name));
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
            summary.failedFiles++;
            diagLog.log('ERROR', `Ошибка чтения "${baseName}" из ZIP: ${String(err)}`);
          }
        }
      } catch (err) {
        summary.failedFiles++;
        diagLog.log('ERROR', `Не удалось открыть ZIP "${file.name}": ${String(err)}`);
      }
      continue;
    }

    if (lower.endsWith('.json')) {
      onProgress?.(`Чтение ${file.name}...`);
      const parsed = parseManifestJson(await file.text());
      if (parsed) {
        manifests.push(parsed);
      } else {
        summary.failedFiles++;
      }
      continue;
    }

    if (isAudioFileName(file.name) || file.type.startsWith('audio/')) {
      looseAudioFiles.push(file);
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
      summary.failedFiles++;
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
        continue;
      }
      try {
        const existing = bySource.get(candidate.id);
        const saved = existing || await storage.saveRemoteTrack(candidate);
        idMap.set(meta.id, saved.id);
        if (existing) {
          summary.skippedDuplicates++;
        } else {
          bySource.set(candidate.id, saved);
          summary.restoredTracks++;
          if (meta.lyricsPlain || meta.lyricsSynced) await storage.saveTrackLyrics(saved.id, meta);
        }
      } catch (err) {
        summary.failedFiles++;
        diagLog.log('ERROR', `Ошибка восстановления "${meta.title}": ${String(err)}`);
      }
    }
    onProgress?.('Восстановление плейлистов...');
    summary.restoredPlaylists += await mergeManifestPlaylists(manifest, storage, idMap);
  }

  diagLog.log(
    'BACKUP',
    `Восстановление завершено: треков +${summary.restoredTracks}, дублей пропущено ${summary.skippedDuplicates}, плейлистов ${summary.restoredPlaylists}`
  );
  return summary;
}
