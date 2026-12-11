import type { LocalTrack, StorageQuotaInfo } from '../types';

/**
 * Порт локального хранилища (Hexagonal Architecture).
 * В PWA реализуется через OPFS + IndexedDB (Dexie).
 * При переходе на Native (Capacitor) заменяется на Capacitor Filesystem без изменения ядра и UI.
 */
export interface IStoragePort {
  init(): Promise<StorageQuotaInfo>;
  getQuotaInfo(): Promise<StorageQuotaInfo>;
  listTracks(): Promise<LocalTrack[]>;
  saveAudioFile(file: File | Blob, meta: Omit<LocalTrack, 'opfsPath' | 'sizeBytes' | 'addedAt'>): Promise<LocalTrack>;
  getTrackPlayableFile(track: LocalTrack): Promise<File>;
  deleteTrack(trackId: string): Promise<void>;
  clearAll(): Promise<void>;
}
