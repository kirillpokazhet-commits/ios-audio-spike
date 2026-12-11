import type { ExternalTrackCandidate } from '../types';

/**
 * Нормализация текста трека для выявления дубликатов:
 * убирает типовые шумовые приписки вроде (Official Audio), [Lyrics], (HQ), пробелы и пунктуацию.
 */
function normalizeKeyPart(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\(\[\{]\s*(official\s*(music\s*)?(video|audio|visualizer|lyric\s*video)|lyrics?|hq|hd|320\s*kbps|mp3|full\s*version|audio)\s*[\)\]\}]/gi, ' ')
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .trim();
}

function candidateQualityScore(c: ExternalTrackCandidate): number {
  let score = 0;
  // Предпочитаем прямые рабочие потоки
  if (c.sourceId === 'imusic' && c.downloadUrl.includes('play_mp3.php')) score += 40;
  else if (c.sourceId === 'muzonov') score += 35;
  else if (c.sourceId === 'youtube') score += 30;
  else if (c.sourceId === 'audius') score += 25;
  else if (c.sourceId === 'imusic') score += 15; // play_song3.php (идёт через fallback)

  if (c.artist && !/unknown\s*artist/i.test(c.artist)) score += 15;
  if (c.coverUrl) score += 10;
  if (c.durationSec > 0) score += 5;
  return score;
}

/**
 * Убирает дубликаты треков внутри одного источника и между разными источниками.
 * Два трека считаются дублями, если совпадают нормализованные (artist + title)
 * и длительность отличается не более чем на 6 секунд (или не указана).
 */
export function deduplicateCandidates(items: ExternalTrackCandidate[]): ExternalTrackCandidate[] {
  const unique: Array<{ key: string; item: ExternalTrackCandidate; score: number }> = [];

  for (const item of items) {
    const normArtist = normalizeKeyPart(item.artist || '');
    const normTitle = normalizeKeyPart(item.title || '');

    // Если артист пустой или Unknown — группируем хотя бы по чистому названию
    const key =
      !normArtist || normArtist === 'unknown artist'
        ? `__title__:${normTitle}`
        : `${normArtist}|${normTitle}`;

    const score = candidateQualityScore(item);

    const existingIdx = unique.findIndex((entry) => {
      const sameKey =
        entry.key === key ||
        (entry.key.startsWith('__title__:') && normTitle && entry.key === `__title__:${normTitle}`) ||
        (key.startsWith('__title__:') && normTitle && entry.key.endsWith(`|${normTitle}`));

      if (!sameKey) return false;

      // Если у обоих известна длительность и разница > 6 сек — это разные версии (например, ремикс или sped up)
      if (entry.item.durationSec > 0 && item.durationSec > 0) {
        return Math.abs(entry.item.durationSec - item.durationSec) <= 6;
      }
      return true;
    });

    if (existingIdx === -1) {
      unique.push({ key, item, score });
    } else if (score > unique[existingIdx].score) {
      unique[existingIdx] = { key, item, score };
    }
  }

  return unique.map((u) => u.item);
}
