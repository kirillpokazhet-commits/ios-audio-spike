import type { DiagnosticLogEntry } from './types';

const STORAGE_KEY = 'ios_audio_spike_logs_v1';
const MAX_LOGS = 200;

type LogListener = (entries: DiagnosticLogEntry[]) => void;

class DiagnosticLogger {
  private entries: DiagnosticLogEntry[] = [];
  private listeners = new Set<LogListener>();

  constructor() {
    this.restore();
  }

  private restore(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.entries = parsed.slice(-MAX_LOGS);
        }
      }
    } catch {
      this.entries = [];
    }
  }

  private persist(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.entries.slice(-MAX_LOGS)));
    } catch {
      // Ignore storage errors in private mode
    }
  }

  log(category: DiagnosticLogEntry['category'], message: string): void {
    const now = new Date();
    const pad = (n: number, len = 2) => String(n).padStart(len, '0');
    const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
    const entry: DiagnosticLogEntry = {
      ts: now.getTime(),
      timeStr,
      visibility: typeof document !== 'undefined' ? document.visibilityState : 'visible',
      category,
      message,
    };

    this.entries.push(entry);
    if (this.entries.length > MAX_LOGS) {
      this.entries = this.entries.slice(-MAX_LOGS);
    }
    this.persist();
    this.notify();
  }

  getEntries(): DiagnosticLogEntry[] {
    return this.entries;
  }

  clear(): void {
    this.entries = [];
    this.persist();
    this.notify();
  }

  exportText(): string {
    return this.entries
      .map((e) => `[${e.timeStr}] [${e.visibility === 'hidden' ? 'LOCKED/BG' : 'FG'}] [${e.category}] ${e.message}`)
      .join('\n');
  }

  subscribe(listener: LogListener): () => void {
    this.listeners.add(listener);
    listener(this.entries);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener(this.entries);
    }
  }
}

export const diagLog = new DiagnosticLogger();
