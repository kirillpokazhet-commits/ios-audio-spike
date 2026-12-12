import type { ExternalTrackCandidate as Candidate } from '../../core/types';
import { needsNewTicket, RelayAuthError } from '../../core/sources/ISourceProvider';
import type { PlaybackCoordinator } from './PlaybackCoordinator';

interface PreviewHooks {
  stream: (candidate: Candidate) => string | Promise<string>;
  file: (id: string) => Promise<File> | undefined;
  changed: (trackChanged: boolean) => void;
  progress: () => void;
  stopped: (restoreLibrary: boolean) => void;
  error: (message: string) => void;
}

export class PreviewAudioEngine {
  readonly audio = document.createElement('audio');
  candidate: Candidate | null = null;
  state: 'idle' | 'paused' | 'loading' | 'playing' = 'idle';
  private queue: Candidate[] = [];
  private index = -1;
  private version = 0;
  private attached = false;
  private localUrl?: string;
  private resumeAt = 0;

  constructor(private session: PlaybackCoordinator, private hooks: PreviewHooks) {
    const audio = this.audio;
    audio.preload = 'none';
    audio.setAttribute('playsinline', '');
    audio.addEventListener('play', () => { if (!this.canPlay) audio.pause(); });
    audio.addEventListener('playing', () => {
      if (!this.canPlay) return audio.pause();
      if (!audio.paused && this.attached) {
        this.state = 'playing';
        this.session.bind('preview');
        this.session.state('preview', 'playing');
        this.session.position('preview', audio, true);
        this.hooks.changed(false);
      }
    });
    audio.addEventListener('pause', () => {
      if (this.attached && audio.paused && !audio.ended && this.state === 'playing') this.pause();
    });
    for (const event of ['waiting', 'stalled']) {
      audio.addEventListener(event, () => {
        if (!this.canPlay || audio.paused || (event === 'stalled' && audio.readyState >= 3)) return;
        this.state = 'loading';
        this.hooks.changed(false);
      });
    }
    for (const event of ['timeupdate', 'durationchange', 'loadedmetadata', 'seeked', 'canplay']) {
      audio.addEventListener(event, () => {
        if (!this.attached) return;
        if (this.resumeAt && audio.readyState) this.seek(this.resumeAt);
        this.session.position('preview', audio);
        this.hooks.progress();
      });
    }
    audio.addEventListener('ended', () => {
      if (!this.canPlay || !audio.ended || !this.attached) return;
      if (this.index + 1 < this.queue.length) this.next();
      else this.stop();
    });
    audio.addEventListener('error', () => { if (audio.error && this.attached) this.fail(); });
  }

  private get canPlay() {
    return !!this.candidate && this.state !== 'paused' && this.session.owns('preview') && !this.session.interrupted;
  }

  get position() { return this.resumeAt || (this.attached ? this.audio.currentTime : 0); }

  seek(seconds: number) {
    if (!this.candidate || !Number.isFinite(seconds)) return;
    this.resumeAt = Math.max(0, seconds);
    if (!this.attached || !this.audio.readyState) return;
    try {
      this.audio.currentTime = this.resumeAt;
      this.resumeAt = 0;
    } catch { /* Retry after metadata. */ }
    this.hooks.progress();
  }

  private detach() {
    this.attached = false;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    if (this.localUrl) URL.revokeObjectURL(this.localUrl);
    this.localUrl = undefined;
  }

  stop = () => {
    if (!this.candidate) return;
    this.version++;
    this.queue = [];
    this.index = -1;
    this.candidate = null;
    this.state = 'idle';
    this.resumeAt = 0;
    this.detach();
    this.hooks.stopped(this.session.release('preview'));
  };

  private fail(error?: unknown) {
    this.stop();
    this.hooks.error(error instanceof RelayAuthError ? error.message :
      'Не удалось воспроизвести превью. Попробуйте другой вариант.');
  }

  private pause = () => {
    this.version++;
    this.state = 'paused';
    this.audio.pause();
    this.session.state('preview', 'paused');
    if (this.attached) this.session.position('preview', this.audio, true);
    this.hooks.changed(false);
  };

  next = () => { if (this.queue.length) void this.play((this.index + 1) % this.queue.length, true); };
  previous = () => { if (this.queue.length) void this.play((this.index + this.queue.length - 1) % this.queue.length, true); };
  toggle = () => { if (this.state === 'paused') void this.play(this.index); else if (this.candidate) this.pause(); };

  select(items: Candidate[], index: number) {
    if (!items[index] || this.session.interrupted) return;
    this.queue = [...items];
    if (this.candidate?.id === items[index].id) {
      this.index = index;
      this.toggle();
    } else void this.play(index, true);
  }

  async downloaded(id: string) {
    if (this.candidate?.id !== id || this.localUrl) return;
    const file = this.hooks.file(id);
    if (!file) return;
    const version = this.version;
    try {
      const local = await file;
      const pausedHere = this.state === 'paused' && this.candidate?.id === id;
      if ((this.version !== version && !pausedHere) || !this.session.owns('preview') || this.localUrl) return;
      // Capture the live position after the read. A paused preview remains paused.
      this.version++;
      this.resumeAt = this.position;
      this.detach();
      this.attach(URL.createObjectURL(local), true);
      if (this.canPlay) await this.start(this.version);
    } catch { /* A failed read leaves the current stream intact. */ }
  }

  private attach(url: string, local: boolean) {
    if (local) this.localUrl = url;
    this.audio.src = url;
    this.attached = true;
    this.audio.load();
    if (this.resumeAt) this.seek(this.resumeAt);
  }

  private async start(version: number) {
    try {
      await this.audio.play();
      if (version === this.version && !this.canPlay) this.audio.pause();
    } catch (error) {
      if (version === this.version) this.fail(error);
    }
  }

  private async play(index: number, restart = false) {
    const candidate = this.queue[index];
    if (!candidate || this.session.interrupted) return;
    const version = ++this.version;
    const changed = candidate.id !== this.candidate?.id;
    const reload = changed || !this.attached || needsNewTicket(this.audio.src);
    this.resumeAt = changed || restart || this.audio.ended ? 0 : this.position;
    this.index = index;
    this.candidate = candidate;
    this.state = 'loading';
    this.session.claim('preview', {
      play: () => { if (this.state === 'paused') this.toggle(); },
      pause: this.pause, previoustrack: this.previous, nexttrack: this.next,
      seekto: ({ seekTime }) => { if (seekTime !== undefined) this.seek(seekTime); },
    }, this.stop);
    this.session.metadata('preview', {
      title: candidate.title, artist: candidate.artist, album: candidate.album || 'Превью',
      artwork: candidate.coverUrl ? [{ src: candidate.coverUrl }] : [],
    });
    if (reload) this.detach();
    this.hooks.changed(changed);
    try {
      if (reload) {
        const local = this.hooks.file(candidate.id);
        const source = local ?? this.hooks.stream(candidate);
        const resolved = typeof source === 'string' ? source : await source;
        if (version !== this.version || !this.canPlay) return;
        this.attach(typeof resolved === 'string' ? resolved : URL.createObjectURL(resolved), !!local);
      } else if (restart || this.audio.ended) this.seek(0);
      await this.start(version);
    } catch (error) {
      if (version === this.version) this.fail(error);
    }
  }
}
