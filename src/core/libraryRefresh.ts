// A request arriving during a read invalidates it. Publish only complete snapshots.
export function libraryRefresh<T>(read: () => Promise<T>, publish: (snapshot: T, syncQueue: boolean, downloadsOnly: boolean) => void) {
  let active: Promise<void> | undefined;
  let dirty = false;
  let sync = false;
  let fullRender = false;
  async function drain() {
    try {
      while (dirty) {
        dirty = false;
        let snapshot: T;
        try { snapshot = await read(); }
        catch (error) {
          if (dirty) continue;
          throw error;
        }
        if (dirty) continue;
        const requested = sync;
        sync = false;
        const downloadsOnly = !fullRender;
        fullRender = false;
        publish(snapshot, requested, downloadsOnly);
      }
    } finally {
      active = undefined;
      fullRender = false;
      sync = false;
    }
  }
  return (syncQueue = false, change: 'all' | 'download' = 'all') => {
    fullRender ||= change === 'all';
    dirty = true;
    sync ||= syncQueue;
    return active ??= Promise.resolve().then(drain);
  };
}
