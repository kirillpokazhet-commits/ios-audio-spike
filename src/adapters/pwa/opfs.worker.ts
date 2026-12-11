/// <reference lib="webworker" />

type WorkerRequest =
  | { id: string; type: 'write'; dirName: string; fileName: string; blob: Blob }
  | { id: string; type: 'delete'; dirName: string; fileName: string }
  | { id: string; type: 'clear'; dirName: string };

type WorkerResponse =
  | { id: string; ok: true; sizeBytes?: number }
  | { id: string; ok: false; error: string };

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  try {
    const root = await navigator.storage.getDirectory();

    if (req.type === 'write') {
      const dir = await root.getDirectoryHandle(req.dirName, { create: true });
      const fileHandle = await dir.getFileHandle(req.fileName, { create: true });

      let totalWritten = 0;

      if (typeof fileHandle.createSyncAccessHandle === 'function') {
        const accessHandle = await fileHandle.createSyncAccessHandle();
        try {
          accessHandle.truncate(0);
          if (typeof req.blob.stream === 'function') {
            const reader = req.blob.stream().getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                accessHandle.write(value, { at: totalWritten });
                totalWritten += value.byteLength;
              }
            }
          } else {
            const buf = await req.blob.arrayBuffer();
            accessHandle.write(new Uint8Array(buf), { at: 0 });
            totalWritten = buf.byteLength;
          }
          accessHandle.flush();
        } finally {
          accessHandle.close();
        }
      } else {
        // Fallback для окружений без createSyncAccessHandle
        const writable = await fileHandle.createWritable();
        await writable.write(req.blob);
        await writable.close();
        totalWritten = req.blob.size;
      }

      const res: WorkerResponse = { id: req.id, ok: true, sizeBytes: totalWritten };
      self.postMessage(res);
      return;
    }

    if (req.type === 'delete') {
      try {
        const dir = await root.getDirectoryHandle(req.dirName, { create: false });
        await dir.removeEntry(req.fileName);
      } catch {
        // Ignore if file already absent
      }
      const res: WorkerResponse = { id: req.id, ok: true };
      self.postMessage(res);
      return;
    }

    if (req.type === 'clear') {
      try {
        await root.removeEntry(req.dirName, { recursive: true });
      } catch {
        // Ignore if directory already absent
      }
      const res: WorkerResponse = { id: req.id, ok: true };
      self.postMessage(res);
      return;
    }
  } catch (err) {
    const res: WorkerResponse = {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(res);
  }
};
