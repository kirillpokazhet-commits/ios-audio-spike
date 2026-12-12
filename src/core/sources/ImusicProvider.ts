import type { ExternalTrackCandidate } from '../types';
import { buildRelayHeaders, type ISourceProvider, type SourceConfig } from './ISourceProvider';

interface RelaySearchResponse {
  tracks?: Array<{
    id: string;
    title: string;
    artist: string;
    album?: string;
    durationSec?: number;
    coverUrl?: string;
    downloadUrl: string;
  }>;
  error?: string;
}

export class ImusicProvider implements ISourceProvider {
  readonly id = 'imusic';
  readonly name = 'iMusic (two.imusic.fm)';
  readonly requiresRelay = true;

  async search(query: string, config: SourceConfig, signal?: AbortSignal): Promise<ExternalTrackCandidate[]> {
    return this.fetchTracks('search?q=' + encodeURIComponent(query), config, signal);
  }

  async getCollection(id: string, config: SourceConfig): Promise<ExternalTrackCandidate[]> {
    return this.fetchTracks('collection?id=' + encodeURIComponent(id), config, AbortSignal.timeout(15000));
  }

  private async fetchTracks(path: string, config: SourceConfig, signal?: AbortSignal): Promise<ExternalTrackCandidate[]> {
    const relay = config.relayUrl.trim().replace(/\/+$/, '');
    if (!relay) {
      throw new Error('Укажите URL прокси-адаптера (Relay) в настройках поиска для работы с two.imusic.fm');
    }

    const origin = (config.imusicOrigin || 'https://two.imusic.fm').trim().replace(/\/+$/, '');
    const url = `${relay}/api/imusic/${path}&origin=${encodeURIComponent(origin)}`;

    const res = await fetch(url, { signal, headers: buildRelayHeaders(config), redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (res.status === 404 && path.startsWith('collection?')) {
      throw new Error('Этот прокси не поддерживает подборки iMusic. Обновите Relay или выберите Audius.');
    }
    const data = (await res.json()) as RelaySearchResponse;
    if (!res.ok || data.error) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    return (data.tracks || []).map((t) => ({
      id: t.id,
      sourceId: this.id,
      sourceName: 'iMusic',
      title: t.title,
      artist: t.artist,
      album: t.album || '',
      durationSec: t.durationSec || 0,
      coverUrl: t.coverUrl || '',
      downloadUrl: t.downloadUrl,
    }));
  }

  buildDownloadRequestUrl(candidate: ExternalTrackCandidate, config: SourceConfig): string {
    const relay = config.relayUrl.trim().replace(/\/+$/, '');
    const origin = (config.imusicOrigin || 'https://two.imusic.fm').trim().replace(/\/+$/, '');
    return `${relay}/api/imusic/download?url=${encodeURIComponent(candidate.downloadUrl)}&origin=${encodeURIComponent(origin)}`;
  }
}
