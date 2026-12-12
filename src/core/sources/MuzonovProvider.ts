import { muzonovId } from '../../../relay/muzonov-id.js';
import type { ExternalTrackCandidate } from '../types';
import { buildRelayHeaders, type ISourceProvider, type SourceConfig } from './ISourceProvider';

interface RelaySearchResponse {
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

export class MuzonovProvider implements ISourceProvider {
  readonly id = 'muzonov';
  readonly name = 'Muzonov.net (MP3)';
  readonly requiresRelay = true;

  async search(query: string, config: SourceConfig, signal?: AbortSignal): Promise<ExternalTrackCandidate[]> {
    const relay = config.relayUrl.trim().replace(/\/+$/, '');
    if (!relay) {
      throw new Error('Укажите URL прокси-адаптера (Relay) в ⚙️ Настройках');
    }

    const url = `${relay}/api/muzonov/search?q=${encodeURIComponent(query)}`;
    const res = await fetch(url, { signal, headers: buildRelayHeaders(config), redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
    const data = (await res.json()) as RelaySearchResponse;
    if (!res.ok || data.error) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    return Promise.all((data.tracks || []).map(async (t) => ({
      id: await muzonovId(t.downloadUrl),
      sourceId: this.id,
      sourceName: 'Muzonov',
      title: t.title,
      artist: t.artist,
      album: '',
      durationSec: t.durationSec || 0,
      coverUrl: t.coverUrl || '',
      downloadUrl: t.downloadUrl,
    })));
  }

  buildDownloadRequestUrl(candidate: ExternalTrackCandidate, config: SourceConfig): string {
    const relay = config.relayUrl.trim().replace(/\/+$/, '');
    return `${relay}/api/muzonov/download?url=${encodeURIComponent(candidate.downloadUrl)}`;
  }
}
