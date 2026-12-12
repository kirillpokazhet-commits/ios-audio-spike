import { readZipEntries, type ZipReadEntry } from '../backup/zipUtil';

const audioExtension = /\.(mp3|m4a|wav|flac|aac)$/i;

export function archiveFileName(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? '';
}

function coverPriority(entry: ZipReadEntry): number {
  const name = archiveFileName(entry.name).toLowerCase();
  if (name === 'cover.jpg' || name === 'cover.jpeg') return 0;
  if (name === 'folder.jpg' || name === 'folder.jpeg') return 1;
  return name.endsWith('.png') ? 2 : Infinity;
}

export async function openAlbumArchive(file: Blob) {
  const entries = await readZipEntries(file);
  if (entries.some((entry) => /(^|\/)(playlists-backup|gem-part)\.json$/.test(entry.name))) {
    throw new Error('Для резервной копии выберите «Восстановить» в настройках');
  }
  const folderOf = (entry: ZipReadEntry) => entry.name.replaceAll('\\', '/').split('/').slice(0, -1).join('/');
  const covers = new Map<string, ZipReadEntry>();
  for (const entry of entries) {
    const name = entry.name.replaceAll('\\', '/');
    if (name.startsWith('__MACOSX/') || archiveFileName(name).startsWith('._')) continue;
    const folder = folderOf(entry);
    const existing = covers.get(folder);
    if (coverPriority(entry) < (existing ? coverPriority(existing) : Infinity)) covers.set(folder, entry);
  }

  // Обложка одной папки читается только один раз и только когда нужна.
  const loaded = new Map<string, Promise<Blob | undefined>>();
  return {
    audio: entries.filter((entry) => {
      const path = entry.name.replaceAll('\\', '/');
      const name = archiveFileName(path);
      return !path.startsWith('__MACOSX/') && !name.startsWith('._') && audioExtension.test(name);
    }),
    coverFor(entry: ZipReadEntry): Promise<Blob | undefined> {
      const folder = folderOf(entry);
      const cover = covers.get(folder);
      if (!cover) return Promise.resolve(undefined);
      const cached = loaded.get(folder);
      if (cached) return cached;
      const image = cover.getBlob(/\.png$/i.test(cover.name) ? 'image/png' : 'image/jpeg').catch(() => undefined);
      loaded.set(folder, image);
      return image;
    },
  };
}
