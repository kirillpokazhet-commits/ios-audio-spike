import type { ExternalTrackCandidate } from '../types';

export interface SourceConfig {
  relayUrl: string;
  relayToken: string;
  imusicOrigin: string;
}

export function buildRelayHeaders(config: SourceConfig): HeadersInit {
  const token = config.relayToken.trim();
  return token ? { 'X-Personal-Token': token } : {};
}

export function appendRelayToken(url: string, config: SourceConfig): string {
  const token = config.relayToken.trim();
  if (!token) return url;
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}

export interface ISourceProvider {
  readonly id: string;
  readonly name: string;
  readonly requiresRelay: boolean;
  search(query: string, config: SourceConfig, signal?: AbortSignal): Promise<ExternalTrackCandidate[]>;
  buildDownloadRequestUrl(candidate: ExternalTrackCandidate, config: SourceConfig): string;
}
