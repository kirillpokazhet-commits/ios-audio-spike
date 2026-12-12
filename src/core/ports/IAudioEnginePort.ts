import type { LocalTrack, PlayerStateSnapshot, RepeatMode, TransitionMode } from '../types';

export type PlayerStateListener = (state: PlayerStateSnapshot) => void;
export type ResolveRemoteStreamUrl = (track: LocalTrack) => string | Promise<string>;

export interface IAudioEnginePort {
  setQueue(tracks: LocalTrack[], startIndex?: number): void;
  playNext(track: LocalTrack): void;
  addToQueueEnd(track: LocalTrack): void;
  getQueue(): LocalTrack[];
  syncTrackMetadata(track: LocalTrack): void;
  removeFromQueue(index: number): void;
  moveUpcoming(from: number, to: number): boolean;
  setTransitionMode(mode: TransitionMode): void;
  setAudioSessionEnabled(enabled: boolean): void;
  setShuffle(enabled: boolean): void;
  cycleRepeat(): void;
  setRepeat(mode: RepeatMode): void;
  playIndex(index: number, reason?: string): Promise<void>;
  playTracks(tracks: LocalTrack[], startIndex?: number, shuffle?: boolean): Promise<void>;
  togglePlayPause(): Promise<void>;
  next(reason?: string): Promise<void>;
  previous(reason?: string): Promise<void>;
  seekTo(seconds: number): void;
  stop(): void;
  getState(): PlayerStateSnapshot;
  subscribe(listener: PlayerStateListener): () => void;
}
