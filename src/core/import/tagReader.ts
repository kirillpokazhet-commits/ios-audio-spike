export interface AudioTags {
  title?: string;
  artist?: string;
  album?: string;
  durationSec?: number;
  coverBlob?: Blob;
}

export function cleanTag(value: string | undefined): string | undefined {
  return value?.replace(/\s*(?:\[\s*(?:imusic\.fm|zaycev\.net|mp3)\s*\]|\(\s*(?:imusic\.fm|zaycev\.net|mp3)\s*\))/giu, '').trim() || undefined;
}

export async function readAudioTags(file: Blob): Promise<AudioTags> {
  try {
    const { parseBlob, selectCover } = await import('music-metadata');
    const { common, format } = await parseBlob(file, { duration: true });
    const cover = selectCover(common.picture);
    const duration = format.duration || format.containerDuration || 0;
    return {
      title: cleanTag(common.title),
      artist: cleanTag(common.artist),
      album: cleanTag(common.album),
      durationSec: duration > 0 && Number.isFinite(duration) ? duration : undefined,
      coverBlob: cover?.data.length ? new Blob([new Uint8Array(cover.data)], { type: cover.format }) : undefined,
    };
  } catch {
    // Неподдерживаемые или повреждённые теги не мешают импорту аудио.
    return {};
  }
}
