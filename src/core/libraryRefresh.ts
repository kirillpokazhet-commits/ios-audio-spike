// A request arriving during a read invalidates it. Publish only complete snapshots.
export function libraryRefresh<T>(read: () => Promise<T>, publish: (snapshot: T, syncQueue: boolean) => void) {
  let active: Promise<void> | undefined;
  let dirty = false;
  let sync = false;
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
        publish(snapshot, requested);
      }
    } finally {
      active = undefined;
      sync = false;
    }
  }
  return (syncQueue = false) => {
    dirty = true;
    sync ||= syncQueue;
    return active ??= Promise.resolve().then(drain);
  };
}
