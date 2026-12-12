import { isDownloaded, type LocalTrack } from '../core/types';
import { esc, formatTime, formatBytes } from './format';
import { icon } from './icons';

export const sortOptions = { recent: 'Недавние', title: 'По названию (А–Я)', artist: 'По исполнителю (А–Я)' };
export type LibrarySort = keyof typeof sortOptions;
export type LibraryView = 'tracks' | 'artists' | 'albums';
const collator = new Intl.Collator('ru', { sensitivity: 'base', numeric: true });

export function artistName(track: LocalTrack): string {
  return track.artist.trim() || 'Неизвестный исполнитель';
}

export function artistKey(track: LocalTrack): string {
  return artistName(track).normalize('NFC').toLocaleLowerCase('ru');
}

function normalize(value: string): string {
  return value.trim().normalize('NFC').toLocaleLowerCase('ru').replace(/ё/g, 'е');
}

export function albumName(track: LocalTrack): string {
  return track.album?.trim() || 'Без альбома';
}

export function groupKey(track: LocalTrack, view: LibraryView): string {
  return view === 'albums' ? JSON.stringify([artistKey(track), normalize(track.album || '')]) : artistKey(track);
}

export function filterTracks(scope: LocalTrack[], filter: string): LocalTrack[] {
  const query = normalize(filter).replace(/\s+/g, ' ');
  if (!query) return scope.slice();
  const words = query.split(' ');
  return scope.filter(track => {
    const text = normalize([track.title, artistName(track), albumName(track)].join(' '));
    if (text.includes(query)) return true;
    // A multi-word query may span fields. "Song 12" must not match "Song 312".
    const tokens = text.split(/\s+/);
    return words.length > 1 && words.every(word => tokens.some(token => token.startsWith(word)));
  });
}

export function selectTracks(scope: LocalTrack[], group: string | null, filter: string, sort: LibrarySort, view: LibraryView = 'artists'): LocalTrack[] {
  const visible = group === null ? filterTracks(scope, filter) : scope.filter(track => groupKey(track, view) === group);
  return visible.sort((a, b) => sort === 'recent'
    ? b.addedAt - a.addedAt
    : collator.compare(a[sort], b[sort]) || collator.compare(a.title, b.title));
}

export function groupLibrary(visible: LocalTrack[], scope: LocalTrack[], view: LibraryView) {
  const matchingKeys = new Set(visible.map(track => groupKey(track, view)));
  const groups = new Map<string, { first: LocalTrack; count: number }>();
  for (const track of scope) {
    const key = groupKey(track, view);
    if (!matchingKeys.has(key)) continue;
    const group = groups.get(key);
    if (group) {
      group.count++;
      if (!group.first.coverOpfsPath && !group.first.remoteCoverUrl && (track.coverOpfsPath || track.remoteCoverUrl)) group.first = track;
    }
    else groups.set(key, { first: track, count: 1 });
  }
  return [...groups.entries()].sort(([, a], [, b]) =>
    (view === 'albums' && collator.compare(albumName(a.first), albumName(b.first))) ||
    collator.compare(artistName(a.first), artistName(b.first)));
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
