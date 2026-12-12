import Dexie, { type EntityTable } from 'dexie';
import type { IStoragePort } from '../../core/ports/IStoragePort';
import { isDownloaded, type ExternalTrackCandidate, type LocalTrack, type Playlist, type StorageQuotaInfo } from '../../core/types';
import { remoteCandidate, sourceFields } from '../../core/sources/remoteTrack';
import { diagLog } from '../../core/logger';
import { computeBlobSha256 } from '../../core/hash';
import OpfsWorker from './opfs.worker?worker';

const AUDIO_DIR = 'audio';
const COVERS_DIR = 'covers';
const FAVORITES_ID = 'sys-favorites';

class MusicDatabase extends Dexie {
  tracks!: EntityTable<LocalTrack, 'id'>;
  playlists!: EntityTable<Playlist, 'id'>;

  constructor() {
    super('ios_offline_music_spike_db');
    this.version(1).stores({
      tracks: 'id, addedAt, title, artist',
    });
    this.version(2).stores({
      tracks: 'id, sourceTrackId, addedAt, title, artist',
      playlists: 'id, createdAt, name',
    });
    this.version(3).stores({
      tracks: 'id, sourceTrackId, sha256, addedAt, title, artist',
      playlists: 'id, createdAt, name',
    });
    this.tracks.hook('reading', (track) => {
      if (track) track.isDownloaded = isDownloaded(track);
      return track;
    });
  }
}

export class OpfsStorageAdapter implements IStoragePort {
  private db = new MusicDatabase();
  private worker: Worker;
  private pending = new Map<string, { resolve: (val: number) => void; reject: (err: Error) => void }>();
  private coverUrlCache = new Map<string, string>();

  constructor() {
    this.worker = new OpfsWorker();
    this.worker.onmessage = (e: MessageEvent<{ id: string; ok: boolean; sizeBytes?: number; error?: string }>) => {
      const { id, ok, sizeBytes, error } = e.data;
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);
      if (ok) {
        waiter.resolve(sizeBytes ?? 0);
      } else {
        waiter.reject(new Error(error ?? 'OPFS worker error'));
      }
    };
  }

  private callWorker(payload: Record<string, unknown>): Promise<number> {
    const id = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...payload, id });
    });
  }

  async init(): Promise<StorageQuotaInfo> {
    let persisted = false;
    if (navigator.storage?.persist) {
      try {
        persisted = await navigator.storage.persisted();
        if (!persisted) {
          persisted = await navigator.storage.persist();
        }
      } catch (err) {
        diagLog.log('OPFS', `persist() ошибка: ${String(err)}`);
      }
    }

    // Создаём системный плейлист «Избранное» по умолчанию
    const fav = await this.db.playlists.get(FAVORITES_ID);
    if (!fav) {
      await this.db.playlists.put({
        id: FAVORITES_ID,
        name: 'Избранное',
        trackIds: [],
        createdAt: 0,
        isSystem: true,
      });
    }

    const info = await this.getQuotaInfo();
    diagLog.log(
      'OPFS',
      `Инициализация: OPFS=${info.opfsSupported}, persisted=${persisted}, usage=${(info.usageBytes / 1048576).toFixed(1)} MB`
    );
    return { ...info, persisted };
  }

  async getQuotaInfo(): Promise<StorageQuotaInfo> {
    const opfsSupported = Boolean(navigator.storage && typeof navigator.storage.getDirectory === 'function');
    let usageBytes = 0;
    let quotaBytes = 0;
    let persisted = false;

    if (navigator.storage?.estimate) {
      try {
        const est = await navigator.storage.estimate();
        usageBytes = est.usage ?? 0;
        quotaBytes = est.quota ?? 0;
      } catch {
        // ignore
      }
    }

    if (navigator.storage?.persisted) {
      try {
        persisted = await navigator.storage.persisted();
      } catch {
        // ignore
      }
    }

    return { usageBytes, quotaBytes, persisted, opfsSupported };
  }

  async listTracks(): Promise<LocalTrack[]> {
    return this.db.tracks.orderBy('addedAt').reverse().toArray();
  }

  async saveRemoteTrack(candidate: ExternalTrackCandidate): Promise<LocalTrack> {
    if (!candidate.id || !candidate.sourceId || !candidate.downloadUrl) throw new Error('Нет ссылки на трек');
    return this.db.transaction('rw', this.db.tracks, async () => {
      const existing = await this.db.tracks.where('sourceTrackId').equals(candidate.id).first();
      if (existing) return existing;
      const track: LocalTrack = {
        id: crypto.randomUUID(),
        ...sourceFields(candidate),
        title: candidate.title,
        artist: candidate.artist,
        album: candidate.album,
        durationSec: candidate.durationSec,
        isDownloaded: false,
        opfsPath: '',
        sizeBytes: 0,
        fileName: '',
        mimeType: '',
        addedAt: Date.now(),
      };
      await this.db.tracks.add(track);
      return track;
    });
  }

  async attachDownloadedFileToTrack(
    trackId: string, audioBlob: Blob, fileName: string, mimeType: string, coverBlob?: Blob | null
  ): Promise<LocalTrack> {
    const sha256 = await computeBlobSha256(audioBlob);
    const files = await this.writeFiles(crypto.randomUUID(), audioBlob, fileName, coverBlob);
    try {
      // Читаем заново после записи OPFS, чтобы сохранить правки и тексты, полученные во время загрузки.
      return await this.db.transaction('rw', this.db.tracks, async () => {
        const track = await this.db.tracks.get(trackId);
        if (!track) throw new Error('Трек удалён из медиатеки');
        if (isDownloaded(track)) throw new Error('Трек уже скачан');
        const updated = { ...track, ...files, fileName, mimeType, sha256, isDownloaded: true };
        await this.db.tracks.put(updated);
        return updated;
      });
    } catch (error) {
      await this.deleteFiles(files);
      throw error;
    }
  }

  async removeDownload(trackId: string): Promise<LocalTrack> {
    const track = await this.db.tracks.get(trackId);
    if (!track || !isDownloaded(track) || !remoteCandidate(track)) {
      throw new Error('У трека нет источника для повторного скачивания');
    }
    const changes = {
      isDownloaded: false, opfsPath: '', sizeBytes: 0, fileName: '', mimeType: '',
      sha256: undefined, coverOpfsPath: undefined,
    };
    if (!await this.db.tracks.update(trackId, changes)) throw new Error('Трек не найден');
    await this.deleteFiles(track);
    this.releaseCover(trackId);
    return { ...track, ...changes };
  }

  async updateTrackMeta(trackId: string, patch: { title?: string; artist?: string; album?: string }): Promise<void> {
    const changes: Partial<LocalTrack> = {};
    if (patch.title !== undefined) changes.title = patch.title.trim();
    if (patch.artist !== undefined) changes.artist = patch.artist.trim();
    if (patch.album !== undefined) changes.album = patch.album.trim();
    if (changes.title === '' || changes.artist === '') throw new Error('Укажите название и исполнителя');
    if (!await this.db.tracks.update(trackId, changes)) throw new Error('Трек не найден');
  }

  async saveTrackLyrics(trackId: string, lyrics: Pick<LocalTrack, 'lyricsPlain' | 'lyricsSynced'>): Promise<void> {
    const { lyricsPlain, lyricsSynced } = lyrics;
    if (!await this.db.tracks.update(trackId, { lyricsPlain, lyricsSynced })) throw new Error('Трек не найден');
  }

  async findTrackBySha256(sha256: string): Promise<LocalTrack | null> {
    if (!sha256) return null;
    const found = await this.db.tracks.where('sha256').equals(sha256).first();
    return found ?? null;
  }

  async saveAudioFile(
    file: File | Blob,
    meta: Omit<LocalTrack, 'opfsPath' | 'sizeBytes' | 'addedAt'>,
    coverBlob?: Blob | null
  ): Promise<LocalTrack> {
    if (meta.sourceTrackId) {
      // При восстановлении ZIP у старых файлов может совпадать ID источника, но отличаться SHA-256.
      const track = await this.db.tracks.where('sourceTrackId').equals(meta.sourceTrackId)
        .and((item) => !isDownloaded(item)).first();
      if (track) return this.attachDownloadedFileToTrack(track.id, file, meta.fileName, meta.mimeType, coverBlob);
    }
    const sha256 = meta.sha256 ?? (await computeBlobSha256(file));
    if (sha256) {
      const existing = await this.findTrackBySha256(sha256);
      if (existing) {
        diagLog.log('OPFS', `Дубль по SHA-256 пропущен: "${meta.artist} — ${meta.title}" (уже есть "${existing.title}")`);
        return existing;
      }
    }

    const startMs = performance.now();
    const files = await this.writeFiles(meta.id, file, meta.fileName, coverBlob);
    const record: LocalTrack = { ...meta, ...files, isDownloaded: true, sha256, addedAt: Date.now() };
    try {
      await this.db.tracks.add(record);
    } catch (error) {
      await this.deleteFiles(files);
      throw error;
    }
    const elapsed = (performance.now() - startMs).toFixed(0);
    diagLog.log('OPFS', `Сохранён "${record.artist} — ${record.title}" (${(files.sizeBytes / 1048576).toFixed(2)} MB) за ${elapsed} мс`);
    return record;
  }

  private async writeFiles(id: string, file: Blob, fileName: string, coverBlob?: Blob | null) {
    if (!file.size) throw new Error('Пустой аудиофайл');
    const ext = fileName.match(/\.[a-z0-9]{2,5}$/i)?.[0] || '.mp3';
    const opfsPath = `${id}${ext}`;
    let sizeBytes: number;
    try {
      sizeBytes = await this.callWorker({ type: 'write', dirName: AUDIO_DIR, fileName: opfsPath, blob: file });
      if (sizeBytes !== file.size) throw new Error('Аудиофайл записан не полностью');
    } catch (error) {
      await this.deleteFiles({ opfsPath });
      throw error;
    }

    let coverOpfsPath: string | undefined;
    if (coverBlob && coverBlob.size > 0) {
      const coverName = `${id}.jpg`;
      try {
        await this.callWorker({
          type: 'write',
          dirName: COVERS_DIR,
          fileName: coverName,
          blob: coverBlob,
        });
        coverOpfsPath = coverName;
      } catch {
        // Обложка опциональна
      }
    }

    return { opfsPath, coverOpfsPath, sizeBytes };
  }

  async getTrackPlayableFile(track: LocalTrack): Promise<File> {
    if (!isDownloaded(track)) throw new Error('Сначала скачайте трек');
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(AUDIO_DIR, { create: false });
    const handle = await dir.getFileHandle(track.opfsPath, { create: false });
    const rawFile = await handle.getFile();

    if (!rawFile.type && track.mimeType) {
      return new File([rawFile], track.fileName, { type: track.mimeType });
    }
    return rawFile;
  }

  async getTrackCoverBlob(track: LocalTrack): Promise<Blob | null> {
    if (!track.coverOpfsPath) return null;
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(COVERS_DIR, { create: false });
      const handle = await dir.getFileHandle(track.coverOpfsPath, { create: false });
      const rawFile = await handle.getFile();
      return rawFile.type ? rawFile : new File([rawFile], track.coverOpfsPath, { type: 'image/jpeg' });
    } catch {
      return null;
    }
  }

  async getTrackCoverUrl(track: LocalTrack): Promise<string | null> {
    if (!isDownloaded(track)) return track.remoteCoverUrl || null;
    if (!track.coverOpfsPath) return null;
    const cached = this.coverUrlCache.get(track.id);
    if (cached) return cached;

    const typed = await this.getTrackCoverBlob(track);
    if (!typed) return null;
    const url = URL.createObjectURL(typed);
    this.coverUrlCache.set(track.id, url);
    return url;
  }

  async ensureTrackHashes(): Promise<number> {
    const all = await this.db.tracks.toArray();
    let updated = 0;
    for (const track of all) {
      if (track.sha256 || !isDownloaded(track)) continue;
      try {
        const file = await this.getTrackPlayableFile(track);
        const sha256 = await computeBlobSha256(file);
        if (sha256) {
          updated += await this.db.tracks.where('id').equals(track.id)
            .and((current) => current.opfsPath === track.opfsPath).modify({ sha256 });
        }
      } catch {
        // Файл отсутствует или недоступен — пропускаем
      }
    }
    if (updated > 0) {
      diagLog.log('OPFS', `Вычислен SHA-256 для ${updated} существующих треков`);
    }
    return updated;
  }

  private async deleteFiles(track: Pick<LocalTrack, 'opfsPath' | 'coverOpfsPath'>): Promise<void> {
    if (track.opfsPath) await this.callWorker({ type: 'delete', dirName: AUDIO_DIR, fileName: track.opfsPath });
    if (track.coverOpfsPath) await this.callWorker({ type: 'delete', dirName: COVERS_DIR, fileName: track.coverOpfsPath });
  }

  private releaseCover(trackId: string): void {
    const cached = this.coverUrlCache.get(trackId);
    if (cached) URL.revokeObjectURL(cached);
    this.coverUrlCache.delete(trackId);
  }

  async deleteTrack(trackId: string): Promise<void> {
    const track = await this.db.tracks.get(trackId);
    if (track) {
      await this.deleteFiles(track);
      this.releaseCover(trackId);
      await this.db.tracks.delete(trackId);

      // Удаляем ID трека из всех плейлистов
      const pls = await this.db.playlists.toArray();
      for (const pl of pls) {
        if (pl.trackIds.includes(trackId)) {
          pl.trackIds = pl.trackIds.filter((id) => id !== trackId);
          await this.db.playlists.put(pl);
        }
      }
      diagLog.log('OPFS', `Удалён "${track.title}"`);
    }
  }

  async clearAll(): Promise<void> {
    await this.callWorker({ type: 'clear', dirName: AUDIO_DIR });
    await this.callWorker({ type: 'clear', dirName: COVERS_DIR });
    for (const url of this.coverUrlCache.values()) {
      URL.revokeObjectURL(url);
    }
    this.coverUrlCache.clear();
    await this.db.tracks.clear();
    const pls = await this.db.playlists.toArray();
    for (const pl of pls) {
      pl.trackIds = [];
      await this.db.playlists.put(pl);
    }
    diagLog.log('OPFS', 'Все треки и обложки очищены');
  }

  async listPlaylists(): Promise<Playlist[]> {
    return this.db.playlists.orderBy('createdAt').toArray();
  }

  async saveCollectionPlaylist(slug: string, name: string, items: ExternalTrackCandidate[]): Promise<void> {
    // A stable ID keeps repeated saves independent of user-created playlists with the same name.
    const id = 'collection-' + slug;
    await this.db.transaction('rw', this.db.tracks, this.db.playlists, async () => {
      const playlist = await this.db.playlists.get(id) ?? { id, name, trackIds: [], createdAt: Date.now() };
      const trackIds = new Set<string>(playlist.trackIds);
      for (const item of items) trackIds.add((await this.saveRemoteTrack(item)).id);
      await this.db.playlists.put({ ...playlist, trackIds: [...trackIds] });
    });
  }

  async createPlaylist(name: string): Promise<Playlist> {
    const clean = name.trim();
    const pl: Playlist = {
      id: crypto.randomUUID ? crypto.randomUUID() : `pl-${Date.now()}`,
      name: clean || 'Новый плейлист',
      trackIds: [],
      createdAt: Date.now(),
    };
    await this.db.playlists.put(pl);
    return pl;
  }

  async renamePlaylist(playlistId: string, newName: string): Promise<void> {
    const name = newName.trim();
    if (!name || playlistId === FAVORITES_ID) return;
    await this.db.playlists.where('id').equals(playlistId).and((pl) => !pl.isSystem).modify({ name });
  }

  async upsertPlaylist(playlist: Playlist): Promise<Playlist> {
    await this.db.playlists.put(playlist);
    return playlist;
  }

  async deletePlaylist(playlistId: string): Promise<void> {
    if (playlistId === FAVORITES_ID) return;
    await this.db.playlists.delete(playlistId);
  }

  async toggleTrackInPlaylist(playlistId: string, trackId: string): Promise<Playlist | null> {
    const pl = await this.db.playlists.get(playlistId);
    if (!pl) return null;
    if (pl.trackIds.includes(trackId)) {
      pl.trackIds = pl.trackIds.filter((id) => id !== trackId);
    } else {
      pl.trackIds = [trackId, ...pl.trackIds];
    }
    await this.db.playlists.put(pl);
    return pl;
  }
}
