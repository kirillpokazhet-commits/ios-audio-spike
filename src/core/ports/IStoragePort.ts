import type { ExternalTrackCandidate, LocalTrack, Playlist, StorageQuotaInfo } from '../types';

export interface IStoragePort {
  init(): Promise<StorageQuotaInfo>;
  getQuotaInfo(): Promise<StorageQuotaInfo>;

  // Tracks
  listTracks(issues?: string[]): Promise<LocalTrack[]>;
  saveRemoteTrack(candidate: ExternalTrackCandidate, addedAt?: number): Promise<LocalTrack>;
  attachDownloadedFileToTrack(
    trackId: string, audioBlob: Blob, fileName: string, mimeType: string, coverBlob?: Blob | null
  ): Promise<LocalTrack>;
  removeDownload(trackId: string): Promise<LocalTrack>;
  updateTrackMeta(trackId: string, patch: { title?: string; artist?: string; album?: string }): Promise<void>;
  saveTrackLyrics(trackId: string, lyrics: Pick<LocalTrack, 'lyricsPlain' | 'lyricsSynced'>): Promise<void>;
  findTrackBySha256(sha256: string): Promise<LocalTrack | null>;
  saveAudioFile(
    file: File | Blob,
    meta: Omit<LocalTrack, 'opfsPath' | 'sizeBytes' | 'addedAt'> & { addedAt?: number },
    coverBlob?: Blob | null,
    restore?: { shareWith?: LocalTrack; repair?: LocalTrack }
  ): Promise<LocalTrack>;
  getTrackPlayableFile(track: LocalTrack): Promise<File>;
  getTrackCoverUrl(track: LocalTrack): Promise<string | null>;
  getTrackCoverBlob(track: LocalTrack): Promise<Blob | null>;
  ensureTrackHashes(): Promise<number>;
  deleteTrack(trackId: string): Promise<void>;
  clearAll(): Promise<void>;

  // Playlists
  listPlaylists(issues?: string[]): Promise<Playlist[]>;
  createPlaylist(name: string): Promise<Playlist>;
  renamePlaylist(playlistId: string, newName: string): Promise<void>;
  upsertPlaylist(playlist: Playlist): Promise<Playlist>;
  deletePlaylist(playlistId: string): Promise<void>;
  toggleTrackInPlaylist(playlistId: string, trackId: string): Promise<Playlist | null>;
}
