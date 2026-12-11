import type { ExternalTrackCandidate } from '../types';
import type { ISourceProvider, SourceConfig } from './ISourceProvider';

interface ArchiveSearchDoc {
  identifier: string;
  title?: string;
  creator?: string | string[];
}

interface ArchiveMetadataFile {
  name: string;
  format?: string;
  length?: string;
  title?: string;
}

/**
 * Открытый CORS-совместимый источник (Internet Archive Audio).
 * Работает напрямую из браузера iPhone вообще без прокси-воркера.
 */
export class InternetArchiveProvider implements ISourceProvider {
  readonly id = 'archive';
  readonly name = 'Internet Archive (без прокси)';
  readonly requiresRelay = false;

  async search(query: string, _config: SourceConfig, signal?: AbortSignal): Promise<ExternalTrackCandidate[]> {
    const q = `(${query}) AND mediatype:(audio) AND format:(VBR MP3)`;
    const url = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(q)}&fl[]=identifier&fl[]=title&fl[]=creator&rows=12&output=json`;
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`Archive.org HTTP ${res.status}`);

    const json = (await res.json()) as { response?: { docs?: ArchiveSearchDoc[] } };
    const docs = json.response?.docs || [];
    const results: ExternalTrackCandidate[] = [];

    for (const doc of docs.slice(0, 8)) {
      try {
        const metaRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`, { signal });
        if (!metaRes.ok) continue;
        const metaJson = (await metaRes.json()) as { result?: ArchiveMetadataFile[] };
        const mp3 = (metaJson.result || []).find((f) => f.name.toLowerCase().endsWith('.mp3'));
        if (!mp3) continue;

        const creator = Array.isArray(doc.creator) ? doc.creator[0] : doc.creator || 'Internet Archive';
        const dur = mp3.length ? Math.round(Number(mp3.length)) : 0;

        results.push({
          id: `archive:${doc.identifier}:${mp3.name}`,
          sourceId: this.id,
          sourceName: 'Archive.org',
          title: mp3.title || doc.title || mp3.name.replace(/\.mp3$/i, ''),
          artist: creator,
          album: doc.title || 'Internet Archive',
          durationSec: Number.isFinite(dur) ? dur : 0,
          coverUrl: `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`,
          downloadUrl: `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${encodeURIComponent(mp3.name)}`,
        });
      } catch {
        // skip broken item
      }
    }

    return results;
  }

  buildDownloadRequestUrl(candidate: ExternalTrackCandidate, _config: SourceConfig): string {
    return candidate.downloadUrl;
  }
}
