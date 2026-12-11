import Dexie, { type EntityTable } from 'dexie';
import type { IStoragePort } from '../../core/ports/IStoragePort';
import type { LocalTrack, Playlist, StorageQuotaInfo } from '../../core/types';
import { diagLog } from '../../core/logger';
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
    const list = await this.db.tracks.orderBy('addedAt').reverse().toArray();
    return list;
  }

  async saveAudioFile(
    file: File | Blob,
    meta: Omit<LocalTrack, 'opfsPath' | 'sizeBytes' | 'addedAt'>,
    coverBlob?: Blob | null
  ): Promise<LocalTrack> {
    const ext = meta.fileName.includes('.') ? meta.fileName.slice(meta.fileName.lastIndexOf('.')) : '.mp3';
    const opfsFileName = `${meta.id}${ext}`;
    const startMs = performance.now();

    const sizeBytes = await this.callWorker({
      type: 'write',
      dirName: AUDIO_DIR,
      fileName: opfsFileName,
      blob: file,
    });

    let coverOpfsPath: string | undefined;
    if (coverBlob && coverBlob.size > 0) {
      const coverName = `${meta.id}.jpg`;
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

    const record: LocalTrack = {
      ...meta,
      opfsPath: opfsFileName,
      coverOpfsPath,
      sizeBytes,
      addedAt: Date.now(),
    };

    await this.db.tracks.put(record);
    const elapsed = (performance.now() - startMs).toFixed(0);
    diagLog.log('OPFS', `Сохранён "${record.artist} — ${record.title}" (${(sizeBytes / 1048576).toFixed(2)} MB) за ${elapsed} мс`);
    return record;
  }

  async getTrackPlayableFile(track: LocalTrack): Promise<File> {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(AUDIO_DIR, { create: false });
    const handle = await dir.getFileHandle(track.opfsPath, { create: false });
    const rawFile = await handle.getFile();

    if (!rawFile.type && track.mimeType) {
      return new File([rawFile], track.fileName, { type: track.mimeType });
    }
    return rawFile;
  }

  async getTrackCoverUrl(track: LocalTrack): Promise<string | null> {
    if (!track.coverOpfsPath) return null;
    const cached = this.coverUrlCache.get(track.id);
    if (cached) return cached;

    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(COVERS_DIR, { create: false });
      const handle = await dir.getFileHandle(track.coverOpfsPath, { create: false });
      const rawFile = await handle.getFile();
      const typed = rawFile.type ? rawFile : new File([rawFile], track.coverOpfsPath, { type: 'image/jpeg' });
      const url = URL.createObjectURL(typed);
      this.coverUrlCache.set(track.id, url);
      return url;
    } catch {
      return null;
    }
  }

  async deleteTrack(trackId: string): Promise<void> {
    const track = await this.db.tracks.get(trackId);
    if (track) {
      await this.callWorker({ type: 'delete', dirName: AUDIO_DIR, fileName: track.opfsPath });
      if (track.coverOpfsPath) {
        await this.callWorker({ type: 'delete', dirName: COVERS_DIR, fileName: track.coverOpfsPath });
      }
      const cachedCover = this.coverUrlCache.get(trackId);
      if (cachedCover) {
        URL.revokeObjectURL(cachedCover);
        this.coverUrlCache.delete(trackId);
      }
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
