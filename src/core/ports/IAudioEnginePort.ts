import type { LocalTrack, PlayerStateSnapshot, TransitionMode } from '../types';

export type PlayerStateListener = (state: PlayerStateSnapshot) => void;

/**
 * Порт аудио-движка (Hexagonal Architecture).
 * В PWA реализуется через единый HTML5 <audio> + AudioSession + MediaSession.
 * При переходе на Native (Capacitor) заменяется на нативный AVQueuePlayer плагин.
 */
export interface IAudioEnginePort {
  setQueue(tracks: LocalTrack[]): void;
  setTransitionMode(mode: TransitionMode): void;
  setAudioSessionEnabled(enabled: boolean): void;
  playIndex(index: number): Promise<void>;
  togglePlayPause(): Promise<void>;
  next(reason?: string): Promise<void>;
  previous(reason?: string): Promise<void>;
  seekTo(seconds: number): void;
  stop(): void;
  getState(): PlayerStateSnapshot;
  subscribe(listener: PlayerStateListener): () => void;
}
