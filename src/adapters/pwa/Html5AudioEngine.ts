import { needsNewTicket, RelayAuthError } from '../../core/sources/ISourceProvider';
import type { IAudioEnginePort, PlayerStateListener, ResolveRemoteStreamUrl } from '../../core/ports/IAudioEnginePort';
import { isDownloaded } from '../../core/types';
import type { IStoragePort } from '../../core/ports/IStoragePort';
import type { LocalTrack, PlaybackStatus, PlayerStateSnapshot, RepeatMode, TransitionMode } from '../../core/types';
import { diagLog } from '../../core/logger';
import { getOfflineArtworkUrl } from './artworkGenerator';

import type { SavedQueue, decodeQueue } from './PlaybackPersistence';
import { PlaybackCoordinator } from './PlaybackCoordinator';

const PRE_END_THRESHOLD_SEC = 0.45;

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
  private intent: 'play' | 'pause' | 'stop' = 'stop';
  private attached?: LocalTrack;
  private resumeAt = 0;
  private metadataVersion = 0;

  private revision = 0;
  get queueRevision(): number { return this.revision; }

  private listeners = new Set<PlayerStateListener>();

  constructor(storage: IStoragePort, private readonly resolveRemoteStreamUrl: ResolveRemoteStreamUrl,
    private readonly session = new PlaybackCoordinator()) {
    this.storage = storage;
    this.audio = document.createElement('audio');
    this.audio.preload = 'auto';
    this.audio.setAttribute('playsinline', '');
    this.bindAudioEvents();
    this.bindVisibilityLogging();
  }

  private get current(): LocalTrack | undefined {
    return this.activeQueue[this.currentIndex];
  }

  private get canPlay(): boolean {
    return this.intent === 'play' && this.session.owns('library') && !this.session.interrupted;
  }

  private get position(): number {
    if (!this.current) return 0;
    if (this.resumeAt || this.attached !== this.current) return this.resumeAt;
    return Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0;
  }

  private applySeek(): void {
    if (!this.resumeAt || !this.attached || this.attached !== this.current || !this.audio.readyState) return;
    try {
      this.audio.currentTime = Math.min(this.resumeAt, Number.isFinite(this.audio.duration) ? this.audio.duration : this.resumeAt);
      this.resumeAt = 0;
    } catch { /* Retry on canplay. */ }
  }

  private fail(message: string): void {
    if (!this.current || this.status === 'error') return;
    this.resumeAt = this.position;
    this.pause();
    this.status = 'error';
    this.errorMessage = message;
    this.detach();
    this.session.release('library');
    diagLog.log('ERROR', message);
    this.notify();
  }

  private detach(): void {
    this.attached = undefined;
    this.audio.removeAttribute('src');
    this.audio.load();
    this.revokeDelayed(this.currentObjectUrl);
    this.currentObjectUrl = null;
  }

  pause(): void {
    if (!this.current || this.intent === 'stop' || this.status === 'error') return;
    this.intent = 'pause';
    this.playVersion++;
    this.isTransitioning = false;
    this.audio.pause();
    this.status = 'paused';
    this.session.state('library', 'paused');
    this.session.position('library', this.audio, true);
    this.notify();
  }

  private bindVisibilityLogging(): void {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.session.owns('library')) {
        if (this.audio.paused && this.status === 'playing' && !this.audio.ended) this.pause();
        this.session.bind('library');
        this.session.position('library', this.audio, true);
      }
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
      if (!this.canPlay) this.audio.pause();
    });
    this.audio.addEventListener('playing', () => {
      if (!this.canPlay) return this.audio.pause();
      if (this.audio.paused || this.attached !== this.current) return;
      this.applySeek();
      this.status = 'playing';
      this.session.state('library', 'playing');
      this.session.bind('library');
      this.session.position('library', this.audio, true);
      this.notify();
    });
    this.audio.addEventListener('pause', () => {
      // load() queues a pause event for the previous resource. Ignore stale events.
      if (!this.audio.paused || this.audio.ended || this.intent !== 'play' ||
          !this.attached || this.attached !== this.current || this.isTransitioning) return;
      this.pause();
    });
    for (const event of ['waiting', 'stalled']) {
      this.audio.addEventListener(event, () => {
        if (!this.canPlay || this.audio.paused || this.attached !== this.current ||
            (event === 'stalled' && this.audio.readyState >= 3)) return;
        this.status = 'loading';
        this.notify();
      });
    }
    for (const event of ['loadedmetadata', 'canplay', 'seeked', 'ratechange']) {
      this.audio.addEventListener(event, () => {
        if (!this.attached || this.attached !== this.current) return;
        this.applySeek();
        if (event === 'canplay' && this.canPlay && !this.audio.paused && !this.isTransitioning) this.status = 'playing';
        this.session.position('library', this.audio, true);
        this.notify();
      });
    }

    this.audio.addEventListener('timeupdate', () => {
      if (!this.attached || this.attached !== this.current) return;
      this.session.position('library', this.audio);

      if (
        this.canPlay && this.repeat !== 'one' && this.transitionMode === 'pre-end' &&
        document.visibilityState === 'hidden' &&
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
      if (!this.canPlay || this.attached !== this.current || this.isTransitioning || this.currentIndex < 0 || !this.audio.ended) return;
      void this.handleTrackAdvance('ended-auto');
    });

    this.audio.addEventListener('error', () => {
      if (!this.audio.error || !this.attached || this.attached !== this.current) return;
      this.fail(this.currentObjectUrl ? 'Не удалось прочитать файл. Проверьте медиатеку в настройках.'
        : 'Поток недоступен. Проверьте подключение и настройки источника.');
    });
  }

  private async handleTrackAdvance(reason: string): Promise<void> {
    if (this.repeat === 'one' && this.currentIndex >= 0) {
      this.seekTo(0);
      const version = this.playVersion;
      try {
        await this.startAudio(version);
      } catch {
        if (version === this.playVersion) this.fail('Не удалось повторить трек.');
      }
      return;
    }

    if (this.endsQueue) {
      this.stop();
      return;
    }

    await this.next(reason);
  }

  private claimSession(): void {
    this.session.claim('library', {
      play: () => { if (this.intent !== 'play') void this.togglePlayPause(); },
      pause: () => this.pause(),
      previoustrack: () => void this.previous('lockscreen'),
      nexttrack: () => void this.next('lockscreen'),
      seekto: ({ seekTime }) => { if (seekTime !== undefined) this.seekTo(seekTime); },
    }, () => this.pause());
  }

  restoreSession(): void {
    if (!this.current || this.status !== 'paused' || this.session.owns('preview')) return;
    this.claimSession();
    this.session.state('library', 'paused');
    void this.updateMediaMetadata(this.current, this.currentIndex);
    if (this.attached === this.current) this.session.position('library', this.audio, true);
  }

  private async updateMediaMetadata(track: LocalTrack, index: number): Promise<void> {
    if (!this.session.owns('library') || !navigator.mediaSession || typeof MediaMetadata === 'undefined') return;
    const version = ++this.metadataVersion;
    const data = { title: track.title, artist: track.artist || 'Неизвестный исполнитель', album: track.album || 'Моя музыка' };
    this.session.metadata('library', data);
    try {
      const cover = await this.storage.getTrackCoverUrl(track);
      if (version !== this.metadataVersion || !this.session.owns('library')) return;
      const src = cover || await getOfflineArtworkUrl(track.id, index, track.title);
      if (version !== this.metadataVersion || track !== this.current || !src) return;
      this.session.metadata('library', { ...data, artwork: [{ src }] });
    } catch { /* Artwork must never interrupt playback. */ }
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

  queueSnapshot(downloadsOnly: boolean): SavedQueue {
    const index = new Map(this.originalQueue.map((track, i) => [track, i]));
    return {
      ids: this.originalQueue.map((t) => t.id),
      order: this.activeQueue.map((t) => index.get(t)!),
      currentIndex: this.currentIndex, shuffle: this.shuffle, repeat: this.repeat,
      transitionMode: this.transitionMode, downloadsOnly: downloadsOnly && this.originalQueue.every(isDownloaded),
    };
  }

  restoreQueue(saved: SavedQueue, queue: NonNullable<ReturnType<typeof decodeQueue>>, seconds: number): void {
    if (this.intent !== 'stop') return;
    this.originalQueue = queue.original;
    this.activeQueue = queue.active;
    this.currentIndex = queue.currentIndex;
    this.shuffle = saved.shuffle;
    this.repeat = saved.repeat;
    this.transitionMode = saved.transitionMode;
    if (this.current) {
      this.resumeAt = seconds;
      this.intent = 'pause';
      this.status = 'paused';
    }
    this.revision++;
    this.notify();
  }

  private queueChanged(): void {
    this.revision++;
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
    const switchToFile = this.current?.id === track.id && !isDownloaded(this.current) && isDownloaded(track);
    if (this.preloadedNext?.trackId === track.id) this.clearPreload();
    for (const entry of this.originalQueue) {
      if (entry.id === track.id) Object.assign(entry, track);
    }
    const current = this.activeQueue[this.currentIndex];
    if (switchToFile && this.canPlay) {
      void this.playIndex(this.currentIndex, 'downloaded', this.position);
      return;
    }
    if (current?.id === track.id) void this.updateMediaMetadata(current, this.currentIndex);
    this.queueChanged();
  }

  moveUpcoming(from: number, to: number): boolean {
    const valid = (index: number) => Number.isInteger(index) && index > this.currentIndex && index < this.activeQueue.length;
    if (!valid(from) || !valid(to) || from === to) return false;
    const [entry] = this.activeQueue.splice(from, 1);
    this.activeQueue.splice(to, 0, entry);
    // Keep the unshuffled playlist intact while editing a shuffled run.
    if (!this.shuffle) this.originalQueue = this.activeQueue.slice();
    this.queueChanged();
    return true;
  }

  removeFromQueue(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.activeQueue.length || index === this.currentIndex) return;
    const [entry] = this.activeQueue.splice(index, 1);
    this.originalQueue.splice(this.originalQueue.indexOf(entry), 1);
    if (index < this.currentIndex) this.currentIndex--;
    this.queueChanged();
  }

  async playTracks(tracks: LocalTrack[], startIndex = 0, shuffle = false): Promise<void> {
    if (tracks.length === 0 || this.session.interrupted) return;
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
    this.revision++;
    this.repeat = order[(idx + 1) % order.length];
    this.notify();
  }

  setRepeat(mode: RepeatMode): void {
    this.revision++;
    this.repeat = mode;
    this.notify();
  }

  setTransitionMode(mode: TransitionMode): void {
    this.revision++;
    this.transitionMode = mode;
    diagLog.log('AUDIO', `Режим перехода: ${mode}`);
    this.notify();
  }

  setAudioSessionEnabled(enabled: boolean): void {
    this.audioSessionEnabled = enabled;
    this.session.setEnabled(enabled);
    this.notify();
  }

  async playIndex(index: number, reason = 'manual', position = 0): Promise<void> {
    const track = this.activeQueue[index];
    if (!track || !Number.isInteger(index) || this.session.interrupted) return;
    const version = ++this.playVersion;
    this.preloadVersion++;
    this.intent = 'play';
    this.isTransitioning = true;
    this.status = 'loading';
    this.errorMessage = null;
    this.currentIndex = index;
    this.revision++;
    this.resumeAt = position;
    this.attached = undefined;
    this.claimSession();
    this.notify();
    void this.updateMediaMetadata(track, index);

    try {
      let url: string;
      const local = isDownloaded(track);
      if (!local) {
        this.clearPreload();
        this.audio.pause();
        const stream = this.resolveRemoteStreamUrl(track);
        url = typeof stream === 'string' ? stream : await stream;
        if (version !== this.playVersion || !this.canPlay || track !== this.current) return;
      } else if (this.preloadedNext?.trackId === track.id && this.preloadedNext.index === index) {
        url = this.preloadedNext.objectUrl;
        this.preloadedNext = null;
      } else {
        this.audio.pause();
        const file = await this.storage.getTrackPlayableFile(track);
        if (version !== this.playVersion || !this.canPlay || track !== this.current) return;
        url = URL.createObjectURL(file);
      }
      this.revokeDelayed(this.currentObjectUrl);
      this.currentObjectUrl = local ? url : null;
      this.attached = track;
      this.audio.src = url;
      this.audio.load();
      this.applySeek();
      await this.startAudio(version);
      if (version !== this.playVersion || !this.canPlay) return;
      diagLog.log('AUDIO', 'Старт «' + track.title + '» (' + reason + ')');
      void this.preloadNextTrack();
    } catch (error) {
      if (version === this.playVersion) this.fail(error instanceof RelayAuthError ? error.message : isDownloaded(track)
        ? 'Не удалось запустить файл. Проверьте медиатеку в настройках.'
        : 'Не удалось запустить поток. Проверьте сеть и настройки источника.');
    } finally {
      if (version === this.playVersion) this.isTransitioning = false;
    }
  }

  private async startAudio(version: number): Promise<void> {
    if (!this.canPlay || version !== this.playVersion) return;
    await this.audio.play();
    if (version !== this.playVersion || !this.canPlay) {
      if (!this.canPlay) this.audio.pause();
      return;
    }
    if (this.audio.paused) return this.pause();
    this.status = 'playing';
    this.session.bind('library');
    this.session.state('library', 'playing');
    this.session.position('library', this.audio, true);
    this.notify();
  }

  async togglePlayPause(): Promise<void> {
    if (this.intent === 'play') return this.pause();
    if (!this.activeQueue.length || this.session.interrupted) return;
    if (!this.current) return this.playIndex(0, 'initial-play');
    if (this.attached !== this.current || (isDownloaded(this.current) && !this.currentObjectUrl) ||
        needsNewTicket(this.audio.src)) {
      return this.playIndex(this.currentIndex, 'resume', this.position);
    }
    const version = ++this.playVersion;
    this.intent = 'play';
    this.status = 'loading';
    this.claimSession();
    void this.updateMediaMetadata(this.current, this.currentIndex);
    this.notify();
    try {
      await this.startAudio(version);
    } catch {
      if (version === this.playVersion) this.fail('Не удалось продолжить воспроизведение.');
    }
  }

  async next(reason = 'manual'): Promise<void> {
    if (this.activeQueue.length === 0) return;
    const nextIdx = (this.currentIndex + 1) % this.activeQueue.length;
    await this.playIndex(nextIdx, reason);
  }

  async previous(reason = 'manual'): Promise<void> {
    if (this.activeQueue.length === 0) return;
    if (this.position > 3) {
      this.seekTo(0);
      return;
    }
    const prevIdx = (this.currentIndex - 1 + this.activeQueue.length) % this.activeQueue.length;
    await this.playIndex(prevIdx, reason);
  }

  seekTo(seconds: number): void {
    if (!Number.isFinite(seconds) || !this.current) return;
    if (this.intent === 'pause') this.revision++;
    this.resumeAt = Math.max(0, seconds);
    if (this.attached === this.current) {
      if (this.resumeAt === 0 && this.audio.readyState) this.audio.currentTime = 0;
      else this.applySeek();
      this.session.position('library', this.audio, true);
    }
    this.notify();
  }

  stop(): void {
    this.intent = 'stop';
    this.revision++;
    this.playVersion++;
    this.metadataVersion++;
    this.isTransitioning = false;
    this.audio.pause();
    this.detach();
    this.clearPreload();
    this.currentIndex = -1;
    this.status = 'idle';
    this.errorMessage = null;
    this.resumeAt = 0;
    this.session.release('library');
    this.notify();
  }

  getState(): PlayerStateSnapshot {
    return {
      status: this.status,
      currentIndex: this.currentIndex,
      currentTrack: this.currentIndex >= 0 ? (this.activeQueue[this.currentIndex] ?? null) : null,
      currentTime: this.position,
      duration: this.attached && this.attached === this.current && Number.isFinite(this.audio.duration)
        ? this.audio.duration : this.current?.durationSec || 0,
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
