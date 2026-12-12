import { ArtworkCache } from './ArtworkCache';
import { readPlaylist, readTrack } from '../../core/libraryRecords';
import { muzonovId } from '../../../relay/muzonov-id.js';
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

type StoredFiles = Pick<LocalTrack, 'opfsPath' | 'coverOpfsPath'>;
type PendingDelete = StoredFiles & { id: string; pendingWrite?: StoredFiles; started?: number };

class MusicDatabase extends Dexie {
  pendingDeletes!: EntityTable<PendingDelete, 'id'>;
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
    this.version(4).stores({ pendingDeletes: 'id' });
    this.tracks.hook('reading', (track) => {
      if (track) track.isDownloaded = isDownloaded(track);
      return track;
    });
  }
}

export class OpfsStorageAdapter implements IStoragePort {
  private db = new MusicDatabase();
  private worker?: Worker;
  private pending = new Map<string, {
    resolve: (val: number) => void; reject: (err: Error) => void; timer: number;
  }>();
  readonly covers = new ArtworkCache(96);

  private startWorker(): Worker {
    const worker = new OpfsWorker();
    worker.onmessage = ({ data }) => {
      const waiter = this.pending.get(data.id);
      if (!waiter) return;
      this.pending.delete(data.id);
      window.clearTimeout(waiter.timer);
      if (data.ok) waiter.resolve(data.sizeBytes ?? 0);
      else waiter.reject(Object.assign(new Error(data.error), { name: data.name }));
    };
    worker.onerror = worker.onmessageerror = () => this.failWorker(worker, 'Сбой записи в хранилище');
    return worker;
  }

  private failWorker(worker: Worker, message: string): void {
    if (this.worker !== worker) return;
    worker.terminate();
    this.worker = undefined;
    for (const task of this.pending.values()) {
      window.clearTimeout(task.timer);
      task.reject(new Error(message));
    }
    this.pending.clear();
  }

  private async callWorker(payload: Record<string, unknown>): Promise<number> {
    const worker = this.worker ??= this.startWorker();
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => this.failWorker(worker, 'Хранилище не отвечает. Повторите операцию.'), 120000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        worker.postMessage({ ...payload, id });
      } catch (error) {
        window.clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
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

    // Older Relay builds used a shared URL prefix as ID. Preserve each local ID and its playlist links.
    const old = await this.db.tracks.where('sourceTrackId').startsWith('muzonov:').toArray();
    for (const track of old) {
      if (!track.remoteDownloadUrl || /^muzonov:[0-9a-f]{64}$/.test(track.sourceTrackId ?? '')) continue;
      const sourceTrackId = await muzonovId(track.remoteDownloadUrl).catch(() => null);
      if (sourceTrackId) await this.db.tracks.update(track.id, { sourceTrackId });
    }
    await this.retryDeletes().catch((err) => diagLog.log('ERROR', String(err)));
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

  librarySnapshot() {
    return this.db.transaction('r', this.db.tracks, this.db.playlists, async () => ({
      tracks: await this.listTracks(),
      playlists: await this.listPlaylists(),
    }));
  }

  async listTracks(issues?: string[]): Promise<LocalTrack[]> {
    return (await this.db.tracks.toArray()).map(t => readTrack(t, issues))
      .filter((t): t is LocalTrack => !!t).sort((a, b) => b.addedAt - a.addedAt);
  }

  async saveRemoteTrack(candidate: ExternalTrackCandidate, addedAt = Date.now()): Promise<LocalTrack> {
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
        addedAt,
      };
      await this.db.tracks.add(track);
      return track;
    });
  }

  async attachDownloadedFileToTrack(
    trackId: string, audioBlob: Blob, fileName: string, mimeType: string, coverBlob?: Blob | null
  ): Promise<LocalTrack> {
    const sha256 = await computeBlobSha256(audioBlob);
    return this.commitFiles(audioBlob, fileName, coverBlob, async (files) => {
      const track = await this.db.tracks.get(trackId);
      if (!track) throw new Error('Трек удалён из медиатеки');
      if (isDownloaded(track)) throw new Error('Трек уже скачан');
      const updated = { ...track, ...files, fileName, mimeType, sha256, isDownloaded: true };
      await this.db.tracks.put(updated);
      return updated;
    });
  }

  async removeDownload(trackId: string): Promise<LocalTrack> {
    const { updated, job } = await this.db.transaction('rw', this.db.tracks, this.db.pendingDeletes, async () => {
      const track = await this.db.tracks.get(trackId);
      if (!track || !isDownloaded(track) || !remoteCandidate(track)) {
        throw new Error('У трека нет источника для повторного скачивания');
      }
      const updated = {
        ...track, isDownloaded: false, opfsPath: '', sizeBytes: 0, fileName: '', mimeType: '',
        sha256: undefined, coverOpfsPath: undefined,
      };
      await this.db.tracks.put(updated);
      return { updated, job: await this.scheduleDelete(track) };
    });
    this.covers.delete(trackId);
    await this.finishDelete(job);
    return updated;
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
    const matches = await this.db.tracks.where('sha256').equals(sha256).toArray();
    for (const track of matches) {
      try {
        const file = await this.getTrackPlayableFile(track);
        if (file.size === track.sizeBytes && await computeBlobSha256(file) === sha256) return track;
      } catch (error) {
        if (!(error instanceof Error && error.name === 'NotFoundError')) throw error;
      }
    }
    return null;
  }

  async saveAudioFile(
    file: File | Blob,
    meta: Omit<LocalTrack, 'opfsPath' | 'sizeBytes' | 'addedAt'> & { addedAt?: number },
    coverBlob?: Blob | null,
    restore?: { shareWith?: LocalTrack; repair?: LocalTrack }
  ): Promise<LocalTrack> {
    if (!restore && meta.sourceTrackId) {
      // При восстановлении ZIP у старых файлов может совпадать ID источника, но отличаться SHA-256.
      const track = await this.db.tracks.where('sourceTrackId').equals(meta.sourceTrackId)
        .and((item) => !isDownloaded(item)).first();
      if (track) return this.attachDownloadedFileToTrack(track.id, file, meta.fileName, meta.mimeType, coverBlob);
    }
    const sha256 = meta.sha256 ?? (await computeBlobSha256(file));
    const broken = restore ? restore.repair :
      sha256 ? await this.db.tracks.where('sha256').equals(sha256).first() : undefined;
    if (!restore && sha256 && broken) {
      const existing = await this.findTrackBySha256(sha256);
      if (existing) {
        diagLog.log('OPFS', `Дубль по SHA-256 пропущен: "${meta.artist} — ${meta.title}" (уже есть "${existing.title}")`);
        return existing;
      }
    }

    let job: PendingDelete | undefined;
    const saved = await this.commitFiles(file, meta.fileName, coverBlob, async (files) => {
      if (broken) {
        const current = await this.db.tracks.get(broken.id);
        if (!current || current.opfsPath !== broken.opfsPath) throw new Error('Трек изменился. Повторите импорт');
        const track = { ...current, ...files, sha256, isDownloaded: true, fileName: meta.fileName,
          mimeType: meta.mimeType, coverOpfsPath: files.coverOpfsPath ?? current.coverOpfsPath };
        await this.db.tracks.put(track);
        job = await this.scheduleDelete({ opfsPath: current.opfsPath,
          coverOpfsPath: files.coverOpfsPath ? current.coverOpfsPath : undefined });
        return track;
      }
      if (!restore && sha256 && await this.db.tracks.where('sha256').equals(sha256).count()) {
        throw new Error('Этот файл уже импортирован в другом окне');
      }
      const record = { ...meta, ...files, isDownloaded: true, sha256, addedAt: meta.addedAt ?? Date.now() };
      await this.db.tracks.add(record);
      return record;
    }, restore?.shareWith, !!restore);
    if (job) {
      this.covers.delete(saved.id);
      await this.finishDelete(job);
    }
    diagLog.log('OPFS', 'Сохранён трек «' + saved.title + '»');
    return saved;
  }

  // Rollback intents live in the v4 cleanup table so existing libraries need no schema upgrade.
  // Only newly allocated paths belong to the intent. A shared file is never a rollback target.
  private async commitFiles(
    file: Blob, fileName: string, cover: Blob | null | undefined,
    commit: (files: StoredFiles & { sizeBytes: number }) => Promise<LocalTrack>,
    shared?: LocalTrack, requireCover = false
  ): Promise<LocalTrack> {
    if (!file.size) throw new Error('Пустой аудиофайл');
    if (!navigator.storage?.getDirectory) throw new Error('Браузер не поддерживает хранение аудио (OPFS).');
    const id = crypto.randomUUID();
    const ext = fileName.match(/\.[a-z0-9]{2,5}$/i)?.[0] || '.mp3';
    const paths = { opfsPath: shared ? '' : id + ext, coverOpfsPath: cover?.size ? id + '.jpg' : undefined };
    const intent = { id: 'write-' + id, opfsPath: '', pendingWrite: paths, started: Date.now() };
    const run = async () => {
      await this.db.pendingDeletes.add(intent);
      let coverOpfsPath = paths.coverOpfsPath;
      try {
        if (!shared) {
          const size = await this.callWorker({ type: 'write', dirName: AUDIO_DIR, fileName: paths.opfsPath, blob: file });
          if (size !== file.size) throw new Error('Аудиофайл записан не полностью');
        }
        if (coverOpfsPath) {
          try {
            await this.callWorker({ type: 'write', dirName: COVERS_DIR, fileName: coverOpfsPath, blob: cover });
          } catch (error) {
            if (requireCover || !(error instanceof Error && error.name === 'QuotaExceededError')) throw error;
            await this.deleteFiles({ opfsPath: '', coverOpfsPath });
            coverOpfsPath = undefined;
            diagLog.log('OPFS', 'Не хватило места для обложки');
          }
        }
        return await this.db.transaction('rw', this.db.tracks, this.db.pendingDeletes, async () => {
          if (!(await this.db.pendingDeletes.get(intent.id))?.pendingWrite) throw new Error('Запись прервана. Повторите операцию.');
          if (shared && (await this.db.tracks.get(shared.id))?.opfsPath !== shared.opfsPath) {
            throw new Error('Исходный трек изменился. Повторите восстановление.');
          }
          const track = await commit({ opfsPath: shared?.opfsPath ?? paths.opfsPath, coverOpfsPath, sizeBytes: file.size });
          await this.db.pendingDeletes.delete(intent.id);
          return track;
        });
      } catch (error) {
        await this.finishDelete({ id: intent.id, ...paths });
        throw error;
      }
    };
    return navigator.locks ? navigator.locks.request(intent.id, run) : run();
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
    return this.covers.get(track.id, () => this.getTrackCoverBlob(track));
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

  private async scheduleDelete({ opfsPath, coverOpfsPath }: StoredFiles): Promise<PendingDelete> {
    // Restored cards may reference one audio file. Delete it only after its last reference.
    if (opfsPath && await this.db.tracks.filter(t => t.opfsPath === opfsPath).first()) opfsPath = '';
    const job = { id: crypto.randomUUID(), opfsPath, coverOpfsPath };
    await this.db.pendingDeletes.add(job);
    return job;
  }

  private async finishDelete(job: PendingDelete): Promise<void> {
    try {
      await this.deleteFiles(job);
      await this.db.pendingDeletes.delete(job.id);
    } catch (err) {
      diagLog.log('ERROR', 'Очистка файла отложена: ' + String(err));
    }
  }

  private async retryDeletes(): Promise<void> {
    for (const job of await this.db.pendingDeletes.toArray()) {
      if (!job.pendingWrite) {
        await this.finishDelete(job);
        continue;
      }
      const recover = async () => {
        // Re-read after acquiring the lock. A different tab may already have committed.
        const queued = await this.db.transaction('rw', this.db.pendingDeletes, this.db.tracks, async () => {
          const current = await this.db.pendingDeletes.get(job.id);
          if (!current?.pendingWrite) return;
          const { opfsPath, coverOpfsPath } = current.pendingWrite;
          if (await this.db.tracks.filter(t => !!opfsPath && t.opfsPath === opfsPath ||
              !!coverOpfsPath && t.coverOpfsPath === coverOpfsPath).first()) return;
          const cleanup = { id: job.id, opfsPath, coverOpfsPath };
          await this.db.pendingDeletes.put(cleanup);
          return cleanup;
        });
        if (queued) await this.finishDelete(queued);
      };
      if (navigator.locks) {
        await navigator.locks.request(job.id, { ifAvailable: true }, async lock => { if (lock) await recover(); });
      } else if (Date.now() - (job.started ?? 0) > 600000) await recover();
    }
  }

  async deleteTrack(trackId: string): Promise<void> {
    const job = await this.db.transaction('rw', this.db.tracks, this.db.playlists, this.db.pendingDeletes, async () => {
      const track = await this.db.tracks.get(trackId);
      if (!track) return;
      await this.db.tracks.delete(trackId);
      await this.db.playlists.filter((pl) => Array.isArray(pl.trackIds) && pl.trackIds.includes(trackId)).modify((pl) => {
        pl.trackIds = pl.trackIds.filter((id) => id !== trackId);
      });
      if (track.opfsPath || track.coverOpfsPath) return this.scheduleDelete(track);
    });
    this.covers.delete(trackId);
    if (job) await this.finishDelete(job);
  }

  async clearAll(): Promise<void> {
    await this.db.transaction('rw', this.db.tracks, this.db.playlists, this.db.pendingDeletes, async () => {
      const tracks = await this.db.tracks.toArray();
      await this.db.tracks.clear();
      for (const track of tracks) {
        if (track.opfsPath || track.coverOpfsPath) await this.scheduleDelete(track);
      }
      await this.db.playlists.toCollection().modify({ trackIds: [] });
    });
    this.covers.clear();
    await this.retryDeletes();
  }

  async checkIntegrity(progress: (status: string) => void): Promise<string[]> {
    await this.retryDeletes();
    const issues: string[] = [];
    const tracks = await this.listTracks(issues);
    const ids = new Set(tracks.map((track) => track.id));
    const paths = new Set<string>();
    for (const [index, track] of tracks.entries()) {
      progress('Проверка ' + (index + 1) + '/' + tracks.length);
      if (!isDownloaded(track)) {
        if (!remoteCandidate(track)) issues.push(track.title + ' — нет источника');
        continue;
      }
      paths.add(AUDIO_DIR + '/' + track.opfsPath);
      if (track.coverOpfsPath) {
        paths.add(COVERS_DIR + '/' + track.coverOpfsPath);
        if (!(await this.getTrackCoverBlob(track))?.size) issues.push(track.title + ' — нет обложки');
      }
      try {
        const file = await this.getTrackPlayableFile(track);
        if (!file.size || file.size !== track.sizeBytes || (track.sha256 && await computeBlobSha256(file) !== track.sha256)) {
          issues.push(track.title + ' — повреждён файл');
        } else if (!track.sha256) {
          issues.push(track.title + ' — нет исходной контрольной суммы');
        }
      } catch {
        issues.push(track.title + ' — файл недоступен');
      }
    }
    for (const pl of await this.listPlaylists(issues)) {
      if (pl.trackIds.some((id) => !ids.has(id))) issues.push(pl.name + ' — отсутствуют треки');
    }
    const root = await navigator.storage.getDirectory();
    for (const name of [AUDIO_DIR, COVERS_DIR]) {
      try {
        const dir = await root.getDirectoryHandle(name);
        for await (const key of dir.keys()) {
          if (!paths.has(name + '/' + key)) issues.push('Файл без записи: ' + name + '/' + key);
        }
      } catch (error) {
        if (!(error instanceof Error && error.name === 'NotFoundError')) throw error;
      }
    }
    return issues;
  }

  async listPlaylists(issues?: string[]): Promise<Playlist[]> {
    return (await this.db.playlists.toArray()).map(pl => readPlaylist(pl, issues))
      .filter((pl): pl is Playlist => !!pl).sort((a, b) => a.createdAt - b.createdAt);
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
    return this.db.transaction('rw', this.db.playlists, this.db.tracks, async () => {
      const pl = await this.db.playlists.get(playlistId);
      if (!pl || !await this.db.tracks.get(trackId)) return null;
      pl.trackIds = pl.trackIds.includes(trackId)
        ? pl.trackIds.filter((id) => id !== trackId)
        : [trackId, ...pl.trackIds];
      await this.db.playlists.put(pl);
      return pl;
    });
  }
}
