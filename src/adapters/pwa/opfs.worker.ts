/// <reference lib="webworker" />

type WorkerRequest =
  | { id: string; type: 'write'; dirName: string; fileName: string; blob: Blob }
  | { id: string; type: 'delete'; dirName: string; fileName: string };

type WorkerResponse =
  | { id: string; ok: true; sizeBytes?: number }
  | { id: string; ok: false; name: string; error: string };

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
          const reader = req.blob.stream().getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            let offset = 0;
            while (offset < value.length) {
              const count = accessHandle.write(value.subarray(offset), { at: totalWritten });
              if (!count) throw new Error('Не удалось записать блок в OPFS');
              offset += count;
              totalWritten += count;
            }
          }
          accessHandle.flush();
          if (accessHandle.getSize() !== req.blob.size) throw new Error('Записана только часть файла');
        } finally {
          accessHandle.close();
        }
      } else {
        // Fallback для окружений без createSyncAccessHandle
        const writable = await fileHandle.createWritable();
        try {
          await writable.write(req.blob);
          await writable.close();
          totalWritten = (await fileHandle.getFile()).size;
        } catch (error) {
          await writable.abort().catch(() => {});
          throw error;
        }
      }

      if (totalWritten !== req.blob.size) throw new Error('Файл записан не полностью');
      const res: WorkerResponse = { id: req.id, ok: true, sizeBytes: totalWritten };
      self.postMessage(res);
      return;
    }

    if (req.type === 'delete') {
      try {
        const dir = await root.getDirectoryHandle(req.dirName, { create: false });
        await dir.removeEntry(req.fileName);
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
      }
      self.postMessage({ id: req.id, ok: true });
    }
  } catch (err) {
    const res: WorkerResponse = {
      id: req.id,
      ok: false,
      name: err instanceof Error || err instanceof DOMException ? err.name : 'Error',
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(res);
  }
};
