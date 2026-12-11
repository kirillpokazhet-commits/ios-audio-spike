import type { LocalTrack, Playlist, StorageQuotaInfo } from '../types';

export interface IStoragePort {
  init(): Promise<StorageQuotaInfo>;
  getQuotaInfo(): Promise<StorageQuotaInfo>;

  // Tracks
  listTracks(): Promise<LocalTrack[]>;
  findTrackBySha256(sha256: string): Promise<LocalTrack | null>;
  saveAudioFile(
    file: File | Blob,
    meta: Omit<LocalTrack, 'opfsPath' | 'sizeBytes' | 'addedAt'>,
    coverBlob?: Blob | null
  ): Promise<LocalTrack>;
  getTrackPlayableFile(track: LocalTrack): Promise<File>;
  getTrackCoverUrl(track: LocalTrack): Promise<string | null>;
  getTrackCoverBlob(track: LocalTrack): Promise<Blob | null>;
  ensureTrackHashes(): Promise<number>;
  deleteTrack(trackId: string): Promise<void>;
  clearAll(): Promise<void>;

  // Playlists
  listPlaylists(): Promise<Playlist[]>;
  createPlaylist(name: string): Promise<Playlist>;
  renamePlaylist(playlistId: string, newName: string): Promise<void>;
  upsertPlaylist(playlist: Playlist): Promise<Playlist>;
  deletePlaylist(playlistId: string): Promise<void>;
  toggleTrackInPlaylist(playlistId: string, trackId: string): Promise<Playlist | null>;
}
