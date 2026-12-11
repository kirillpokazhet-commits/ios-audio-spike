import type { ExternalTrackCandidate } from '../types';

export interface SourceConfig {
  relayUrl: string;
  imusicOrigin: string;
}

export interface ISourceProvider {
  readonly id: string;
  readonly name: string;
  readonly requiresRelay: boolean;
  search(query: string, config: SourceConfig, signal?: AbortSignal): Promise<ExternalTrackCandidate[]>;
  buildDownloadRequestUrl(candidate: ExternalTrackCandidate, config: SourceConfig): string;
}
