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

export function streamUrl(provider: ISourceProvider, candidate: ExternalTrackCandidate, config: SourceConfig) {
  const url = provider.buildDownloadRequestUrl(candidate, config);
  if (!provider.requiresRelay || !config.relayToken.trim()) return url;
  return getSignedUrl(url, config);
}

async function getSignedUrl(url: string, config: SourceConfig): Promise<string> {
  const base = config.relayUrl.trim().replace(/\/+$/, '');
  if (!url.startsWith(base + '/api/')) throw new Error('Неверный адрес потока');
  const target = url.slice(base.length);
  const response = await fetch(base + '/api/stream-ticket?target=' + encodeURIComponent(target), {
    signal: AbortSignal.timeout(10000), headers: buildRelayHeaders(config),
    redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
  });
  if (response.status === 401) throw new RelayAuthError('Проверьте личный токен в настройках.');
  if (!response.ok) throw new Error('Не удалось получить ссылку на трек');
  const data = await response.json();
  if (data.public === true) return url;
  if (!Number.isSafeInteger(data.expires) || !/^[0-9a-f]{64}$/.test(data.signature)) {
    throw new Error('Некорректная ссылка на трек');
  }
  return url + '&streamExp=' + data.expires + '&streamSig=' + data.signature;
}

export class RelayAuthError extends Error {}

export function needsNewTicket(src: string): boolean {
  if (!src || !src.includes('streamSig=')) return false;
  return Number(new URL(src).searchParams.get('streamExp')) <= Date.now() / 1000 + 60;
}

export interface ISourceProvider {
  readonly id: string;
  readonly name: string;
  readonly requiresRelay: boolean;
  search(query: string, config: SourceConfig, signal?: AbortSignal): Promise<ExternalTrackCandidate[]>;
  buildDownloadRequestUrl(candidate: ExternalTrackCandidate, config: SourceConfig): string;
}
