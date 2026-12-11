/**
 * Генерирует локальную квадратную PNG-обложку 512x512 в памяти (Blob URL),
 * чтобы экран блокировки iOS отображал обложку даже в авиарежиме.
 */
const artworkCache = new Map<string, string>();

const PALETTES: Array<[string, string]> = [
  ['#4f46e5', '#06b6d4'],
  ['#db2777', '#f97316'],
  ['#059669', '#0ea5e9'],
  ['#7c3aed', '#ec4899'],
  ['#d97706', '#ef4444'],
];

export async function getOfflineArtworkUrl(trackId: string, index: number, title: string): Promise<string> {
  const existing = artworkCache.get(trackId);
  if (existing) return existing;

  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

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
  ctx.fillText('OFFLINE OPFS SPIKE', 256, 390);

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return '';

  const url = URL.createObjectURL(blob);
  artworkCache.set(trackId, url);
  return url;
}
