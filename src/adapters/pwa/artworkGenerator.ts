import { ArtworkCache } from './ArtworkCache';

/**
 * Генерирует локальную квадратную PNG-обложку 512x512 в памяти (Blob URL),
 * чтобы экран блокировки iOS отображал обложку даже в авиарежиме.
 */
const artworkCache = new ArtworkCache(4);

export function clearOfflineArtwork(): void { artworkCache.clear(); }

const PALETTES: Array<[string, string]> = [
  ['#4f46e5', '#06b6d4'],
  ['#db2777', '#f97316'],
  ['#059669', '#0ea5e9'],
  ['#7c3aed', '#ec4899'],
  ['#d97706', '#ef4444'],
];

export async function getOfflineArtworkUrl(trackId: string, index: number, title: string): Promise<string> {
  const key = JSON.stringify([trackId, index, title]);
  artworkCache.pinned = key;
  return await artworkCache.get(key, () => drawArtwork(index, title)) ?? '';
}

async function drawArtwork(index: number, title: string): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const [c1, c2] = PALETTES[index % PALETTES.length];
  const grad = ctx.createLinearGradient(0, 0, 512, 512);
  grad.addColorStop(0, c1);
  grad.addColorStop(1, c2);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 512);

  // Subtle dark overlay for legibility
  ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
  ctx.fillRect(0, 0, 512, 512);

  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.font = 'bold 130px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillText(`#${index + 1}`, 256, 250);

  ctx.font = '600 32px -apple-system, BlinkMacSystemFont, sans-serif';
  const shortTitle = title.length > 22 ? `${title.slice(0, 21)}…` : title;
  ctx.fillText(shortTitle, 256, 330);

  ctx.font = '500 22px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
  ctx.fillText('Моя музыка', 256, 390);

  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
}
