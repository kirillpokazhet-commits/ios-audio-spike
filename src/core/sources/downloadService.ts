import type { IStoragePort } from '../ports/IStoragePort';
import type { ExternalTrackCandidate, LocalTrack } from '../types';
import type { ISourceProvider, SourceConfig } from './ISourceProvider';
import { fetchEnrichedCover } from './metadataEnricher';
import { computeBlobSha256 } from '../hash';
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
  onProgress?: (p: DownloadProgress) => void
): Promise<DownloadResult> {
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

  const sha256 = await computeBlobSha256(audioBlob);
  if (sha256) {
    const existing = await storage.findTrackBySha256(sha256);
    if (existing) {
      diagLog.log(
        'OPFS',
        `Скачанный трек "${candidate.artist} — ${candidate.title}" совпал по SHA-256 с "${existing.artist} — ${existing.title}"`
      );
      return { track: existing, duplicate: true };
    }
  }

  const { coverBlob, album } = await coverPromise;
  const safeBase = `${candidate.artist} - ${candidate.title}`.replace(/[\\/:*?"<>|]+/g, '').trim() || 'track';
  const id = crypto.randomUUID ? crypto.randomUUID() : `dl-${Date.now()}-${Math.random()}`;
  const mime = audioBlob.type || 'audio/mpeg';
  const ext = mime.includes('mp4') || mime.includes('m4a') ? '.m4a' : mime.includes('webm') ? '.webm' : '.mp3';

  const saved = await storage.saveAudioFile(
    audioBlob,
    {
      id,
      sourceTrackId: candidate.id,
      sha256,
      title: candidate.title,
      artist: candidate.artist,
      album: album || candidate.album || provider.name,
      fileName: `${safeBase}${ext}`,
      mimeType: mime,
      durationSec: candidate.durationSec,
    },
    coverBlob
  );
  return { track: saved, duplicate: false };
}
