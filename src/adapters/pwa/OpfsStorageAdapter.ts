import Dexie, { type EntityTable } from 'dexie';
import type { IStoragePort } from '../../core/ports/IStoragePort';
import type { LocalTrack, StorageQuotaInfo } from '../../core/types';
import { diagLog } from '../../core/logger';
import OpfsWorker from './opfs.worker?worker';

const AUDIO_DIR = 'audio';

class SpikeDatabase extends Dexie {
  tracks!: EntityTable<LocalTrack, 'id'>;

  constructor() {
    super('ios_offline_music_spike_db');
    this.version(1).stores({
      tracks: 'id, addedAt, title, artist',
    });
  }
}

export class OpfsStorageAdapter implements IStoragePort {
  private db = new SpikeDatabase();
  private worker: Worker;
  private pending = new Map<string, { resolve: (val: number) => void; reject: (err: Error) => void }>();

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

    const info = await this.getQuotaInfo();
    diagLog.log(
      'OPFS',
      `Инициализация: OPFS=${info.opfsSupported}, persisted=${persisted}, usage=${(info.usageBytes / 1048576).toFixed(1)} MB / quota=${(info.quotaBytes / 1073741824).toFixed(2)} GB`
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
        // Ignore estimate error
      }
    }

    if (navigator.storage?.persisted) {
      try {
        persisted = await navigator.storage.persisted();
      } catch {
        // Ignore
      }
    }

    return { usageBytes, quotaBytes, persisted, opfsSupported };
  }

  async listTracks(): Promise<LocalTrack[]> {
    return this.db.tracks.orderBy('addedAt').toArray();
  }

  async saveAudioFile(
    file: File | Blob,
    meta: Omit<LocalTrack, 'opfsPath' | 'sizeBytes' | 'addedAt'>
  ): Promise<LocalTrack> {
    const ext = meta.fileName.includes('.') ? meta.fileName.slice(meta.fileName.lastIndexOf('.')) : '.audio';
    const opfsFileName = `${meta.id}${ext}`;
    const startMs = performance.now();

    const sizeBytes = await this.callWorker({
      type: 'write',
      dirName: AUDIO_DIR,
      fileName: opfsFileName,
      blob: file,
    });

    const record: LocalTrack = {
      ...meta,
      opfsPath: opfsFileName,
      sizeBytes,
      addedAt: Date.now(),
    };

    await this.db.tracks.put(record);
    const elapsed = (performance.now() - startMs).toFixed(0);
    diagLog.log(
      'OPFS',
      `Записан "${record.title}" (${(sizeBytes / 1048576).toFixed(2)} MB, ${record.mimeType}) за ${elapsed} мс`
    );
    return record;
  }

  async getTrackPlayableFile(track: LocalTrack): Promise<File> {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(AUDIO_DIR, { create: false });
    const handle = await dir.getFileHandle(track.opfsPath, { create: false });
    const rawFile = await handle.getFile();

    // На iOS WebKit handle.getFile() часто возвращает пустой MIME-тип, что ломает декодер для blob: URL.
    // Оборачиваем ленивый File с явным MIME-типом без копирования байтов в RAM.
    if (!rawFile.type && track.mimeType) {
      return new File([rawFile], track.fileName, { type: track.mimeType });
    }
    return rawFile;
  }

  async deleteTrack(trackId: string): Promise<void> {
    const track = await this.db.tracks.get(trackId);
    if (track) {
      await this.callWorker({ type: 'delete', dirName: AUDIO_DIR, fileName: track.opfsPath });
      await this.db.tracks.delete(trackId);
      diagLog.log('OPFS', `Удалён "${track.title}"`);
    }
  }

  async clearAll(): Promise<void> {
    await this.callWorker({ type: 'clear', dirName: AUDIO_DIR });
    await this.db.tracks.clear();
    diagLog.log('OPFS', 'Хранилище OPFS и база IndexedDB полностью очищены');
  }
}
