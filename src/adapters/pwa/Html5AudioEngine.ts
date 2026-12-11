import type { IAudioEnginePort, PlayerStateListener } from '../../core/ports/IAudioEnginePort';
import type { IStoragePort } from '../../core/ports/IStoragePort';
import type { LocalTrack, PlaybackStatus, PlayerStateSnapshot, TransitionMode } from '../../core/types';
import { diagLog } from '../../core/logger';
import { getOfflineArtworkUrl } from './artworkGenerator';

const PRE_END_THRESHOLD_SEC = 0.45;

interface NavigatorWithAudioSession extends Navigator {
  audioSession?: {
    type: 'auto' | 'playback' | 'transient' | 'transient-solo' | 'ambient' | 'play-and-record';
  };
}

export class Html5AudioEngine implements IAudioEnginePort {
  private storage: IStoragePort;
  private audio: HTMLAudioElement;
  private queue: LocalTrack[] = [];
  private currentIndex = -1;
  private status: PlaybackStatus = 'idle';
  private transitionMode: TransitionMode = 'pre-end';
  private audioSessionEnabled = true;
  private errorMessage: string | null = null;

  private currentObjectUrl: string | null = null;
  private preloadedNext: { index: number; trackId: string; objectUrl: string } | null = null;
  private isTransitioning = false;
  private lastPositionSyncTs = 0;

  private listeners = new Set<PlayerStateListener>();

  constructor(storage: IStoragePort) {
    this.storage = storage;
    this.audio = document.createElement('audio');
    this.audio.preload = 'auto';
    this.audio.setAttribute('playsinline', '');
    this.bindAudioEvents();
    this.bindMediaSessionHandlers();
    this.bindVisibilityLogging();
  }

  private applyAudioSession(): void {
    const nav = navigator as NavigatorWithAudioSession;
    if (!nav.audioSession) return;
    try {
      const targetType = this.audioSessionEnabled ? 'playback' : 'auto';
      if (nav.audioSession.type !== targetType) {
        nav.audioSession.type = targetType;
        diagLog.log('AUDIO', `navigator.audioSession.type = "${targetType}"`);
      }
    } catch (err) {
      diagLog.log('ERROR', `audioSession error: ${String(err)}`);
    }
  }

  private bindVisibilityLogging(): void {
    document.addEventListener('visibilitychange', () => {
      const playing = !this.audio.paused && !this.audio.ended;
      diagLog.log(
        'SYSTEM',
        `visibility=${document.visibilityState} | playing=${playing} | track=#${this.currentIndex + 1} @ ${this.audio.currentTime.toFixed(1)}s`
      );
    });
  }

  private bindAudioEvents(): void {
    this.audio.addEventListener('play', () => {
      this.status = 'playing';
      this.errorMessage = null;
      this.updateMediaPlaybackState('playing');
      this.syncPositionState(true);
      this.notify();
    });

    this.audio.addEventListener('pause', () => {
      if (this.isTransitioning) return;
      if (this.status !== 'idle') {
        this.status = 'paused';
        this.updateMediaPlaybackState('paused');
        this.syncPositionState(true);
        diagLog.log('AUDIO', `Пауза на ${this.audio.currentTime.toFixed(2)}s (track #${this.currentIndex + 1})`);
        this.notify();
      }
    });

    this.audio.addEventListener('loadedmetadata', () => {
      this.syncPositionState(true);
      this.notify();
    });

    this.audio.addEventListener('seeked', () => {
      this.syncPositionState(true);
      this.notify();
    });

    this.audio.addEventListener('ratechange', () => {
      this.syncPositionState(true);
    });

    this.audio.addEventListener('timeupdate', () => {
      this.syncPositionState(false);

      // Критический паттерн для iOS WebKit: переключение ДО события ended,
      // чтобы AVAudioSession не закрылась при заблокированном экране.
      if (
        this.transitionMode === 'pre-end' &&
        !this.isTransitioning &&
        !this.audio.paused &&
        Number.isFinite(this.audio.duration) &&
        this.audio.duration > 1.5
      ) {
        const remaining = this.audio.duration - this.audio.currentTime;
        if (remaining <= PRE_END_THRESHOLD_SEC && remaining >= 0) {
          diagLog.log(
            'AUDIO',
            `Pre-end триггер (осталось ${remaining.toFixed(3)}s) -> переход на следующий трек`
          );
          void this.next('pre-end-auto');
        }
      }

      this.notify();
    });

    this.audio.addEventListener('ended', () => {
      if (this.isTransitioning) return;
      diagLog.log('AUDIO', `Событие ended (track #${this.currentIndex + 1})`);
      void this.next('ended-auto');
    });

    this.audio.addEventListener('error', () => {
      const code = this.audio.error?.code ?? 'unknown';
      const msg = this.audio.error?.message || `HTMLMediaError code=${code}`;
      this.status = 'error';
      this.errorMessage = msg;
      diagLog.log('ERROR', `Audio element error: ${msg}`);
      this.notify();
    });
  }

  private bindMediaSessionHandlers(): void {
    if (!('mediaSession' in navigator)) return;

    const safeSet = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        // Ignore unsupported action
      }
    };

    safeSet('play', () => {
      diagLog.log('MEDIA_SESSION', 'Action: play');
      void this.togglePlayPause();
    });

    safeSet('pause', () => {
      diagLog.log('MEDIA_SESSION', 'Action: pause');
      this.audio.pause();
    });

    safeSet('previoustrack', () => {
      diagLog.log('MEDIA_SESSION', 'Action: previoustrack');
      void this.previous('lockscreen');
    });

    safeSet('nexttrack', () => {
      diagLog.log('MEDIA_SESSION', 'Action: nexttrack');
      void this.next('lockscreen');
    });

    safeSet('seekto', (details) => {
      if (typeof details.seekTime === 'number' && Number.isFinite(details.seekTime)) {
        diagLog.log('MEDIA_SESSION', `Action: seekto ${details.seekTime.toFixed(1)}s`);
        this.seekTo(details.seekTime);
      }
    });

    // Намеренно обнуляем seekbackward/seekforward, чтобы iOS показывал кнопки переключения треков, а не ±10с
    safeSet('seekbackward', null);
    safeSet('seekforward', null);
  }

  private updateMediaPlaybackState(state: MediaSessionPlaybackState): void {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = state;
    }
  }

  private async updateMediaMetadata(track: LocalTrack, index: number): Promise<void> {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    try {
      const artworkUrl = await getOfflineArtworkUrl(track.id, index, track.title);
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist || 'Offline Track',
        album: track.album || `Spike Queue (${index + 1}/${this.queue.length})`,
        artwork: artworkUrl ? [{ src: artworkUrl, sizes: '512x512', type: 'image/png' }] : [],
      });
    } catch (err) {
      diagLog.log('ERROR', `MediaMetadata error: ${String(err)}`);
    }
  }

  private syncPositionState(force: boolean): void {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') {
      return;
    }
    const now = performance.now();
    if (!force && now - this.lastPositionSyncTs < 1000) return;

    const duration = this.audio.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;

    const position = Math.min(Math.max(0, this.audio.currentTime), duration);
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: this.audio.playbackRate || 1,
        position,
      });
      this.lastPositionSyncTs = now;
    } catch {
      // Ignore transient InvalidStateError during track swap
    }
  }

  private async preloadNextTrack(): Promise<void> {
    if (this.queue.length <= 1 || this.currentIndex < 0) return;
    const nextIdx = (this.currentIndex + 1) % this.queue.length;
    const nextTrack = this.queue[nextIdx];
    if (!nextTrack) return;

    if (this.preloadedNext && this.preloadedNext.trackId === nextTrack.id && this.preloadedNext.index === nextIdx) {
      return;
    }

    if (this.preloadedNext) {
      URL.revokeObjectURL(this.preloadedNext.objectUrl);
      this.preloadedNext = null;
    }

    try {
      const file = await this.storage.getTrackPlayableFile(nextTrack);
      const objectUrl = URL.createObjectURL(file);
      this.preloadedNext = { index: nextIdx, trackId: nextTrack.id, objectUrl };
      diagLog.log('OPFS', `Предзагружен File URL для следующего трека #${nextIdx + 1} ("${nextTrack.title}")`);
    } catch (err) {
      diagLog.log('ERROR', `Ошибка предзагрузки #${nextIdx + 1}: ${String(err)}`);
    }
  }

  private revokeDelayed(url: string | null): void {
    if (!url) return;
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 2500);
  }

  setQueue(tracks: LocalTrack[]): void {
    this.queue = [...tracks];
    if (this.currentIndex >= this.queue.length) {
      this.currentIndex = this.queue.length - 1;
    }
    if (this.preloadedNext) {
      URL.revokeObjectURL(this.preloadedNext.objectUrl);
      this.preloadedNext = null;
    }
    if (this.currentIndex >= 0) {
      void this.preloadNextTrack();
    }
    this.notify();
  }

  setTransitionMode(mode: TransitionMode): void {
    this.transitionMode = mode;
    diagLog.log('AUDIO', `Режим переключения треков: ${mode}`);
    this.notify();
  }

  setAudioSessionEnabled(enabled: boolean): void {
    this.audioSessionEnabled = enabled;
    this.applyAudioSession();
    this.notify();
  }

  async playIndex(index: number, reason = 'manual'): Promise<void> {
    if (index < 0 || index >= this.queue.length) return;
    const track = this.queue[index];
    const startMs = performance.now();

    this.isTransitioning = true;
    this.status = 'loading';
    this.errorMessage = null;
    this.currentIndex = index;
    this.applyAudioSession();
    this.notify();

    try {
      let objectUrl: string;
      let usedPreload = false;

      if (this.preloadedNext && this.preloadedNext.trackId === track.id && this.preloadedNext.index === index) {
        objectUrl = this.preloadedNext.objectUrl;
        this.preloadedNext = null;
        usedPreload = true;
      } else {
        const file = await this.storage.getTrackPlayableFile(track);
        objectUrl = URL.createObjectURL(file);
      }

      const prevUrl = this.currentObjectUrl;
      this.currentObjectUrl = objectUrl;

      this.audio.src = objectUrl;
      this.audio.load();
      await this.audio.play();

      this.revokeDelayed(prevUrl);
      const elapsed = (performance.now() - startMs).toFixed(0);
      diagLog.log(
        'AUDIO',
        `Старт #${index + 1} "${track.title}" (${reason}, preload=${usedPreload}) за ${elapsed} мс`
      );

      this.status = 'playing';
      void this.updateMediaMetadata(track, index);
      this.syncPositionState(true);
      void this.preloadNextTrack();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.status = 'error';
      this.errorMessage = msg;
      diagLog.log('ERROR', `Сбой playIndex(#${index + 1}, ${reason}): ${msg}`);
    } finally {
      this.isTransitioning = false;
      this.notify();
    }
  }

  async togglePlayPause(): Promise<void> {
    if (this.queue.length === 0) return;

    if (this.currentIndex < 0) {
      await this.playIndex(0, 'initial-play');
      return;
    }

    if (this.audio.paused) {
      this.applyAudioSession();
      try {
        await this.audio.play();
        diagLog.log('AUDIO', `Возобновление #${this.currentIndex + 1} @ ${this.audio.currentTime.toFixed(1)}s`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.status = 'error';
        this.errorMessage = msg;
        diagLog.log('ERROR', `Сбой resume: ${msg}`);
        this.notify();
      }
    } else {
      this.audio.pause();
    }
  }

  async next(reason = 'manual'): Promise<void> {
    if (this.queue.length === 0) return;
    const nextIdx = (this.currentIndex + 1) % this.queue.length;
    await this.playIndex(nextIdx, reason);
  }

  async previous(reason = 'manual'): Promise<void> {
    if (this.queue.length === 0) return;
    if (this.audio.currentTime > 3) {
      this.seekTo(0);
      return;
    }
    const prevIdx = (this.currentIndex - 1 + this.queue.length) % this.queue.length;
    await this.playIndex(prevIdx, reason);
  }

  seekTo(seconds: number): void {
    if (!Number.isFinite(this.audio.duration)) return;
    const clamped = Math.min(Math.max(0, seconds), this.audio.duration);
    this.audio.currentTime = clamped;
    this.syncPositionState(true);
    this.notify();
  }

  stop(): void {
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.revokeDelayed(this.currentObjectUrl);
    this.currentObjectUrl = null;
    if (this.preloadedNext) {
      URL.revokeObjectURL(this.preloadedNext.objectUrl);
      this.preloadedNext = null;
    }
    this.currentIndex = -1;
    this.status = 'idle';
    this.updateMediaPlaybackState('none');
    this.notify();
  }

  getState(): PlayerStateSnapshot {
    return {
      status: this.status,
      currentIndex: this.currentIndex,
      currentTrack: this.currentIndex >= 0 ? (this.queue[this.currentIndex] ?? null) : null,
      currentTime: Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0,
      duration: Number.isFinite(this.audio.duration) ? this.audio.duration : 0,
      transitionMode: this.transitionMode,
      audioSessionEnabled: this.audioSessionEnabled,
      queueLength: this.queue.length,
      errorMessage: this.errorMessage,
    };
  }

  subscribe(listener: PlayerStateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    const snap = this.getState();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }
}
