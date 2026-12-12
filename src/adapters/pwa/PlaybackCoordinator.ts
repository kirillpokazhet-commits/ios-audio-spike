type Owner = 'library' | 'preview';
type Actions = Record<'play' | 'pause' | 'previoustrack' | 'nexttrack' | 'seekto', MediaSessionActionHandler>;
interface AudioSession extends EventTarget {
  type: string;
  state?: string;
}

// One owner for both physical audio elements. Stale callbacks cannot affect a new owner.
export class PlaybackCoordinator {
  private session = (navigator as Navigator & { audioSession?: AudioSession }).audioSession;
  private current?: { owner: Owner; actions: Actions; leave: () => void };
  private lastSync = -Infinity;
  private enabled = true;

  constructor() {
    this.session?.addEventListener?.('statechange', () => {
      if (this.interrupted) this.current?.actions.pause({ action: 'pause' });
    });
  }

  get interrupted(): boolean {
    return this.session?.state === 'interrupted';
  }

  owns(owner: Owner): boolean {
    return this.current?.owner === owner;
  }

  setEnabled(value: boolean): void {
    this.enabled = value;
    this.setAudioMode(!!this.current);
  }

  private setAudioMode(active: boolean): void {
    try {
      const type = active && this.enabled ? 'playback' : 'auto';
      if (this.session && this.session.type !== type) this.session.type = type;
    } catch { /* Optional WebKit API. */ }
  }

  claim(owner: Owner, actions: Actions, leave: () => void): void {
    const previous = this.current;
    this.current = { owner, actions, leave };
    if (previous?.owner !== owner) previous?.leave();
    this.resetMetadata();
    this.setAudioMode(true);
    this.bind(owner);
  }

  bind(owner: Owner): void {
    if (!this.owns(owner)) return;
    this.installHandlers();
  }

  private installHandlers(): void {
    const current = this.current;
    if (!navigator.mediaSession) return;
    for (const action of ['seekbackward', 'seekforward', 'play', 'pause', 'nexttrack', 'previoustrack', 'seekto'] as const) {
      try {
        const handler = current && action !== 'seekforward' && action !== 'seekbackward' ? current.actions[action] : null;
        navigator.mediaSession.setActionHandler(action, handler ? (details) => {
          if (this.current === current) handler(details);
        } : null);
      } catch { /* Unsupported action. */ }
    }
  }

  release(owner: Owner): boolean {
    if (!this.owns(owner)) return false;
    this.current = undefined;
    this.installHandlers();
    this.resetMetadata();
    this.setAudioMode(false);
    return true;
  }

  private resetMetadata(): void {
    this.lastSync = -Infinity;
    if (!navigator.mediaSession) return;
    navigator.mediaSession.playbackState = 'none';
    navigator.mediaSession.metadata = null;
    try { navigator.mediaSession.setPositionState?.(); } catch { /* Optional API. */ }
  }

  state(owner: Owner, value: MediaSessionPlaybackState): void {
    if (this.owns(owner) && navigator.mediaSession) navigator.mediaSession.playbackState = value;
  }

  metadata(owner: Owner, data: MediaMetadataInit): void {
    if (!this.owns(owner) || !navigator.mediaSession || typeof MediaMetadata === 'undefined') return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata(data);
    } catch {
      navigator.mediaSession.metadata = new MediaMetadata({ ...data, artwork: [] });
    }
  }

  position(owner: Owner, audio: HTMLAudioElement, force = false): void {
    if (!this.owns(owner) || !navigator.mediaSession?.setPositionState) return;
    const { duration, currentTime, playbackRate } = audio;
    const now = performance.now();
    if (!Number.isFinite(duration) || duration <= 0 || (!force && now - this.lastSync < 1000)) return;
    try {
      navigator.mediaSession.setPositionState({
        duration, position: Math.max(0, Math.min(duration, currentTime)), playbackRate: playbackRate || 1,
      });
      this.lastSync = now;
    } catch { /* Duration may change while seeking. */ }
  }
}
