import { hashChunks } from '../../core/hashChunks';

self.onmessage = async (event: MessageEvent<Blob>) => {
  try {
    self.postMessage(await hashChunks(event.data));
  } catch {
    self.postMessage(null);
  }
};
