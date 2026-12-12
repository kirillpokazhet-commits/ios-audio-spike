import type { LocalTrack, Playlist } from '../core/types';
import { type LibraryView, type LibrarySort, sortOptions, artistName, albumName, trackCount } from './library';
import { esc } from './format';
import { icon } from './icons';

interface LibraryPage {
  scope: LocalTrack[];
  visible: LocalTrack[];
  libraryView: LibraryView;
  librarySort: LibrarySort;
  libraryFilter: string;
  filterOpen: boolean;
  detail: boolean;
  results: string;
}

export function libraryPage({ scope, visible, libraryView, librarySort, libraryFilter, filterOpen, detail, results }: LibraryPage): string {
  const grouped = libraryView !== 'tracks' && !detail;
  const albums = libraryView === 'albums';

  return `
    <div class="page${detail ? ' artist-detail' : ''}">
      ${detail ? `
      <div class="action-bar artist-heading">
        <button id="btn-artist-back" class="sm">${icon('back')} Назад</button>
        <strong>${albums ? esc(albumName(visible[0])) + '<small>' + esc(artistName(visible[0])) + '</small>' : esc(artistName(visible[0]))}</strong>
      </div>` : `
      <button id="btn-home-open-search" class="home-search-btn" type="button">
        ${icon('search')}
        <span>Найти музыку...</span>
      </button>`}

      ${grouped || !scope.length ? '' : `<div class="action-bar">
        <button id="btn-play-all" class="primary" ${visible.length === 0 ? 'disabled' : ''}>${icon('play')} Слушать всё</button>
        <button id="btn-shuffle-all" ${visible.length === 0 ? 'disabled' : ''}>${icon('shuffle')} Вперемешку</button>
      </div>`}

      ${scope.length && !detail ? `
        <div class="library-tools">
          <div class="library-toolbar">
            <div class="library-segments" role="group" aria-label="Вид медиатеки">
              <button data-library-view="tracks" aria-pressed="${libraryView === 'tracks'}">Треки</button>
              <button data-library-view="artists" aria-pressed="${libraryView === 'artists'}">Исполнители</button>
              <button data-library-view="albums" aria-pressed="${albums}">Альбомы</button>
            </div>
            <span class="library-count">${trackCount(visible.length)}</span>
            ${grouped ? '' : `<label class="sort-picker" title="${sortOptions[librarySort]}">
              ${icon('sort')} <span>${librarySort === 'recent' ? 'Сортировка' : librarySort === 'title' ? 'Название' : 'Исполнитель'}</span>
              <select id="lib-sort" aria-label="Сортировка">
                ${Object.entries(sortOptions).map(([value, label]) =>
                  `<option value="${value}" ${librarySort === value ? 'selected' : ''}>${label}</option>`).join('')}
              </select>
            </label>`}
            <button id="lib-filter-toggle" aria-controls="lib-filter" aria-expanded="${filterOpen}" aria-label="Фильтр по трекам" title="Трек, исполнитель или альбом">${icon('filter')}</button>
          </div>
          <div class="filter-panel" ${filterOpen ? '' : 'inert'}>
            <div><input id="lib-filter" class="text-input" type="search" placeholder="Трек, исполнитель или альбом" aria-label="Поиск по моим трекам" value="${esc(libraryFilter)}" /></div>
          </div>
        </div>` : ''}

      <div id="library-results">${results}</div>
    </div>
  `;
}

export function playlistPage(pl: Playlist, filter: string, count: number, results: string): string {
    return `
      <div class="page playlist-detail">
        <div class="action-bar playlist-title">
          <button id="btn-pl-back" class="sm">${icon('back')} Назад</button>
          <strong style="font-size:17px;flex:1">${esc(pl.name)} <small id="pl-count" aria-live="polite">${trackCount(count)}</small></strong>
          ${!pl.isSystem ? `
            <button id="btn-pl-rename" class="sm" aria-label="Переименовать плейлист" title="Переименовать">${icon('edit')}</button>
            <button id="btn-pl-delete" class="sm danger" aria-label="Удалить плейлист" title="Удалить">${icon('trash')}</button>` : ''}
        </div>
        ${!pl.isSystem ? `<form id="pl-rename-form" hidden>
          <input id="pl-rename-input" class="text-input" value="${esc(pl.name)}" aria-label="Новое название плейлиста" required />
          <button type="submit" class="primary" aria-label="Сохранить название">${icon('check')}</button>
          <button type="button" id="pl-rename-cancel" aria-label="Отменить">${icon('close')}</button>
        </form>` : ''}
        ${pl.trackIds.length ? `<input id="pl-filter" class="text-input" type="search" value="${esc(filter)}"
          placeholder="Найти в плейлисте" aria-label="Найти в плейлисте" />` : ''}
        ${pl.trackIds.length ? `<div class="action-bar">
          <button id="btn-pl-play" class="primary" ${!count ? 'disabled' : ''}>${icon('play')} Играть</button>
          <button id="btn-pl-shuffle" ${!count ? 'disabled' : ''}>${icon('shuffle')} Вперемешку</button>
        </div>` : ''}
        <div id="pl-results">${results}</div>
      </div>
    `;
}

export function playlistIndex(playlists: Playlist[]): string {
  return `
    <div class="page">
      <form class="input-row" id="pl-create">
        <input id="new-pl-name" class="text-input" type="text" required aria-label="Название нового плейлиста" placeholder="Название плейлиста" />
        <button id="btn-create-pl" class="primary">${icon('plus')} Создать</button>
      </form>
      <div class="track-list">
        ${playlists
          .map(
            (pl) => `
            <button class="pl-card" data-select-pl="${esc(pl.id)}">
              <span class="pl-art ${pl.isSystem ? 'favorites' : ''}">${icon(pl.isSystem ? 'heart' : 'folder')}</span>
              <div>
                <div class="track-title">${esc(pl.name)}</div>
                <div class="track-sub">${trackCount(pl.trackIds.length)}</div>
              </div>
              ${icon('back')}
            </button>
          `
          )
          .join('')}
      </div>
    </div>
  `;
}
