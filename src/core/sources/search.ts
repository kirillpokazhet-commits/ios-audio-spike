import type { ISourceProvider, SourceConfig } from './ISourceProvider';
import { deduplicateCandidates } from './dedupe';

export async function searchSources(
  providers: ISourceProvider[], id: string, query: string, config: SourceConfig, signal: AbortSignal
) {
  const selected = providers.filter((provider) => {
    if (id !== 'all') return provider.id === id;
    return config.relayUrl.trim() ? ['imusic', 'youtube', 'audius'].includes(provider.id) : !provider.requiresRelay;
  });

  const results = await Promise.allSettled(selected.map(async (provider) => {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, id !== 'all' ? 15000 : provider.id === 'youtube' ? 10000 : 5000);
    try {
      if (signal.aborted) return [];
      return await provider.search(query, config, controller.signal);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
    }
  }));
  if (signal.aborted) return { items: [], unavailable: [] };
  const items = deduplicateCandidates(results.flatMap((result) => result.status === 'fulfilled' ? result.value : []));
  const failure = results.find((result) => result.status === 'rejected');
  if (!items.length && failure?.status === 'rejected') {
    if (failure.reason?.name === 'AbortError') throw new Error('Поиск занял слишком много времени. Повторите запрос.');
    throw failure.reason;
  }
  const unavailable = selected.filter((_, index) => results[index].status === 'rejected')
    .map(provider => provider.name || provider.id);
  return { items, unavailable };
}
