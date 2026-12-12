import { isDownloaded, type LocalTrack, type PlayerStateSnapshot } from '../../core/types';
import type { Html5AudioEngine } from './Html5AudioEngine';

const QUEUE = 'gem_music_queue_v1';
const POSITION = 'gem_music_position_v1';

export interface SavedQueue {
  ids: string[];
  order: number[];
  currentIndex: number;
  shuffle: boolean;
  repeat: PlayerStateSnapshot['repeat'];
  transitionMode: PlayerStateSnapshot['transitionMode'];
  downloadsOnly: boolean;
}

export function decodeQueue(data: SavedQueue, tracks: LocalTrack[]) {
  if (!data || !Array.isArray(data.ids) || !Array.isArray(data.order) ||
      data.ids.some((id) => typeof id !== 'string') ||
      data.order.length !== data.ids.length || new Set(data.order).size !== data.ids.length ||
      data.order.some((i) => !Number.isInteger(i) || i < 0 || i >= data.ids.length) ||
      !Number.isInteger(data.currentIndex) || data.currentIndex < -1 || data.currentIndex >= data.ids.length ||
      typeof data.shuffle !== 'boolean' || typeof data.downloadsOnly !== 'boolean' ||
      !['all', 'one', 'off'].includes(data.repeat) || !['pre-end', 'ended'].includes(data.transitionMode)) return null;

  const available = new Map(tracks.map((t) => [t.id, t]));
  // Keep distinct objects for repeated occurrences, shared between shuffled and original order.
  const entries = data.ids.map((id) => {
    const track = available.get(id);
    return track && (!data.downloadsOnly || isDownloaded(track)) ? { ...track } : undefined;
  });
  const present = (track: LocalTrack | undefined): track is LocalTrack => !!track;
  const original = entries.filter(present);
  const active = data.order.map((i) => entries[i]).filter(present);
  const selected = entries[data.order[data.currentIndex]];
  return { original, active, currentIndex: selected ? active.indexOf(selected) : -1 };
}

export class PlaybackPersistence {
  private lastRevision = -1;
  private lastStatus?: PlayerStateSnapshot['status'];
  private lastPosition = 0;
  private ready = false;

  constructor(private engine: Html5AudioEngine) {}

  restore(tracks: LocalTrack[]): boolean {
    try {
      const data: SavedQueue = JSON.parse(localStorage.getItem(QUEUE) ?? 'null');
      const queue = decodeQueue(data, tracks);
      if (!queue) return false;
      let position;
      try {
        position = JSON.parse(localStorage.getItem(POSITION) ?? 'null');
      } catch { /* Keep a valid queue even when the position is corrupt. */ }
      const track = queue.active[queue.currentIndex];
      const seconds = track && position?.id === track.id && Number.isFinite(position.seconds)
        ? Math.max(0, position.seconds) : 0;
      this.engine.restoreQueue(data, queue, seconds);
      return data.downloadsOnly;
    } catch {
      return false;
    } finally {
      this.ready = true;
    }
  }

  save(state: PlayerStateSnapshot, downloadsOnly: boolean, flush = false): void {
    if (!this.ready) return;
    const revision = this.engine.queueRevision;
    const now = performance.now();
    const changed = this.lastRevision !== revision;
    if (!changed && !flush && this.lastStatus === state.status &&
        (state.status !== 'playing' || now - this.lastPosition < 5000)) return;
    try {
      if (changed) {
        localStorage.setItem(QUEUE, JSON.stringify(this.engine.queueSnapshot(downloadsOnly)));
        this.lastRevision = revision;
      }
      if (state.currentTrack) {
        localStorage.setItem(POSITION, JSON.stringify({ id: state.currentTrack.id, seconds: state.currentTime }));
      } else {
        localStorage.removeItem(POSITION);
      }
    } catch {
      // Storage may be full or unavailable. Playback must continue.
      this.lastRevision = revision;
    }
    this.lastStatus = state.status;
    this.lastPosition = now;
  }

  clear(): void {
    this.lastRevision = -1;
    try {
      localStorage.removeItem(QUEUE);
      localStorage.removeItem(POSITION);
    } catch { /* Storage disabled. */ }
  }
}
