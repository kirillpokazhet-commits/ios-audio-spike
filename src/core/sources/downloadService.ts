import type { IStoragePort } from '../ports/IStoragePort';
import type { ExternalTrackCandidate, LocalTrack } from '../types';
import { buildRelayHeaders, type ISourceProvider, type SourceConfig } from './ISourceProvider';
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

// Match the largest entry supported by backup/zipUtil. Stop unbounded chunked transfers too.
const MAX_DOWNLOAD = 1024 ** 3;

async function readAudio(res: Response, progress?: (p: DownloadProgress) => void): Promise<Blob> {
  if (res.status !== 200 && res.status !== 206) {
    const error = await res.json().catch(() => null);
    throw new Error(typeof error?.error === 'string' ? error.error : 'HTTP ' + res.status);
  }
  const mime = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim().toLowerCase();
  if (!/^(audio\/|video\/(mp4|webm)$|application\/(octet-stream|ogg)$)/.test(mime)) {
    throw new Error('Источник вернул неподдерживаемый формат вместо аудио');
  }
  const partial = 'Источник передал только часть файла. Повторите загрузку.';
  const range = res.headers.get('content-range');
  const length = res.headers.get('content-length');
  let totalBytes = Number(length ?? 0);
  if (length !== null && (!Number.isSafeInteger(totalBytes) || totalBytes <= 0)) throw new Error(partial);
  if (res.status === 206 || range !== null) {
    const match = /^bytes 0-(\d+)\/(\d+)$/i.exec(range ?? '');
    if (!match || !Number.isSafeInteger(+match[2]) || +match[1] + 1 !== +match[2] ||
        (length !== null && totalBytes !== +match[2])) throw new Error(partial);
    totalBytes = +match[2];
  }
  if (!res.body) throw new Error(partial);
  if (totalBytes > MAX_DOWNLOAD) {
    await res.body.cancel().catch(() => {});
    throw new Error('Файл превышает 1 ГиБ');
  }
  let loadedBytes = 0;
  const stream = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loadedBytes += chunk.length;
      if (loadedBytes > MAX_DOWNLOAD) throw new Error('Файл превышает 1 ГиБ');
      if (totalBytes && loadedBytes > totalBytes) throw new Error(partial);
      progress?.({ loadedBytes, totalBytes, percent: totalBytes ? Math.floor(loadedBytes / totalBytes * 100) : null });
      controller.enqueue(chunk);
    },
  }));
  const file = await new Response(stream).blob();
  if (!file.size || (totalBytes && totalBytes !== file.size)) throw new Error(partial);
  const header = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const signature = String.fromCharCode(...header);
  if (!(/^(ID3|OggS|fLaC|RIFF|FORM|.{4}ftyp|\x1a\x45\xdf\xa3)/s.test(signature) ||
        (header[0] === 255 && (header[1] & 224) === 224))) {
    throw new Error('Не удалось распознать аудиофайл');
  }
  const audio = file.slice(0, file.size, mime);
  if (signature.startsWith('RIFF') && (signature.slice(8, 12) !== 'WAVE' ||
      new DataView(header.buffer).getUint32(4, true) + 8 > file.size)) throw new Error(partial);
  // A signature (especially an ID3 tag) alone is not evidence of any audio frames.
  try {
    const { parseBlob } = await import('music-metadata');
    const { format } = await parseBlob(audio, { duration: true, skipCovers: true });
    if (!format.codec || !format.sampleRate || !format.numberOfChannels ||
        !(Number(format.duration || format.containerDuration) > 0)) throw new Error(partial);
  } catch {
    throw new Error('Не удалось проверить аудиоданные. Повторите загрузку или выберите другой источник.');
  }
  return audio;
}

async function loadCover(candidate: ExternalTrackCandidate, signal: AbortSignal) {
  const enriched = await fetchEnrichedCover(candidate.artist, candidate.title, signal);
  if (!enriched.coverBlob && candidate.coverUrl && !signal.aborted) {
    try {
      const image = await fetch(candidate.coverUrl, { signal });
      if (image.ok && image.headers.get('content-type')?.startsWith('image/')) enriched.coverBlob = await image.blob();
    } catch {
      // Обложка опциональна.
    }
  }
  return enriched;
}

export async function downloadCandidateToLibrary(
  candidate: ExternalTrackCandidate,
  provider: ISourceProvider,
  config: SourceConfig,
  storage: IStoragePort,
  onProgress?: (p: DownloadProgress) => void,
  trackId?: string,
  signal?: AbortSignal,
  onSaving?: () => void
): Promise<DownloadResult> {
  if (provider.requiresRelay && !config.relayUrl.trim()) throw new Error('Укажите Relay URL в настройках');
  const url = provider.buildDownloadRequestUrl(candidate, { ...config, relayToken: '' });
  diagLog.log('SEARCH', 'Скачивание: ' + candidate.title);
  const audio = new AbortController();
  const cover = new AbortController();
  const cancel = () => { audio.abort(); cover.abort(); };
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  let idleTimer: ReturnType<typeof setTimeout>;
  const resetTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => audio.abort(), 30000);
  };
  resetTimer();
  const coverTimer = setTimeout(() => cover.abort(), 6000);
  const coverPromise = loadCover(candidate, cover.signal);
  let audioBlob: Blob;
  let enriched: Awaited<typeof coverPromise>;
  try {
    const response = await fetch(url, {
      signal: audio.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      ...(provider.requiresRelay && { headers: buildRelayHeaders(config), redirect: 'error' }),
    });
    audioBlob = await readAudio(response, (p) => { resetTimer(); onProgress?.(p); });
    enriched = await coverPromise;
    signal?.throwIfAborted();
  } catch (error) {
    if (audio.signal.aborted && !signal?.aborted) throw new Error('Источник не отвечает. Повторите загрузку.');
    throw error;
  } finally {
    clearTimeout(idleTimer!);
    clearTimeout(coverTimer);
    signal?.removeEventListener('abort', cancel);
    cancel();
  }
  onSaving?.();
  const { coverBlob } = enriched;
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
