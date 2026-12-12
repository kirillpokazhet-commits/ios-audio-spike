export interface LocalTrack {
  id: string;
  sourceTrackId?: string;
  isDownloaded?: boolean;
  remoteSourceId?: string;
  remoteDownloadUrl?: string;
  remoteCoverUrl?: string;
  sha256?: string;
  title: string;
  artist: string;
  album: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  opfsPath: string;
  coverOpfsPath?: string;
  lyricsPlain?: string;
  lyricsSynced?: string;
  addedAt: number;
}

// У треков, добавленных до появления стриминга, нет флага isDownloaded.
export function isDownloaded(track: Pick<LocalTrack, 'isDownloaded' | 'opfsPath'>): boolean {
  return track.isDownloaded !== false && Boolean(track.opfsPath);
}

export interface Playlist {
  id: string;
  name: string;
  trackIds: string[];
  createdAt: number;
  isSystem?: boolean;
}

export interface ExternalTrackCandidate {
  id: string;
  sourceId: string;
  sourceName: string;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  coverUrl: string;
  downloadUrl: string;
}

export interface StorageQuotaInfo {
  usageBytes: number;
  quotaBytes: number;
  persisted: boolean;
  opfsSupported: boolean;
}

export type TransitionMode = 'pre-end' | 'ended';
export type RepeatMode = 'off' | 'all' | 'one';
export type PlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

export interface PlayerStateSnapshot {
  status: PlaybackStatus;
  currentIndex: number;
  currentTrack: LocalTrack | null;
  currentTime: number;
  duration: number;
  transitionMode: TransitionMode;
  audioSessionEnabled: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  queueLength: number;
  errorMessage: string | null;
}

export interface DiagnosticLogEntry {
  ts: number;
  timeStr: string;
  visibility: DocumentVisibilityState;
  category: 'AUDIO' | 'OPFS' | 'MEDIA_SESSION' | 'SEARCH' | 'BACKUP' | 'SYSTEM' | 'ERROR';
  message: string;
}
