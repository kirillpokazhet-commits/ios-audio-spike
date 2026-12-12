import type { IStoragePort } from '../ports/IStoragePort';
import type { ExternalTrackCandidate, LocalTrack } from '../types';
import type { ISourceProvider, SourceConfig } from './ISourceProvider';
import { fetchEnrichedCover } from './metadataEnricher';
import { sourceFields } from './remoteTrack';
import { diagLog } from '../logger';

export interface DownloadProgress {
  loadedBytes: number;
  totalBytes: number;
  percent: number | null;
}

export interface DownloadResult {
  track: LocalTrack;
  duplicate: boolean;
}

export async function downloadCandidateToLibrary(
  candidate: ExternalTrackCandidate,
  provider: ISourceProvider,
  config: SourceConfig,
  storage: IStoragePort,
  onProgress?: (p: DownloadProgress) => void,
  trackId?: string
): Promise<DownloadResult> {
  if (provider.requiresRelay && !config.relayUrl.trim()) throw new Error('Укажите Relay URL в настройках');
  const url = provider.buildDownloadRequestUrl(candidate, config);
  diagLog.log('SEARCH', `Скачивание "${candidate.artist} — ${candidate.title}" (${provider.name})...`);

  // Параллельно запускаем обогащение HD-обложки и скачивание MP3
  const coverPromise = fetchEnrichedCover(candidate.artist, candidate.title);

  const res = await fetch(url);
  if (!res.ok) {
    let serverMsg = `HTTP ${res.status}`;
    try {
      const errJson = (await res.json()) as { error?: string };
      if (errJson?.error) serverMsg = errJson.error;
    } catch {
      // ignore non-json error
    }
    throw new Error(serverMsg);
  }

  const totalBytes = Number(res.headers.get('content-length') || 0);
  const contentType = res.headers.get('content-type') || 'audio/mpeg';
  if (contentType.toLowerCase().includes('text/html')) {
    throw new Error('Источник вернул HTML-страницу вместо аудиофайла. Попробуйте другой вариант.');
  }

  let audioBlob: Blob;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: BlobPart[] = [];
    let loadedBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loadedBytes += value.byteLength;
        onProgress?.({
          loadedBytes,
          totalBytes,
          percent: totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : null,
        });
      }
    }
    audioBlob = new Blob(chunks, { type: contentType.split(';')[0].trim() || 'audio/mpeg' });
  } else {
    audioBlob = await res.blob();
  }

  const enriched = await coverPromise;
  let coverBlob = enriched.coverBlob;
  if (!coverBlob && candidate.coverUrl) {
    try {
      const image = await fetch(candidate.coverUrl);
      if (image.ok && image.headers.get('content-type')?.startsWith('image/')) coverBlob = await image.blob();
    } catch {
      // Отсутствие обложки не должно мешать скачиванию.
    }
  }
  const safeBase = `${candidate.artist} - ${candidate.title}`.replace(/[\\/:*?"<>|]+/g, '').trim() || 'track';
  const id = crypto.randomUUID ? crypto.randomUUID() : `dl-${Date.now()}-${Math.random()}`;
  const mime = audioBlob.type || 'audio/mpeg';
  const ext = /mp4|m4a/.test(mime) ? 'm4a' : mime.match(/webm|wav|flac|ogg|aac/)?.[0] ?? 'mp3';
  const fileName = `${safeBase}.${ext}`;
  if (trackId) {
    const track = await storage.attachDownloadedFileToTrack(trackId, audioBlob, fileName, mime, coverBlob);
    return { track, duplicate: false };
  }
  const saved = await storage.saveAudioFile(
    audioBlob,
    {
      id,
      ...sourceFields(candidate),
      title: candidate.title,
      artist: candidate.artist,
      album: enriched.album || candidate.album || provider.name,
      fileName,
      mimeType: mime,
      durationSec: candidate.durationSec,
    },
    coverBlob
  );
  return { track: saved, duplicate: saved.id !== id };
}
