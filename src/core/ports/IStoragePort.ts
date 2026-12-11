import type { LocalTrack, Playlist, StorageQuotaInfo } from '../types';

export interface IStoragePort {
  init(): Promise<StorageQuotaInfo>;
  getQuotaInfo(): Promise<StorageQuotaInfo>;

  // Tracks
  listTracks(): Promise<LocalTrack[]>;
  saveAudioFile(
    file: File | Blob,
    meta: Omit<LocalTrack, 'opfsPath' | 'sizeBytes' | 'addedAt'>,
    coverBlob?: Blob | null
  ): Promise<LocalTrack>;
  getTrackPlayableFile(track: LocalTrack): Promise<File>;
  getTrackCoverUrl(track: LocalTrack): Promise<string | null>;
  deleteTrack(trackId: string): Promise<void>;
  clearAll(): Promise<void>;

  // Playlists
  listPlaylists(): Promise<Playlist[]>;
  createPlaylist(name: string): Promise<Playlist>;
  deletePlaylist(playlistId: string): Promise<void>;
  toggleTrackInPlaylist(playlistId: string, trackId: string): Promise<Playlist | null>;
}
