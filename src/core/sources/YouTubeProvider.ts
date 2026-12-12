import type { ExternalTrackCandidate } from '../types';
import { buildRelayHeaders, type ISourceProvider, type SourceConfig } from './ISourceProvider';

interface YtSearchResponse {
  tracks?: Array<{
    id: string;
    title: string;
    artist: string;
    durationSec?: number;
    coverUrl?: string;
    downloadUrl: string;
  }>;
  error?: string;
}

export class YouTubeProvider implements ISourceProvider {
  readonly id = 'youtube';
  readonly name = 'YouTube Music (через Relay)';
  readonly requiresRelay = true;

  async search(query: string, config: SourceConfig, signal?: AbortSignal): Promise<ExternalTrackCandidate[]> {
    const relay = config.relayUrl.trim().replace(/\/+$/, '');
    if (!relay) {
      throw new Error('Укажите URL прокси-адаптера (Relay) в ⚙️ Настройках');
    }

    const url = `${relay}/api/yt/search?q=${encodeURIComponent(query)}`;
    const res = await fetch(url, { signal, headers: buildRelayHeaders(config), redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
    const data = (await res.json()) as YtSearchResponse;
    if (!res.ok || data.error) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    return (data.tracks || []).map((t) => ({
      id: t.id,
      sourceId: this.id,
      sourceName: 'YouTube',
      title: t.title,
      artist: t.artist,
      album: '',
      durationSec: t.durationSec || 0,
      coverUrl: t.coverUrl || '',
      downloadUrl: t.downloadUrl,
    }));
  }

  buildDownloadRequestUrl(candidate: ExternalTrackCandidate, config: SourceConfig): string {
    const relay = config.relayUrl.trim().replace(/\/+$/, '');
    const videoId = candidate.id.replace(/^yt:/, '');
    return `${relay}/api/yt/download?id=${encodeURIComponent(videoId)}`;
  }
}
