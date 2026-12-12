import { isDownloaded, type LocalTrack } from '../core/types';
import { esc, formatTime, formatBytes } from './format';
import { icon } from './icons';

export const sortOptions = { recent: 'Недавние', title: 'По названию (А–Я)', artist: 'По исполнителю (А–Я)' };
export type LibrarySort = keyof typeof sortOptions;
const collator = new Intl.Collator('ru', { sensitivity: 'base', numeric: true });

export function artistName(track: LocalTrack): string {
  return track.artist.trim() || 'Неизвестный исполнитель';
}

export function artistKey(track: LocalTrack): string {
  return artistName(track).normalize('NFC').toLocaleLowerCase('ru');
}

export function selectTracks(scope: LocalTrack[], artist: string | null, filter: string, sort: LibrarySort): LocalTrack[] {
  const q = filter.trim().toLowerCase();
  const visible = scope.filter((track) => artist !== null
    ? artistKey(track) === artist
    : !q || track.title.toLowerCase().includes(q) || track.artist.toLowerCase().includes(q));
  return visible.sort((a, b) => sort === 'recent'
    ? b.addedAt - a.addedAt
    : collator.compare(a[sort], b[sort]) || collator.compare(a.title, b.title));
}

export function groupArtists(visible: LocalTrack[], scope: LocalTrack[]) {
  const matchingKeys = new Set(visible.map(artistKey));
  const groups = new Map<string, { first: LocalTrack; count: number }>();
  for (const track of scope) {
    const key = artistKey(track);
    if (!matchingKeys.has(key)) continue;
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { first: track, count: 1 });
  }
  return [...groups.entries()].sort(([, a], [, b]) => collator.compare(artistName(a.first), artistName(b.first)));
}

export function trackCount(count: number): string {
  const last = count % 10;
  const suffix = count % 100 >= 11 && count % 100 <= 14 ? 'ов' : last === 1 ? '' : last >= 2 && last <= 4 ? 'а' : 'ов';
  return `${count} трек${suffix}`;
}

export function trackRow(track: LocalTrack, index: number, playlist: boolean, cover: string, status: string): string {
  const play = `${playlist ? 'data-play-pl-idx' : 'data-play-lib'}="${index}"`;
  const detail = playlist ? '' : ' · ' + (track.durationSec ? formatTime(track.durationSec) + ' · ' : '') +
    (isDownloaded(track) ? formatBytes(track.sizeBytes) : 'Онлайн');
  return `<div class="track-row" data-track-id="${esc(track.id)}">
    <div class="cover" ${play}>${cover}</div>
    <div class="track-meta" ${play} role="button" tabindex="0" aria-label="Слушать ${esc(track.title)}">
      <div class="track-title">${esc(track.title)}</div>
      <div class="track-sub">${esc(track.artist)}${detail}</div>
    </div>
    <div class="track-actions">
      ${status}
      <button class="sm" data-track-menu="${esc(track.id)}" aria-label="Действия с треком ${esc(track.title)}" aria-haspopup="dialog">${icon('more')}</button>
    </div>
  </div>`;
}
