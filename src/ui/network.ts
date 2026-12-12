import { storageError } from '../core/storageError';
import { esc } from './format';
import { icon } from './icons';

export function requestError(error: unknown): string {
  if (error instanceof Error) {
    if (/^HTTP 5\d\d$/.test(error.message)) return 'Источник временно недоступен. Попробуйте позже.';
    if (error.message === 'HTTP 429') return 'Слишком много запросов. Подождите немного.';
    if (error.message === 'HTTP 404') return 'Трек недоступен. Выберите другой источник.';
    if (error.message === 'HTTP 401') return 'Проверьте личный токен в настройках.';
  }
  if (error instanceof TypeError || (error instanceof Error && error.name === 'NetworkError')) {
    return navigator.onLine === false ? 'Нет сети. Скачанные треки доступны без интернета.'
      : 'Нет ответа от источника. Проверьте соединение и повторите попытку.';
  }
  return storageError(error);
}

export function searchFeedback(loading: boolean, error: string | null, unavailable: string[], empty: boolean): string {
  if (loading) return `<div class="search-feedback" role="status">${icon('loading')} Ищем музыку…</div>`;
  if (error) return `<div class="banner err" id="search-error" role="status">
    ${esc(error)} <button type="button" data-search-retry>Повторить</button>
  </div>`;
  if (empty) return `<div class="empty-state" role="status">${icon('search')}
    <h2>Ничего не найдено</h2>Проверьте название или выберите другой источник.
    <button data-change-query>Изменить запрос</button></div>`;
  if (!unavailable.length) return '';
  return `<div class="banner search-feedback" role="status">
    <span>Результаты неполные. Не удалось получить ответ от ${esc(unavailable.join(', '))}.</span>
    <button type="button" data-search-retry>Повторить</button></div>`;
}

export function connectionNotice(downloads: boolean): string {
  if (navigator.onLine !== false) return '';
  return `<div class="connection-note">${icon('globe')}<span>Нет сети${downloads ? ' · Музыка на устройстве' : ''}</span>
    ${downloads ? '' : '<button class="sm" data-go-downloads>К скачанным</button>'}</div>`;
}
