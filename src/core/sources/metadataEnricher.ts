/**
 * Обогащение метаданных и загрузка HD-обложки через открытый iTunes Search API (CORS-friendly, $0, без ключей).
 */
export async function fetchEnrichedCover(
  artist: string,
  title: string,
  signal: AbortSignal
): Promise<{ coverBlob: Blob | null; album?: string }> {
  try {
    const term = `${artist} ${title}`.trim();
    if (!term) return { coverBlob: null };

    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=1`;
    const res = await fetch(url, { signal });
    if (!res.ok) return { coverBlob: null };

    const data = (await res.json()) as {
      results?: Array<{ artworkUrl100?: string; collectionName?: string }>;
    };
    const item = data.results?.[0];
    if (!item?.artworkUrl100) return { coverBlob: null };

    const hdUrl = item.artworkUrl100.replace('100x100bb', '600x600bb');
    const imgRes = await fetch(hdUrl, { signal });
    if (!imgRes.ok) return { coverBlob: null, album: item.collectionName };

    const coverBlob = await imgRes.blob();
    return { coverBlob, album: item.collectionName };
  } catch {
    return { coverBlob: null };
  }
}
