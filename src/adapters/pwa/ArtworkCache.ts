/** Owns blob URLs. A deleted or superseded read must never publish a stale URL. */
export class ArtworkCache {
  private urls = new Map<string, string>();
  private pending = new Map<string, Promise<string | null>>();
  pinned?: string;

  constructor(private readonly capacity: number) {}

  peek(id: string): string | undefined {
    const url = this.urls.get(id);
    if (url) {
      this.urls.delete(id);
      this.urls.set(id, url);
    }
    return url;
  }

  get(id: string, read: () => Promise<Blob | null>): Promise<string | null> {
    const cached = this.peek(id);
    if (cached) return Promise.resolve(cached);
    const loading = this.pending.get(id);
    if (loading) return loading;
    const task = Promise.resolve().then(read).then((blob) => {
      if (!blob || this.pending.get(id) !== task) return null;
      const url = URL.createObjectURL(blob);
      this.urls.set(id, url);
      if (this.urls.size > this.capacity) {
        for (const key of this.urls.keys()) {
          if (key !== this.pinned) {
            this.delete(key);
            break;
          }
        }
      }
      return this.urls.has(id) ? url : null;
    }).finally(() => {
      if (this.pending.get(id) === task) this.pending.delete(id);
    });
    this.pending.set(id, task);
    return task;
  }

  delete(id: string): void {
    this.pending.delete(id);
    const url = this.urls.get(id);
    if (url) URL.revokeObjectURL(url);
    this.urls.delete(id);
  }

  clear(): void {
    this.pending.clear();
    this.pinned = undefined;
    for (const id of this.urls.keys()) this.delete(id);
  }
}
