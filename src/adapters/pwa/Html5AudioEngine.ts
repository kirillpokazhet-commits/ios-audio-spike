import type { IAudioEnginePort, PlayerStateListener, ResolveRemoteStreamUrl } from '../../core/ports/IAudioEnginePort';
import { isDownloaded } from '../../core/types';
import type { IStoragePort } from '../../core/ports/IStoragePort';
import type { LocalTrack, PlaybackStatus, PlayerStateSnapshot, RepeatMode, TransitionMode } from '../../core/types';
import { diagLog } from '../../core/logger';
import { getOfflineArtworkUrl } from './artworkGenerator';

const PRE_END_THRESHOLD_SEC = 0.45;

type PlaybackActions = Record<'play' | 'pause' | 'previoustrack' | 'nexttrack' | 'seekto', MediaSessionActionHandler>;

export function setPlaybackActions(actions: PlaybackActions | null): void {
  if (!('mediaSession' in navigator)) return;
  const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      // Поддержка отдельных команд зависит от браузера.
    }
  };
  // WebKit выбирает кнопки перемотки, если оставить их при смене трека.
  set('seekbackward', null);
  set('seekforward', null);
  set('play', actions?.play ?? null);
  set('pause', actions?.pause ?? null);
  set('previoustrack', actions?.previoustrack ?? null);
  set('nexttrack', actions?.nexttrack ?? null);
  set('seekto', actions?.seekto ?? null);
}

interface NavigatorWithAudioSession extends Navigator {
  audioSession?: {
    type: 'auto' | 'playback' | 'transient' | 'transient-solo' | 'ambient' | 'play-and-record';
  };
}

function shuffleArray<T>(items: T[], keepFirstItem?: T): T[] {
  const arr = items.filter((x) => x !== keepFirstItem);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return keepFirstItem ? [keepFirstItem, ...arr] : arr;
}

export class Html5AudioEngine implements IAudioEnginePort {
  private storage: IStoragePort;
  private audio: HTMLAudioElement;
  private originalQueue: LocalTrack[] = [];
  private activeQueue: LocalTrack[] = [];
  private currentIndex = -1;
  private status: PlaybackStatus = 'idle';
  private transitionMode: TransitionMode = 'pre-end';
  private audioSessionEnabled = true;
  private shuffle = false;
  private repeat: RepeatMode = 'all';
  private errorMessage: string | null = null;

  private currentObjectUrl: string | null = null;
  private preloadedNext: { index: number; trackId: string; objectUrl: string } | null = null;
  private preloadVersion = 0;
  private playVersion = 0;
  private isTransitioning = false;
  private lastPositionSyncTs = 0;
  private previewActive = false;

  private listeners = new Set<PlayerStateListener>();

  constructor(storage: IStoragePort, private readonly resolveRemoteStreamUrl: ResolveRemoteStreamUrl) {
    this.storage = storage;
    this.audio = document.createElement('audio');
    this.audio.preload = 'auto';
    this.audio.setAttribute('playsinline', '');
    this.bindAudioEvents();
    this.bindVisibilityLogging();
  }

  private applyAudioSession(enabled = this.audioSessionEnabled): void {
    const nav = navigator as NavigatorWithAudioSession;
    if (!nav.audioSession) return;
    try {
      const targetType = enabled ? 'playback' : 'auto';
      if (nav.audioSession.type !== targetType) {
        nav.audioSession.type = targetType;
        diagLog.log('AUDIO', `audioSession.type = "${targetType}"`);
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
        `visibility=${document.visibilityState} | playing=${playing} | #${this.currentIndex + 1} @ ${this.audio.currentTime.toFixed(1)}s`
      );
    });
  }

  private get endsQueue(): boolean {
    return this.repeat === 'off' && this.currentIndex >= 0 && this.currentIndex === this.activeQueue.length - 1;
  }

  private bindAudioEvents(): void {
    this.audio.addEventListener('play', () => {
      if (this.audio.paused || this.currentIndex < 0) return;
      this.status = 'playing';
      this.errorMessage = null;
      this.updateMediaPlaybackState('playing');
      this.syncPositionState(true);
      this.notify();
    });

    this.audio.addEventListener('playing', () => {
      if (!this.audio.paused) this.bindMediaSessionHandlers();
    });

    this.audio.addEventListener('pause', () => {
      if (this.isTransitioning || this.status === 'error') return;
      if (this.status !== 'idle') {
        this.status = 'paused';
        this.updateMediaPlaybackState('paused');
        this.syncPositionState(true);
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

      if (
        this.transitionMode === 'pre-end' &&
        // Последний трек без повтора должен доиграть до события ended.
        !this.endsQueue &&
        !this.isTransitioning &&
        !this.audio.paused &&
        Number.isFinite(this.audio.duration) &&
        this.audio.duration > 1.5
      ) {
        const remaining = this.audio.duration - this.audio.currentTime;
        if (remaining <= PRE_END_THRESHOLD_SEC && remaining >= 0) {
          void this.handleTrackAdvance('pre-end-auto');
        }
      }

      this.notify();
    });

    this.audio.addEventListener('ended', () => {
      if (this.previewActive || this.isTransitioning || this.currentIndex < 0 || !this.audio.ended) return;
      void this.handleTrackAdvance('ended-auto');
    });

    this.audio.addEventListener('error', () => {
      if (this.currentIndex < 0) return;
      const code = this.audio.error?.code ?? 'unknown';
      const msg = this.currentObjectUrl ? this.audio.error?.message || `HTMLMediaError code=${code}`
        : 'Поток недоступен. Проверьте подключение и настройки источника.';
      this.status = 'error';
      this.errorMessage = msg;
      diagLog.log('ERROR', `Audio error: ${msg}`);
      this.notify();
    });
  }

  private async handleTrackAdvance(reason: string): Promise<void> {
    if (this.repeat === 'one' && this.currentIndex >= 0) {
      this.seekTo(0);
      await this.playAudio().catch(() => {});
      return;
    }

    if (this.endsQueue) {
      this.stop();
      return;
    }

    await this.next(reason);
  }

  private async playAudio(): Promise<void> {
    const version = this.playVersion;
    await this.audio.play();
    if (version === this.playVersion) this.bindMediaSessionHandlers();
  }

  private bindMediaSessionHandlers(): void {
    if (this.previewActive || !this.activeQueue.length || this.currentIndex < 0) return;
    setPlaybackActions({
      play: () => { if (this.audio.paused) void this.togglePlayPause(); },
      pause: () => this.audio.pause(),
      previoustrack: () => void this.previous('lockscreen'),
      nexttrack: () => void this.next('lockscreen'),
      seekto: ({ seekTime }) => {
        if (typeof seekTime === 'number' && Number.isFinite(seekTime)) this.seekTo(seekTime);
      },
    });
  }

  // Оба audio используют одну Media Session, включая отложенные события pause и загрузку обложки.
  setPreviewActive(active: boolean): void {
    this.previewActive = active;
    if (active) {
      this.applyAudioSession();
      if (this.isTransitioning) this.stop();
      else this.audio.pause();
    }
    this.clearMediaSession();
    const track = this.activeQueue[this.currentIndex];
    if (!active && track && !this.isTransitioning) {
      this.bindMediaSessionHandlers();
      this.updateMediaPlaybackState(this.audio.paused ? 'paused' : 'playing');
      void this.updateMediaMetadata(track, this.currentIndex);
      this.syncPositionState(true);
    }
  }

  private clearMediaSession(): void {
    // При передаче управления между плеерами аудиосессия остаётся активной.
    if (!this.previewActive && this.currentIndex < 0) this.applyAudioSession(false);
    if (!('mediaSession' in navigator)) return;
    setPlaybackActions(null);
    navigator.mediaSession.metadata = null;
    navigator.mediaSession.playbackState = 'none';
    try {
      navigator.mediaSession.setPositionState?.();
    } catch {
      // Некоторые версии WebKit не поддерживают сброс позиции.
    }
  }

  private updateMediaPlaybackState(state: MediaSessionPlaybackState): void {
    if (!this.previewActive && 'mediaSession' in navigator) {
      navigator.mediaSession.playbackState = state;
    }
  }

  private async updateMediaMetadata(track: LocalTrack, index: number): Promise<void> {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    try {
      const localCover = await this.storage.getTrackCoverUrl(track);
      const artworkUrl = localCover || (await getOfflineArtworkUrl(track.id, index, track.title));
      if (this.previewActive || this.activeQueue[this.currentIndex] !== track) return;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist || 'Неизвестный исполнитель',
        album: track.album || 'Моя музыка',
        artwork: artworkUrl ? [{ src: artworkUrl, sizes: '512x512', type: localCover ? 'image/jpeg' : 'image/png' }] : [],
      });
    } catch {
      // ignore
    }
  }

  private syncPositionState(force: boolean): void {
    if (this.previewActive || this.currentIndex < 0) return;
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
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
      // ignore
    }
  }

  private clearPreload(): void {
    this.preloadVersion++;
    if (this.preloadedNext) URL.revokeObjectURL(this.preloadedNext.objectUrl);
    this.preloadedNext = null;
  }

  private async preloadNextTrack(): Promise<void> {
    if (this.activeQueue.length <= 1 || this.currentIndex < 0) return this.clearPreload();
    const nextIdx = (this.currentIndex + 1) % this.activeQueue.length;
    const nextTrack = this.activeQueue[nextIdx];
    if (!nextTrack || !isDownloaded(nextTrack)) return this.clearPreload();

    if (this.preloadedNext && this.preloadedNext.trackId === nextTrack.id && this.preloadedNext.index === nextIdx) {
      return;
    }

    this.clearPreload();
    const version = this.preloadVersion;
    try {
      const file = await this.storage.getTrackPlayableFile(nextTrack);
      // Очередь могла измениться, пока OPFS читал файл.
      if (version !== this.preloadVersion) return;
      const objectUrl = URL.createObjectURL(file);
      this.preloadedNext = { index: nextIdx, trackId: nextTrack.id, objectUrl };
    } catch {
      // ignore
    }
  }

  private revokeDelayed(url: string | null): void {
    if (!url) return;
    setTimeout(() => URL.revokeObjectURL(url), 2500);
  }

  setQueue(tracks: LocalTrack[], startIndex?: number): void {
    const currentTrackId = this.activeQueue[this.currentIndex]?.id;
    // Каждому вхождению соответствует отдельный объект в обоих порядках.
    this.originalQueue = tracks.map((track) => ({ ...track }));
    if (this.shuffle) {
      const keep = currentTrackId ? this.originalQueue.find((t) => t.id === currentTrackId) : undefined;
      this.activeQueue = shuffleArray(this.originalQueue, keep);
    } else {
      this.activeQueue = [...this.originalQueue];
    }

    if (typeof startIndex === 'number') {
      this.currentIndex = startIndex;
    } else if (currentTrackId) {
      this.currentIndex = this.activeQueue.findIndex((t) => t.id === currentTrackId);
    } else {
      this.currentIndex = -1;
    }

    this.clearPreload();
    this.queueChanged();
  }

  private queueChanged(): void {
    void this.preloadNextTrack();
    this.notify();
  }

  playNext(track: LocalTrack): void {
    const entry = { ...track };
    const current = this.activeQueue[this.currentIndex];
    this.activeQueue.splice(this.currentIndex + 1, 0, entry);
    this.originalQueue.splice(this.originalQueue.indexOf(current) + 1, 0, entry);
    this.queueChanged();
  }

  addToQueueEnd(track: LocalTrack): void {
    const entry = { ...track };
    this.activeQueue.push(entry);
    this.originalQueue.push(entry);
    this.queueChanged();
  }

  getQueue(): LocalTrack[] {
    return this.activeQueue.map((track) => ({ ...track }));
  }

  syncTrackMetadata(track: LocalTrack): void {
    // Оба порядка очереди используют одни и те же объекты, включая повторы.
    for (const entry of this.originalQueue) {
      if (entry.id === track.id) Object.assign(entry, track);
    }
    const current = this.activeQueue[this.currentIndex];
    if (current?.id === track.id) void this.updateMediaMetadata(current, this.currentIndex);
    this.queueChanged();
  }

  removeFromQueue(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.activeQueue.length || index === this.currentIndex) return;
    const [entry] = this.activeQueue.splice(index, 1);
    this.originalQueue.splice(this.originalQueue.indexOf(entry), 1);
    if (index < this.currentIndex) this.currentIndex--;
    this.queueChanged();
  }

  async playTracks(tracks: LocalTrack[], startIndex = 0, shuffle = false): Promise<void> {
    if (tracks.length === 0) return;
    this.shuffle = shuffle;
    this.originalQueue = tracks.map((track) => ({ ...track }));

    if (shuffle) {
      const chosen = this.originalQueue[startIndex];
      this.activeQueue = shuffleArray(this.originalQueue, chosen);
      await this.playIndex(0, 'play-shuffle');
    } else {
      this.activeQueue = [...this.originalQueue];
      await this.playIndex(Math.max(0, Math.min(startIndex, this.activeQueue.length - 1)), 'play-list');
    }
  }

  setShuffle(enabled: boolean): void {
    if (this.shuffle === enabled) return;
    this.shuffle = enabled;
    const current = this.activeQueue[this.currentIndex];
    if (enabled) {
      this.activeQueue = shuffleArray(this.originalQueue, current);
      this.currentIndex = current ? 0 : -1;
    } else {
      this.activeQueue = [...this.originalQueue];
      this.currentIndex = this.activeQueue.indexOf(current);
    }
    this.queueChanged();
  }

  cycleRepeat(): void {
    const order: RepeatMode[] = ['all', 'one', 'off'];
    const idx = order.indexOf(this.repeat);
    this.repeat = order[(idx + 1) % order.length];
    this.notify();
  }

  setRepeat(mode: RepeatMode): void {
    this.repeat = mode;
    this.notify();
  }

  setTransitionMode(mode: TransitionMode): void {
    this.transitionMode = mode;
    diagLog.log('AUDIO', `Режим перехода: ${mode}`);
    this.notify();
  }

  setAudioSessionEnabled(enabled: boolean): void {
    this.audioSessionEnabled = enabled;
    this.applyAudioSession();
    this.notify();
  }

  async playIndex(index: number, reason = 'manual'): Promise<void> {
    if (index < 0 || index >= this.activeQueue.length) return;
    const track = this.activeQueue[index];
    const startMs = performance.now();

    const version = ++this.playVersion;
    this.preloadVersion++;
    this.isTransitioning = true;
    this.status = 'loading';
    this.errorMessage = null;
    this.currentIndex = index;
    this.applyAudioSession();
    this.notify();

    try {
      let url: string;
      let usedPreload = false;
      const local = isDownloaded(track);

      if (!local) {
        this.clearPreload();
        url = this.resolveRemoteStreamUrl(track);
      } else if (this.preloadedNext && this.preloadedNext.trackId === track.id && this.preloadedNext.index === index) {
        url = this.preloadedNext.objectUrl;
        this.preloadedNext = null;
        usedPreload = true;
      } else {
        const file = await this.storage.getTrackPlayableFile(track);
        if (version !== this.playVersion) return;
        url = URL.createObjectURL(file);
      }

      const prevUrl = this.currentObjectUrl;
      this.currentObjectUrl = local ? url : null;
      this.revokeDelayed(prevUrl);

      this.audio.src = url;
      this.audio.load();
      await this.playAudio();
      if (version !== this.playVersion) return;

      const elapsed = (performance.now() - startMs).toFixed(0);
      diagLog.log('AUDIO', `Старт "${track.artist} — ${track.title}" (${reason}, preload=${usedPreload}) за ${elapsed} мс`);

      this.status = 'playing';
      void this.updateMediaMetadata(track, index);
      this.syncPositionState(true);
      void this.preloadNextTrack();
    } catch (err) {
      if (version !== this.playVersion) return;
      this.audio.pause();
      const msg = isDownloaded(track) ? String(err) : 'Не удалось запустить поток. Проверьте сеть и настройки источника.';
      this.status = 'error';
      this.errorMessage = msg;
      diagLog.log('ERROR', `playIndex error: ${msg}`);
    } finally {
      if (version === this.playVersion) {
        this.isTransitioning = false;
        this.notify();
      }
    }
  }

  async togglePlayPause(): Promise<void> {
    if (this.activeQueue.length === 0) return;

    if (this.status === 'error') return this.playIndex(this.currentIndex, 'retry');
    if (this.currentIndex < 0) {
      await this.playIndex(0, 'initial-play');
      return;
    }

    if (this.audio.paused) {
      this.applyAudioSession();
      const version = this.playVersion;
      try {
        await this.playAudio();
      } catch (err) {
        if (version !== this.playVersion || this.previewActive) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.status = 'error';
        this.errorMessage = msg;
        this.notify();
      }
    } else {
      this.audio.pause();
    }
  }

  async next(reason = 'manual'): Promise<void> {
    if (this.activeQueue.length === 0) return;
    const nextIdx = (this.currentIndex + 1) % this.activeQueue.length;
    await this.playIndex(nextIdx, reason);
  }

  async previous(reason = 'manual'): Promise<void> {
    if (this.activeQueue.length === 0) return;
    if (this.audio.currentTime > 3) {
      this.seekTo(0);
      return;
    }
    const prevIdx = (this.currentIndex - 1 + this.activeQueue.length) % this.activeQueue.length;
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
    this.playVersion++;
    this.isTransitioning = false;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.revokeDelayed(this.currentObjectUrl);
    this.currentObjectUrl = null;
    this.clearPreload();
    this.currentIndex = -1;
    this.status = 'idle';
    if (!this.previewActive) this.clearMediaSession();
    this.notify();
  }

  getState(): PlayerStateSnapshot {
    return {
      status: this.status,
      currentIndex: this.currentIndex,
      currentTrack: this.currentIndex >= 0 ? (this.activeQueue[this.currentIndex] ?? null) : null,
      currentTime: Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0,
      duration: Number.isFinite(this.audio.duration) ? this.audio.duration : 0,
      transitionMode: this.transitionMode,
      audioSessionEnabled: this.audioSessionEnabled,
      shuffle: this.shuffle,
      repeat: this.repeat,
      queueLength: this.activeQueue.length,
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
