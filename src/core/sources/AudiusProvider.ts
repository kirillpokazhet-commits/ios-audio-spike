import type { ExternalTrackCandidate } from '../types';
import type { ISourceProvider, SourceConfig } from './ISourceProvider';

interface AudiusTrack {
  id: string;
  title: string;
  duration?: number;
  artwork?: { '150x150'?: string; '480x480'?: string };
  user?: { name?: string };
}

const AUDIUS_API = 'https://discoveryprovider.audius.co/v1';
const APP_NAME = 'personal_offline_music';

/**
 * Открытая музыкальная платформа Audius (официальный REST API с CORS, полные MP3 без прокси).
 */
export class AudiusProvider implements ISourceProvider {
  readonly id = 'audius';
  readonly name = 'Audius (без прокси)';
  readonly requiresRelay = false;

  async search(query: string, _config: SourceConfig, signal?: AbortSignal): Promise<ExternalTrackCandidate[]> {
    const url = `${AUDIUS_API}/tracks/search?query=${encodeURIComponent(query)}&app_name=${APP_NAME}`;
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`Audius HTTP ${res.status}`);

    const json = (await res.json()) as { data?: AudiusTrack[] };
    return (json.data || []).slice(0, 15).map((t) => ({
      id: `audius:${t.id}`,
      sourceId: this.id,
      sourceName: 'Audius',
      title: t.title,
      artist: t.user?.name || 'Audius Artist',
      album: '',
      durationSec: Math.round(Number(t.duration || 0)),
      coverUrl: t.artwork?.['480x480'] || t.artwork?.['150x150'] || '',
      downloadUrl: `${AUDIUS_API}/tracks/${encodeURIComponent(t.id)}/stream?app_name=${APP_NAME}`,
    }));
  }

  buildDownloadRequestUrl(candidate: ExternalTrackCandidate, _config: SourceConfig): string {
    return candidate.downloadUrl;
  }
}
