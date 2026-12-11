export interface LocalTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  opfsPath: string;
  addedAt: number;
  isSynthetic?: boolean;
}

export interface StorageQuotaInfo {
  usageBytes: number;
  quotaBytes: number;
  persisted: boolean;
  opfsSupported: boolean;
}

export type TransitionMode = 'pre-end' | 'ended';

export type PlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

export interface PlayerStateSnapshot {
  status: PlaybackStatus;
  currentIndex: number;
  currentTrack: LocalTrack | null;
  currentTime: number;
  duration: number;
  transitionMode: TransitionMode;
  audioSessionEnabled: boolean;
  queueLength: number;
  errorMessage: string | null;
}

export interface DiagnosticLogEntry {
  ts: number;
  timeStr: string;
  visibility: DocumentVisibilityState;
  category: 'AUDIO' | 'OPFS' | 'MEDIA_SESSION' | 'SYSTEM' | 'ERROR';
  message: string;
}
