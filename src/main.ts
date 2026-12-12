import imusicCatalog from '../relay/collections.json';
import './styles.css';
import { DownloadActivity } from './ui/downloadActivity';
import { connectionNotice, requestError, searchFeedback } from './ui/network';
import { captureFormState } from './ui/formState';
import { bindSwipe } from './ui/swipe';
import { ProgressiveList } from './ui/progressiveList';
import { type LibraryView, type LibrarySort, groupKey, artistName, albumName, trackCount, groupLibrary, filterTracks, selectTracks, trackRow } from './ui/library';
import { libraryPage, playlistPage, playlistIndex } from './ui/libraryPages';
import { icon } from './ui/icons';
import { esc, formatBytes, formatTime } from './ui/format';
import { installUpdate, registerApp } from './adapters/pwa/appUpdates';
import { OpfsStorageAdapter } from './adapters/pwa/OpfsStorageAdapter';
import { clearOfflineArtwork } from './adapters/pwa/artworkGenerator';
import { PlaybackPersistence } from './adapters/pwa/PlaybackPersistence';
import { PreviewAudioEngine } from './adapters/pwa/PreviewAudioEngine';
import { PlaybackCoordinator } from './adapters/pwa/PlaybackCoordinator';
import { Html5AudioEngine } from './adapters/pwa/Html5AudioEngine';
import { diagLog } from './core/logger';
import { ImusicProvider } from './core/sources/ImusicProvider';
import { YouTubeProvider } from './core/sources/YouTubeProvider';
import { MuzonovProvider } from './core/sources/MuzonovProvider';
import { AudiusProvider } from './core/sources/AudiusProvider';
import { InternetArchiveProvider } from './core/sources/InternetArchiveProvider';
import { searchSources } from './core/sources/search';
import { deduplicateCandidates } from './core/sources/dedupe';
import { streamUrl, type ISourceProvider, type SourceConfig } from './core/sources/ISourceProvider';
import { downloadCandidateToLibrary } from './core/sources/downloadService';
import { remoteCandidate } from './core/sources/remoteTrack';
import { isDownloaded } from './core/types';
import { findLyrics, parseLrc, type LyricLine } from './core/sources/lyricsService';
import { storageError } from './core/storageError';
import { libraryRefresh } from './core/libraryRefresh';
import { computeBlobSha256 } from './core/hash';
import { localAccess, clearRememberedAuth, isAuthRemembered, rememberAuth, clearLegacyUrlToken, verifyPasscode } from './core/authLock';
import { cleanTag, readAudioTags } from './core/import/tagReader';
import { archiveFileName, openAlbumArchive } from './core/import/albumArchive';
import {
  prepareFullLibraryBackup,
  shareOrDownloadFile,
  exportPlaylistsJsonBackup,
  exportTrackToFiles,
  restoreFromBackupFiles,
} from './core/backup/backupService';
import type {
  DiagnosticLogEntry,
  ExternalTrackCandidate,
  LocalTrack,
  PlayerStateSnapshot,
  Playlist,
  StorageQuotaInfo,
} from './core/types';

const CONFIG_KEY = 'gem_music_source_config_v1';
const DEFAULT_RELAY_URL = 'https://personal-music-relay.peppered-meerkat.workers.dev';
const rememberedAuth = isAuthRemembered();
let authPhase: 'checking' | 'locked' | 'open' = rememberedAuth ? 'open' : 'checking';
let libraryStarted = false;

const storage = new OpfsStorageAdapter();
const playback = new PlaybackCoordinator();
const engine = new Html5AudioEngine(storage, resolveRemoteStreamUrl, playback);

const persistence = new PlaybackPersistence(engine);
const imusic = new ImusicProvider();
const audius = new AudiusProvider();
const providers: ISourceProvider[] = [
  imusic,
  new YouTubeProvider(),
  new MuzonovProvider(),
  audius,
  new InternetArchiveProvider(),
];

function resolveRemoteStreamUrl(track: LocalTrack): string | Promise<string> {
  const candidate = remoteCandidate(track);
  const provider = providers.find((p) => p.id === candidate?.sourceId);
  if (!candidate || !provider) throw new Error('Источник трека недоступен');
  if (provider.requiresRelay && !sourceConfig.relayUrl.trim()) throw new Error('Укажите Relay URL в настройках');
  return streamUrl(provider, candidate, sourceConfig);
}

type TabId = 'library' | 'playlists' | 'search' | 'downloaded';

let activeTab: TabId = 'library';
let playingDownloads = false;
let selectedPlaylistId: string | null = null;
let selectedProviderId = 'all';

let tracks: LocalTrack[] = [];
let playlists: Playlist[] = [];
let tracksById = new Map<string, LocalTrack>();
let tracksBySource = new Map<string, LocalTrack>();
const coverColors = new Map<string, string>();
let quota: StorageQuotaInfo = { usageBytes: 0, quotaBytes: 0, persisted: false, opfsSupported: false };
let playerState: PlayerStateSnapshot = engine.getState();
let logs: DiagnosticLogEntry[] = diagLog.getEntries();

let libraryFilter = '';
let playlistFilter = '';
let groupScroll = 0;
let libraryView: LibraryView = 'tracks';
let selectedGroup: string | null = null;
let filterOpen = false;
const SORT_KEY = 'gem_music_library_sort_v1';
let librarySort: LibrarySort = 'recent';
try {
  const saved = localStorage.getItem(SORT_KEY);
  if (saved === 'title' || saved === 'artist') librarySort = saved;
} catch {
  // В приватном режиме выбор может быть доступен только до перезагрузки.
}
let searchQuery = '';
let searchResults: ExternalTrackCandidate[] = [];
let isSearching = false;
let searchError: string | null = null;
const transfers = new DownloadActivity();
let emptySearch = false;
let unavailableSources: string[] = [];

let playlistModalTrackId: string | null = null;
let trackMenuId: string | null = null;
let editingTrack: Pick<LocalTrack, 'id' | 'title' | 'artist' | 'album'> | null = null;
let showQueue = false;
let editingQueue = false;
let showNowPlaying = false;
let lyricsTrackId: string | null = null;
let syncLyrics: ((time: number) => void) | null = null;
const lyricsRequests = new Set<string>();
const lyricsMessages = new Map<string, string>();
let showSettings = false;
let backupBusy = false;
let updatingApp = false;
let backupParts: File[] = [];
const sharedParts = new Set<File>();
let backupIssues: string[] = [];
let integrityReport: string[] | null = null;
let backupStatus: string | null = null;
let toastState: { text: string; kind: 'ok' | 'info' | 'err' } | null = null;
let toastTimer: number | null = null;

function showToast(text: string, kind: 'ok' | 'info' | 'err' = 'info', durationMs = 3800): void {
  toastState = { text, kind };
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastState = null;
    toastTimer = null;
    document.querySelector('#app > .toast')?.remove();
  }, durationMs);
  if (authPhase !== 'open') return;
  document.querySelector('#app > .toast')?.remove();
  document.getElementById('app')?.insertAdjacentHTML('beforeend',
    `<div class="toast opening ${kind}" role="status">${esc(text)}</div>`);
}

// Очередь превью сохраняется при смене поискового запроса или закрытии подборки.
const previews = new PreviewAudioEngine(playback, {
  stream(candidate) {
    const provider = providers.find(p => p.id === candidate.sourceId);
    if (!provider) throw new Error('Источник трека недоступен');
    return streamUrl(provider, candidate, sourceConfig);
  },
  file(id) {
    const track = findLocalBySourceId(id);
    return track && isDownloaded(track) ? storage.getTrackPlayableFile(track) : undefined;
  },
  changed(trackChanged) {
    if (trackChanged) dragging = null;
    if (trackChanged && showNowPlaying) syncNowPlayingTrack();
    syncPlaybackDom();
  },
  progress: updatePreviewProgress,
  stopped(restore) {
    dragging = null;
    if (showNowPlaying) closeNowPlaying();
    if (restore) engine.restoreSession();
    syncPlaybackDom();
  },
  error: message => showToast(message, 'err'),
});
const { audio: previewAudio, stop: stopPreview, next: previewNext, previous: previewPrev, toggle: togglePreview } = previews;

let dragging: HTMLInputElement | null = null;

function bindScrubber(input: HTMLInputElement | null): void {
  if (!input) return;
  const repaint = () => {
    if (previews.candidate) updatePreviewProgress();
    else updateProgressDomOnly(playerState);
  };
  const cancel = () => {
    if (dragging !== input) return;
    dragging = null;
    repaint();
  };
  input.addEventListener('input', () => {
    dragging = input;
    repaint();
  });
  input.addEventListener('change', () => {
    if (dragging !== input) return;
    dragging = null;
    if (previews.candidate) previews.seek(input.valueAsNumber);
    else engine.seekTo(input.valueAsNumber);
  });
  input.addEventListener('pointercancel', cancel);
  input.addEventListener('blur', cancel);
  input.addEventListener('pointerup', () => requestAnimationFrame(cancel));
}

function updatePreviewProgress(): void {
  if (!previews.candidate) return;
  const duration = Number.isFinite(previewAudio.duration) && previewAudio.duration > 0
    ? previewAudio.duration : previews.candidate.durationSec;
  const position = dragging?.isConnected ? dragging.valueAsNumber : previews.position;
  const elapsed = formatTime(position);
  const total = duration ? formatTime(duration) : '–:––';
  const label = elapsed + ' / ' + total;
  for (const slider of document.querySelectorAll<HTMLInputElement>('#preview-seek, .preview-sheet #np-scrubber')) {
    slider.disabled = !duration || !previewAudio.readyState;
    slider.max = String(duration || 1);
    if (slider !== dragging) slider.value = String(position);
    slider.style.setProperty('--progress', duration ? Math.min(100, position / duration * 100) + '%' : '0%');
    if (slider.getAttribute('aria-valuetext') !== label) slider.setAttribute('aria-valuetext', label);
  }
  for (const [id, value] of [['preview-time', label], ['np-time-cur', elapsed], ['np-time-dur', total]]) {
    const time = document.getElementById(id);
    if (time && time.textContent !== value) time.textContent = value;
  }
}

// Берём адрес Worker из локальной конфигурации, чтобы ссылка не могла перенаправить пароль.
function loadConfig(): SourceConfig {
  let cfg: SourceConfig = { relayUrl: DEFAULT_RELAY_URL, relayToken: '', imusicOrigin: 'https://two.imusic.fm' };
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SourceConfig>;
      const savedRelay = (parsed.relayUrl || '').trim();
      const isOldTempTunnel = savedRelay.includes('trycloudflare.com') || savedRelay.includes('lhr.life');
      cfg = {
        relayUrl: !savedRelay || isOldTempTunnel ? DEFAULT_RELAY_URL : savedRelay,
        relayToken: !savedRelay || isOldTempTunnel ? '' : parsed.relayToken || '',
        imusicOrigin: parsed.imusicOrigin || 'https://two.imusic.fm',
      };
      if (isOldTempTunnel || !savedRelay) saveConfig(cfg);
    }
  } catch {
    // ignore
  }

  return cfg;
}

function saveConfig(cfg: SourceConfig): boolean {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
    return true;
  } catch {
    return false;
  }
}

let sourceConfig: SourceConfig = loadConfig();

function guessMimeType(file: Pick<File, 'name' | 'type'>): string {
  if (file.type && file.type !== 'application/octet-stream') return file.type;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.m4a') || lower.endsWith('.mp4')) return 'audio/mp4';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.aac')) return 'audio/aac';
  return 'audio/mpeg';
}

function parseFileName(fileName: string): { artist: string; title: string } {
  const base = fileName.replace(/\.[^/.]+$/, '').replace(/[_]+/g, ' ').trim();
  const dash = base.indexOf(' - ');
  if (dash > 0) {
    return { artist: base.slice(0, dash).trim(), title: base.slice(dash + 3).trim() };
  }
  return { artist: 'Локальный файл', title: base };
}

const refreshLibrary = libraryRefresh(async () => {
  const [library, space] = await Promise.all([storage.librarySnapshot(), storage.getQuotaInfo()]);
  return { ...library, space };
}, (snapshot, syncQueueIfIdle, downloadsOnly) => {
  integrityReport = null;
  const previous = tracksById;
  tracks = snapshot.tracks;
  tracksById = new Map(tracks.map((t) => [t.id, t]));
  tracksBySource = new Map();
  for (const track of tracks) {
    if (track.sourceTrackId && !tracksBySource.has(track.sourceTrackId)) tracksBySource.set(track.sourceTrackId, track);
  }
  playlists = snapshot.playlists;
  quota = snapshot.space;

  for (const t of tracks) {
    const old = previous.get(t.id);
    if (old && (old.opfsPath !== t.opfsPath || old.coverOpfsPath !== t.coverOpfsPath)) {
      storage.covers.delete(t.id);
      coverColors.delete(t.id);
      engine.syncTrackMetadata(t);
    }
  }

  if (previews.candidate) void previews.downloaded(previews.candidate.id);
  if (syncQueueIfIdle && playerState.queueLength === 0 && tracks.length > 0) {
    engine.setQueue(tracks);
  }
  const firstTrack = document.querySelector('#library-results [data-empty-action]') && libraryScope().length;
  if (downloadsOnly && !firstTrack) updateLibraryResults();
  else render();
});

async function importAudioFile(file: File, album = 'Импорт', getCover?: () => Promise<Blob | undefined>) {
  const sha256 = await computeBlobSha256(file);
  const existing = sha256 ? await storage.findTrackBySha256(sha256) : null;
  if (existing) return { track: existing, added: false };

  const tags = await readAudioTags(file);
  const fallback = parseFileName(file.name);
  const id = crypto.randomUUID ? crypto.randomUUID() : 'imp-' + Date.now() + '-' + Math.random();
  const track = await storage.saveAudioFile(file, {
    id,
    sha256,
    title: tags.title ?? cleanTag(fallback.title) ?? fallback.title,
    artist: tags.artist ?? cleanTag(fallback.artist) ?? fallback.artist,
    album: tags.album ?? album,
    fileName: file.name,
    mimeType: guessMimeType(file),
    durationSec: tags.durationSec ?? 0,
  }, tags.coverBlob ?? await getCover?.());
  return { track, added: track.id === id };
}

let importingFiles = false;

async function handleImportFiles(fileList: FileList | null): Promise<void> {
  if (!fileList?.length || importingFiles) return;
  if (!navigator.storage?.getDirectory) return showToast('Браузер не поддерживает хранение аудио (OPFS).', 'err');
  if (backupBusy || updatingApp) return showToast('Дождитесь завершения текущей операции');
  importingFiles = true;
  const totals = { added: 0, archived: 0, duplicates: 0, failed: 0 };
  try {
    for (const file of Array.from(fileList)) {
      try {
        if (/\.zip$/i.test(file.name)) {
          await importAlbum(file, totals);
        } else {
          const result = await importAudioFile(file);
          totals[result.added ? 'added' : 'duplicates']++;
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'QuotaExceededError') throw error;
        if (fileList.length === 1) throw error;
        totals.failed++;
        diagLog.log('ERROR', 'Импорт "' + file.name + '": ' + String(error));
      }
    }
    await refreshLibrary(true);
    const { added, archived, duplicates, failed } = totals;
    const summary = [
      archived ? 'Импортировано треков из архива: ' + archived : '',
      added ? 'Импортировано треков: ' + added : '',
      duplicates ? 'Уже в медиатеке: ' + duplicates : '',
      failed ? 'Не удалось импортировать файлов или архивов: ' + failed : '',
    ].filter(Boolean).join(' · ');
    if (summary) showToast(summary, failed ? 'err' : added || archived ? 'ok' : 'info');
  } catch (error) {
    diagLog.log('ERROR', 'Обновление медиатеки после импорта: ' + String(error));
    await refreshLibrary(true).catch(() => {});
    showToast(storageError(error), 'err', 6500);
  } finally {
    importingFiles = false;
  }
}

async function importAlbum(file: File, totals: { archived: number; duplicates: number; failed: number }): Promise<void> {
  const album = file.name.slice(0, -4).trim() || 'Импортированный альбом';
  const archive = await openAlbumArchive(file);
  if (!archive.audio.length) throw new Error('В архиве нет поддерживаемых аудиофайлов');
  const trackIds = new Set<string>();
  for (const entry of archive.audio) {
    try {
      const name = archiveFileName(entry.name);
      const type = guessMimeType({ name, type: '' });
      const audio = new File([await entry.getBlob(type)], name, { type });
      const result = await importAudioFile(audio, album, () => archive.coverFor(entry));
      trackIds.add(result.track.id);
      totals[result.added ? 'archived' : 'duplicates']++;
    } catch (error) {
      if (error instanceof Error && error.name === 'QuotaExceededError') throw error;
      totals.failed++;
      diagLog.log('ERROR', 'Импорт "' + entry.name + '": ' + String(error));
    }
  }
  if (trackIds.size) {
    const id = crypto.randomUUID ? crypto.randomUUID() : 'pl-' + Date.now() + '-' + Math.random();
    await storage.upsertPlaylist({ id, name: album, trackIds: [...trackIds], createdAt: Date.now() });
  }
}

async function handleExportTrack(trackId: string): Promise<void> {
  const track = tracks.find((t) => t.id === trackId);
  if (!track) return;
  try {
    const outcome = await exportTrackToFiles(track, storage);
    if (outcome === 'shared') {
      showToast(`«${track.title}» передан в «Файлы»`, 'ok');
    } else if (outcome === 'downloaded') {
      showToast(`«${track.title}» скачан`, 'ok');
    }
  } catch (err) {
    const msg = storageError(err);
    diagLog.log('ERROR', `Экспорт трека ошибка: ${msg}`);
    showToast(`Ошибка экспорта: ${msg}`, 'err');
  }
}

async function checkLibrary(): Promise<void> {
  if (backupBusy || importingFiles || transfers.active.size) {
    return showToast('Дождитесь завершения загрузок и импорта');
  }
  backupBusy = true;
  integrityReport = null;
  backupStatus = 'Проверка медиатеки…';
  render();
  try {
    integrityReport = await storage.checkIntegrity((stage) => {
      backupStatus = stage;
      const el = document.getElementById('backup-status-text');
      if (el) el.textContent = stage;
    });
    quota = await storage.getQuotaInfo();
  } catch (error) {
    integrityReport = [storageError(error)];
  } finally {
    backupBusy = false;
    backupStatus = null;
    render();
  }
}

async function handleFullBackup(): Promise<void> {
  if (backupBusy) return;
  backupBusy = true;
  backupStatus = 'Подготовка бэкапа...';
  render();
  try {
    backupIssues = [];
    sharedParts.clear();
    backupParts = await prepareFullLibraryBackup(storage, (stage) => {
      backupStatus = stage;
      const el = document.getElementById('backup-status-text');
      if (el) el.textContent = stage;
    });
    showToast('Архив подготовлен. Сохраните все части в «Файлы».', 'ok');
  } catch (err) {
    const msg = storageError(err);
    backupIssues = [msg];
    diagLog.log('ERROR', `Полный бэкап ошибка: ${msg}`);
    showToast(`Ошибка бэкапа: ${msg}`, 'err', 4500);
  } finally {
    backupBusy = false;
    backupStatus = null;
    render();
  }
}

async function handlePlaylistsJsonBackup(): Promise<void> {
  if (backupBusy) return;
  backupBusy = true;
  backupStatus = 'Экспорт playlists-backup.json...';
  render();
  try {
    const outcome = await exportPlaylistsJsonBackup(storage);
    if (outcome !== 'cancelled') {
      showToast('Файл playlists-backup.json сохранён', 'ok');
    }
  } catch (err) {
    const msg = storageError(err);
    diagLog.log('ERROR', `Экспорт playlists-backup.json ошибка: ${msg}`);
    showToast(`Ошибка экспорта JSON: ${msg}`, 'err');
  } finally {
    backupBusy = false;
    backupStatus = null;
    render();
  }
}

async function handleRestoreBackup(fileList: FileList | null): Promise<void> {
  if (!fileList || fileList.length === 0 || backupBusy) return;
  backupBusy = true;
  backupStatus = 'Чтение файлов бэкапа...';
  render();
  try {
    backupIssues = [];
    const summary = await restoreFromBackupFiles(Array.from(fileList), storage, (stage) => {
      backupStatus = stage;
      const el = document.getElementById('backup-status-text');
      if (el) el.textContent = stage;
    }, ({ required, available }) => {
      const estimate = 'Для файлов понадобится примерно ' + formatBytes(required) +
        '. Доступно по оценке браузера — ' + (available === null ? 'неизвестно' : formatBytes(available)) + '.';
      if (available !== null && required > available) {
        return confirm(estimate + ' Места может не хватить. Начать частичное восстановление?');
      }
      return confirm(estimate + ' Восстановить медиатеку?');
    });
    if (summary.cancelled) return;
    await refreshLibrary(true);
    backupIssues = summary.issues;
    if (summary.stoppedForSpace) return showToast('Восстановление приостановлено. Освободите место.', 'err', 6500);
    const parts: string[] = [];
    if (summary.restoredTracks > 0) parts.push(`треков +${summary.restoredTracks}`);
    if (summary.restoredPlaylists > 0) parts.push(`плейлистов: ${summary.restoredPlaylists}`);
    if (summary.skippedDuplicates > 0) parts.push(`дублей пропущено: ${summary.skippedDuplicates}`);
    if (summary.failedFiles > 0) parts.push(`ошибок: ${summary.failedFiles}`);
    if (summary.missingLinks > 0) parts.push('пропущено связей — ' + summary.missingLinks);
    showToast(
      parts.length > 0 ? `Восстановлено: ${parts.join(', ')}` : 'Новых данных для восстановления не найдено',
      summary.issues.length ? 'info' : 'ok',
      5000
    );
  } catch (err) {
    const msg = storageError(err);
    backupIssues = [msg];
    await refreshLibrary().catch(() => {});
    diagLog.log('ERROR', `Восстановление ошибка: ${msg}`);
    showToast(`Ошибка восстановления: ${msg}`, 'err', 4500);
  } finally {
    backupBusy = false;
    backupStatus = null;
    render();
  }
}

let activeSearch: AbortController | undefined;

function cancelSearch(): void {
  emptySearch = false;
  unavailableSources = [];
  activeSearch?.abort();
  activeSearch = undefined;
  isSearching = false;
}

function syncSearchResults(): void {
  const results = document.getElementById('search-results');
  const submit = document.querySelector<HTMLButtonElement>('#search-form button');
  if (!results || !submit) return;
  submit.disabled = isSearching;
  submit.setAttribute('aria-label', isSearching ? 'Поиск' : 'Найти');
  submit.innerHTML = isSearching ? icon('loading') : 'Найти';
  const browse = document.getElementById('browse');
  if (browse) browse.hidden = isSearching || !!searchQuery.trim();
  results.setAttribute('aria-busy', String(isSearching));
  results.innerHTML = renderSearchResults();
  if (searchResults.length) syncPlaybackDom();
}

async function handleSearch(): Promise<void> {
  const query = searchQuery.trim();
  if (!query || isSearching) return;
  const request = new AbortController();
  activeSearch = request;
  isSearching = true;
  emptySearch = false;
  unavailableSources = [];
  searchResults = [];
  searchError = null;
  syncSearchResults();
  try {
    const { items, unavailable } = await searchSources(providers, selectedProviderId, query, sourceConfig, request.signal);
    if (request !== activeSearch) return;
    searchResults = items;
    emptySearch = !items.length;
    unavailableSources = unavailable;
  } catch (error) {
    if (request !== activeSearch) return;
    searchError = requestError(error);
    diagLog.log('ERROR', 'Ошибка поиска — ' + searchError);
  } finally {
    if (request === activeSearch) {
      activeSearch = undefined;
      isSearching = false;
      syncSearchResults();
    }
  }
}

async function saveCandidate(candidate: ExternalTrackCandidate): Promise<void> {
  try {
    await storage.saveRemoteTrack(candidate);
    await refreshLibrary(true);
    showToast(`В медиатеке · «${candidate.title}»`, 'ok', 2200);
  } catch {
    showToast('Не удалось добавить трек в медиатеку', 'err');
  }
}

function syncDownload(candidate: ExternalTrackCandidate): void {
  if (authPhase !== 'open') return;
  transfers.sync();
  const id = CSS.escape(candidate.id);
  const local = findLocalBySourceId(candidate.id);
  const busy = transfers.active.has(candidate.id);
  document.querySelectorAll<HTMLElement>(`[data-dl-id="${id}"]`).forEach(button => {
    const row = button.closest('.search-result');
    if (row && local) {
      // Retain the cover and title while switching from search to library actions.
      const template = document.createElement('template');
      template.innerHTML = renderCandidates([candidate]);
      row.querySelector('.track-actions')!.replaceWith(template.content.querySelector('.track-actions')!);
      if (!row.querySelector('.saved-actions')) row.append(template.content.querySelector('.saved-actions')!);
    } else if (button.closest('.np-actions')) {
      if (previews.candidate) button.parentElement!.innerHTML = previewActions(previews.candidate);
      else if (playerState.currentTrack) {
        const track = tracksById.get(playerState.currentTrack.id) ?? playerState.currentTrack;
        button.outerHTML = nowPlayingFileAction(track);
        document.querySelector('#np-heading small')!.textContent = isDownloaded(track) ? 'Офлайн' : 'Онлайн';
      }
    } else button.outerHTML = local ? downloadStatus(local) : downloadButton(candidate.id);
  });
  document.querySelectorAll<HTMLButtonElement>(`[data-save-id="${id}"]`).forEach(b => b.disabled = busy);
  if (showSettings) {
    const template = document.createElement('template');
    template.innerHTML = renderSettingsModal();
    for (const control of template.content.querySelectorAll<HTMLInputElement | HTMLButtonElement>('button[id], input[type=file]')) {
      const current = document.getElementById(control.id) as HTMLButtonElement | HTMLInputElement | null;
      if (current) current.disabled = control.disabled;
    }
    document.querySelector('label[for=restore-backup-input]')?.classList.toggle('disabled',
      !!template.content.querySelector('#restore-backup-input:disabled'));
    document.querySelectorAll<HTMLButtonElement>('[data-backup-part]').forEach(b => {
      b.disabled = !!template.content.querySelector('[data-backup-part]:disabled');
    });
    const quotaInfo = document.getElementById('quota-info');
    if (quotaInfo) quotaInfo.innerHTML = template.content.querySelector('#quota-info')!.innerHTML;
  }
  syncPlaybackDom();
}

async function handleDownloadCandidate(candidate: ExternalTrackCandidate): Promise<void> {
  if (transfers.active.has(candidate.id)) {
    transfers.active.get(candidate.id)?.controller?.abort();
    return;
  }
  if (backupBusy || updatingApp) return showToast('Дождитесь завершения текущей операции');
  if (transfers.active.size >= 2) return showToast('Уже скачиваются два трека. Дождитесь завершения одного из них.');
  if (!navigator.storage?.getDirectory) return showToast('Браузер не поддерживает хранение аудио (OPFS).', 'err');
  const local = findLocalBySourceId(candidate.id);
  if (local && isDownloaded(local)) {
    transfers.failed.delete(candidate.id);
    transfers.sync();
    return showToast('Трек уже скачан');
  }
  const provider = providers.find((p) => p.id === candidate.sourceId);
  if (!provider) return showToast('Источник трека недоступен', 'err');

  const controller = new AbortController();
  transfers.begin(candidate, controller);
  let failure: string | undefined;
  syncDownload(candidate);
  let frame = 0;

  try {
    const result = await downloadCandidateToLibrary(candidate, provider, sourceConfig, storage, (p) => {
      const label = p.percent !== null ? `${p.percent}%` : formatBytes(p.loadedBytes);
      if (transfers.progress(candidate.id, label) && !frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          transfers.paint(candidate.id);
        });
      }
    }, local?.id, controller.signal, () => {
      cancelAnimationFrame(frame);
      transfers.saving(candidate.id);
      transfers.paint(candidate.id);
      transfers.sync();
    });
    await refreshLibrary(true, 'download');
    showToast(result.duplicate ? `Уже в медиатеке · «${result.track.title}»` : `Скачано · «${result.track.title}»`, 'ok', 2300);
  } catch (err) {
    if (controller.signal.aborted) return showToast('Загрузка отменена');
    failure = requestError(err);
    diagLog.log('ERROR', `Не удалось скачать «${candidate.title}». ${failure}`);
    showToast(`Не удалось скачать «${candidate.title}». Повторите в «Скачанных».`, 'err');
  } finally {
    cancelAnimationFrame(frame);
    transfers.finish(candidate.id, failure);
    syncDownload(candidate);
  }
}

function findLocalBySourceId(sourceTrackId: string): LocalTrack | undefined {
  return tracksBySource.get(sourceTrackId);
}

function getPlaylistTracks(pl: Playlist): LocalTrack[] {
  const items = pl.trackIds.map((id) => tracksById.get(id)).filter((t): t is LocalTrack => Boolean(t));
  return filterTracks(items, playlistFilter);
}

function trackCoverUrl(track: LocalTrack): string | undefined {
  return isDownloaded(track) ? storage.covers.peek(track.id) : track.remoteCoverUrl;
}

function currentCoverUrl(track: LocalTrack | ExternalTrackCandidate): string | undefined {
  return 'coverUrl' in track ? track.coverUrl : trackCoverUrl(track);
}

const visibleCovers = new WeakSet<HTMLImageElement>();

function loadListCover(image: HTMLImageElement): void {
  const track = tracksById.get(image.dataset.localCover!);
  if (!track || !image.isConnected) return;
  visibleCovers.add(image);
  void storage.getTrackCoverUrl(track).catch(() => null).then((url) => {
    if (!image.isConnected || !visibleCovers.has(image)) return;
    if (url && url === storage.covers.peek(track.id)) image.src = url;
    else if (!url) updateCover(image.parentElement!, undefined);
  });
}

const coverObserver = typeof IntersectionObserver === 'undefined' ? null :
  new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const image = entry.target as HTMLImageElement;
      if (entry.isIntersecting) loadListCover(image);
      else {
        visibleCovers.delete(image);
        image.removeAttribute('src');
      }
    }
  }, { rootMargin: '200px' });

function observeCovers(root: ParentNode): void {
  root.querySelectorAll<HTMLImageElement>('img[data-local-cover]').forEach((image) => {
    if (coverObserver) coverObserver.observe(image);
    else queueMicrotask(() => loadListCover(image));
  });
}

function renderCover(track: LocalTrack | ExternalTrackCandidate | null, player = false): string {
  if (!track) return icon('note');
  if (!player && 'opfsPath' in track && isDownloaded(track) && track.coverOpfsPath) {
    return `<img data-local-cover="${esc(track.id)}" alt="" />`;
  }
  const url = currentCoverUrl(track);
  return url ? `<img src="${esc(url)}" alt="" loading="lazy" />` : icon('note');
}

function downloadButton(id: string, withLabel = false): string {
  const job = transfers.active.get(id);
  const progress = job?.progress;
  const cancel = job?.controller;
  const label = cancel ? 'Отменить загрузку' : progress || 'Скачать';
  return `<button class="sm primary" data-dl-id="${esc(id)}" title="${esc(label)}" aria-label="${esc(label)}" ${progress && !cancel ? 'disabled' : ''}>
    ${progress ? esc(progress) + (cancel ? ' ×' : '') : icon('download') + (withLabel ? ' Скачать' : '')}
  </button>`;
}

function downloadStatus(track: LocalTrack): string {
  if (isDownloaded(track)) {
    return `<span class="offline-badge" role="img" title="Скачано" aria-label="Скачано">${icon('download')}</span>`;
  }
  return track.sourceTrackId ? downloadButton(track.sourceTrackId) : '';
}

function libraryScope(): LocalTrack[] {
  return activeTab === 'downloaded' ? tracks.filter(isDownloaded) : tracks;
}

function getLibraryTracks(scope = libraryScope()): LocalTrack[] {
  return selectTracks(scope, selectedGroup, libraryFilter, librarySort, libraryView);
}

const list = new ProgressiveList();
const queueList = new ProgressiveList('queue');

function renderTracks(items: LocalTrack[], playlist = false): string {
  return list.render(items.length, (i) => {
    const track = tracksById.get(items[i].id) ?? items[i];
    return trackRow(track, i, playlist, renderCover(track), downloadStatus(track));
  });
}

function renderLibraryResults(visible: LocalTrack[], scope: LocalTrack[], artistCards: boolean): string {
  if (!visible.length) {
    if (scope.length) return `<div class="empty-state">По фильтру ничего не найдено.
      <button type="button" data-reset-filter>Сбросить фильтр</button></div>`;
    return `<div class="empty-state">
      <div class="album-art" aria-hidden="true"><span>${icon('note')}</span></div>
      ${activeTab === 'downloaded'
        ? '<h2>Пока нет загрузок</h2>Нажмите «Скачать» у трека в медиатеке или поиске, чтобы слушать его без интернета.'
        : '<h2>Медиатека пуста</h2>Найдите песню в поиске и нажмите «+» или импортируйте файл.'}
      <button type="button" data-empty-action>${activeTab === 'downloaded' ? 'К медиатеке' : 'Импортировать файлы'}</button>
    </div>`;
  }
  if (!artistCards) return renderTracks(visible);
  const groups = groupLibrary(visible, scope, libraryView);
  const albums = libraryView === 'albums';
  return list.render(groups.length, (i) => {
    const [artist, { first, count }] = groups[i];
    return `<button type="button" class="pl-card artist-card${albums ? ' album-card' : ''}" data-artist="${esc(artist)}">
      <span class="cover">${renderCover(first)}</span>
      <span class="track-meta">
        <span class="track-title">${esc(albums ? albumName(first) : artistName(first))}</span>
        <span class="track-sub">${albums ? esc(artistName(first)) + ' · ' : ''}${trackCount(count)}</span>
      </span>
      ${icon('back')}
    </button>`;
  });
}

function markPlaying(root: ParentNode): void {
  const active = previews.candidate ? null : playerState.currentTrack?.id;
  if (!active) return;
  root.querySelectorAll(`[data-track-id="${CSS.escape(active)}"]`).forEach((row) => row.classList.add('playing'));
}

function unobserveCovers(root: ParentNode): void {
  root.querySelectorAll('img[data-local-cover]').forEach((image) => coverObserver?.unobserve(image));
}

function removeOverlay(id: string): void {
  const overlay = document.getElementById(id);
  if (overlay) {
    unobserveCovers(overlay);
    overlay.remove();
  }
}

function mountList(): void {
  list.mount((fragment) => {
    markPlaying(fragment);
    observeCovers(fragment);
  }, unobserveCovers);
}

function updateLibraryResults(): void {
  const results = document.getElementById('library-results');
  if (!results) return;
  const scope = libraryScope();
  const visible = getLibraryTracks(scope);
  document.querySelectorAll('.library-count').forEach(count => count.textContent = trackCount(visible.length));
  document.querySelectorAll<HTMLButtonElement>('#btn-play-all, #btn-shuffle-all').forEach((button) => {
    button.disabled = !visible.length;
  });
  list.disconnect();
  unobserveCovers(results);
  results.innerHTML = renderLibraryResults(visible, scope, libraryView !== 'tracks' && !selectedGroup);
  markPlaying(results);
  observeCovers(results);
  mountList();
}

function renderLibraryTab(): string {
  const scope = libraryScope();
  if (selectedGroup !== null && !scope.some(track => groupKey(track, libraryView) === selectedGroup)) selectedGroup = null;
  const visible = getLibraryTracks(scope);
  const detail = selectedGroup !== null;
  return libraryPage({
    scope, visible, detail, libraryView, librarySort, libraryFilter, filterOpen,
    results: renderLibraryResults(visible, scope, libraryView !== 'tracks' && !detail),
  });
}

function playlistResults(items: LocalTrack[], pl: Playlist): string {
  if (items.length) return renderTracks(items, true);
  if (playlistFilter.trim()) return `<div class="empty-state" role="status">В плейлисте ничего не найдено.
    <button data-clear-playlist>Сбросить поиск</button></div>`;
  return `<div class="empty-state"><span class="pl-art ${pl.isSystem ? 'favorites' : ''}">${icon(pl.isSystem ? 'heart' : 'folder')}</span>
    <h2>Здесь пока нет треков</h2>Откройте меню «…» у песни в медиатеке и выберите «Добавить в плейлист».
    <button data-go-library>К медиатеке</button></div>`;
}

function renderPlaylistsTab(): string {
  const pl = playlists.find(p => p.id === selectedPlaylistId);
  if (!pl) {
    selectedPlaylistId = null;
    return playlistIndex(playlists);
  }
  const items = getPlaylistTracks(pl);
  return playlistPage(pl, playlistFilter, items.length, playlistResults(items, pl));
}

function updatePlaylistResults(): void {
  const pl = playlists.find(p => p.id === selectedPlaylistId);
  const results = document.getElementById('pl-results');
  if (!pl || !results) return;
  const items = getPlaylistTracks(pl);
  document.getElementById('pl-count')!.textContent = trackCount(items.length);
  document.querySelectorAll<HTMLButtonElement>('#btn-pl-play, #btn-pl-shuffle').forEach(b => b.disabled = !items.length);
  list.disconnect();
  unobserveCovers(results);
  results.innerHTML = playlistResults(items, pl);
  markPlaying(results);
  observeCovers(results);
  mountList();
}

type CollectionCard = {
  id: string;
  title: string;
  genre?: string;
  source: 'imusic' | 'audius';
};

const cards: CollectionCard[] = [
  ...imusicCatalog.map(({ id, title }) => ({ id, title, source: 'imusic' as const })),
  { id: 'week', title: 'Trending недели', source: 'audius' },
  { id: 'electronic', title: 'Electronic', source: 'audius', genre: 'Electronic' },
  { id: 'hiphop', title: 'Hip-Hop / Rap', source: 'audius', genre: 'Hip-Hop/Rap' },
];
const cardIcons: Record<string, Parameters<typeof icon>[0]> = {
  new: 'spark', top: 'chart', rap: 'mic', pop: 'heart', rock: 'bolt', dance: 'disc',
  week: 'globe', electronic: 'wave', hiphop: 'mic',
};
const collectionCache = new Map<string, ExternalTrackCandidate[]>();
let collection: { card: CollectionCard; items: ExternalTrackCandidate[]; error?: string } | null = null;
let browseScroll = 0;
const savingCollections = new Set<string>();

function closeCollection(): void {
  collection = null;
  render();
  window.scrollTo(0, browseScroll);
}

async function openCollection(card: CollectionCard): Promise<void> {
  if (!collection) browseScroll = window.scrollY;
  const cached = collectionCache.get(card.id);
  const view = { card, items: cached ?? [] };
  collection = view;
  render();
  window.scrollTo(0, 0);
  if (cached) return;
  try {
    const raw = card.source === 'imusic'
      ? await imusic.getCollection(card.id, sourceConfig)
      : await audius.getTrending(card.genre);
    const items = deduplicateCandidates(raw);
    if (!items.length) throw new Error('В подборке пока нет треков.');
    if (collection !== view) return;
    collectionCache.set(card.id, items);
    collection.items = items;
  } catch (err) {
    if (collection !== view) return;
    collection.error = requestError(err);
  }
  if (activeTab === 'search') render();
}

async function saveCollection(): Promise<void> {
  if (!collection?.items.length) return;
  const { card, items } = collection;
  if (savingCollections.has(card.id)) return;
  savingCollections.add(card.id);
  render();
  try {
    await storage.saveCollectionPlaylist(card.id, card.title, items);
    showToast('Подборка сохранена в плейлистах', 'ok');
  } catch {
    showToast('Не удалось сохранить подборку', 'err');
  } finally {
    savingCollections.delete(card.id);
    await refreshLibrary(true);
  }
}

function renderBrowse(): string {
  const section = (source: CollectionCard['source'], title: string) => `
    <section class="browse-section">
      <h2>${title}</h2>
      <div class="browse-grid">
        ${cards.filter(card => card.source === source).map(card => `
          <button class="browse-card" data-theme="${card.id}" data-collection="${card.id}">
            ${icon(cardIcons[card.id])}<span>${esc(card.title)}</span>
          </button>`).join('')}
      </div>
    </section>`;
  return `<div id="browse" ${searchQuery.trim() || isSearching || searchResults.length ? 'hidden' : ''}>
    ${section('imusic', 'Подборки iMusic')}
    ${section('audius', 'Мировые тренды · Audius')}
  </div>`;
}

function renderCollection(view: NonNullable<typeof collection>): string {
  const { card, items, error } = view;
  const saving = savingCollections.has(card.id);
  return `<div class="page collection-detail">
    <button id="collection-back">${icon('back')} Обзор</button>
    <h2 class="browse-card" data-theme="${card.id}">${icon(cardIcons[card.id])}<span>${esc(card.title)}</span></h2>
    ${error ? `<div class="banner err">${esc(error)}</div><button data-collection="${card.id}">Повторить</button>`
      : items.length ? `<button id="save-collection" class="primary" ${saving ? 'disabled' : ''}>
        ${icon(saving ? 'loading' : 'addPlaylist')} Сохранить как плейлист</button>
        ${renderCandidates(items)}` : '<div class="empty-state" role="status">Загрузка треков…</div>'}
  </div>`;
}

function renderCandidates(items: ExternalTrackCandidate[]): string {
  return `
      <div class="track-list">
        ${items
          .map((c) => {
            const local = findLocalBySourceId(c.id);
            return `
              <div class="track-row search-result">
                <div class="cover">${c.coverUrl ? `<img loading="lazy" src="${esc(c.coverUrl)}" alt="" />` : icon('note')}</div>
                <div class="track-meta">
                  <div class="track-title">${esc(c.title)}</div>
                  <div class="track-sub">${esc(c.artist)}${c.durationSec ? ' · ' + formatTime(c.durationSec) : ''} · ${esc(c.sourceName)}</div>
                </div>
                <div class="track-actions">
                  ${local && isDownloaded(local) && previews.candidate?.id !== c.id
                    ? `<button class="sm" data-play-local-id="${esc(local.id)}" aria-label="Воспроизвести">${icon('play')}</button>`
                    : `<button class="sm" data-preview-id="${esc(c.id)}" title="Превью" aria-label="Превью">${icon('play')}</button>`}
                  ${local ? '' : `<button class="sm" data-save-id="${esc(c.id)}" title="В медиатеку" aria-label="В медиатеку" ${transfers.active.has(c.id) ? 'disabled' : ''}>${icon('plus')}</button>`}
                  ${local ? downloadStatus(local) : downloadButton(c.id)}
                </div>
                ${local ? `<div class="saved-actions">
                  <span>${icon('check')} В медиатеке</span>
                  <button class="sm" data-open-pl="${esc(local.id)}" aria-label="Добавить в плейлист">${icon('plus')} Плейлист</button>
                </div>` : ''}
              </div>
            `;
          })
          .join('')}
      </div>
  `;
}

function renderSearchResults(): string {
  return searchFeedback(isSearching, searchError, unavailableSources, emptySearch) +
    (searchResults.length ? renderCandidates(searchResults) : '');
}

function renderSearchTab(): string {
  if (collection) return renderCollection(collection);
  const provider = selectedProviderId === 'all' ? null : providers.find((p) => p.id === selectedProviderId);
  const needsRelay = (selectedProviderId === 'all' || Boolean(provider?.requiresRelay)) && !sourceConfig.relayUrl.trim();

  return `
    <div class="page">
      <div class="input-row provider-row">
        ${icon('globe')}
        <select id="provider-select" class="text-input" aria-label="Источник музыки">
          <option value="all" ${selectedProviderId === 'all' ? 'selected' : ''}>Все источники (без дублей)</option>
          ${providers
            .map((p) => `<option value="${p.id}" ${p.id === selectedProviderId ? 'selected' : ''}>${esc(p.name)}</option>`)
            .join('')}
        </select>
        ${icon('back')}
      </div>

      ${
        needsRelay
          ? `<div class="banner">
              Без Relay URL работают только <b>Audius</b> и <b>Internet Archive</b>. Для <b>two.imusic.fm</b>, <b>YouTube Music</b> и <b>Muzonov</b> укажите Relay URL в <b>${icon('settings')} Настройках</b>.
            </div>`
          : ''
      }

      <form id="search-form" class="input-row">
        <input id="search-input" aria-label="Поиск музыки" enterkeyhint="search" class="text-input" type="search" placeholder="Исполнитель или название песни..." value="${esc(searchQuery)}" />
        <button type="submit" class="primary" aria-label="${isSearching ? 'Поиск' : 'Найти'}" ${isSearching ? 'disabled' : ''}>${isSearching ? icon('loading') : 'Найти'}</button>
      </form>

      ${renderBrowse()}
      <div id="search-results" aria-busy="${isSearching}">${renderSearchResults()}</div>
    </div>
  `;
}

function updatePlayButton(button: HTMLElement | null, playing: boolean, label: string, loading = false): void {
  if (!button) return;
  const glyph = loading ? 'loading' : playing ? 'pause' : 'play';
  if (!button.querySelector('.icon-' + glyph)) button.innerHTML = icon(glyph);
  button.setAttribute('aria-busy', String(loading));
  button.setAttribute('aria-label', label);
  button.title = label;
}

function updateCover(container: HTMLElement, url?: string): void {
  const image = container.querySelector('img');
  if (!url) {
    if (!container.querySelector('.icon-note')) container.innerHTML = icon('note');
    return;
  }
  if (image) {
    if (image.getAttribute('src') !== url) image.src = url;
  } else {
    const next = new Image();
    next.alt = '';
    next.src = url;
    container.replaceChildren(next);
  }
}

function createMiniPlayer(preview: boolean): HTMLElement {
  const mini = document.createElement('div');
  mini.id = 'mini-player';
  mini.className = preview ? 'mini-player preview-player' : 'mini-player';
  mini.innerHTML = `
    <div class="cover" id="mini-open"></div>
    <div class="track-meta" id="mini-open-meta">
      <div class="track-title"></div>
      <div class="track-sub"></div>
    </div>
    <button class="sm" id="mini-play"></button>
    <button class="sm" id="mini-next" aria-label="Следующий трек">${icon('next')}</button>
    ${preview ? `
      <button class="sm" id="preview-close" aria-label="Остановить превью">${icon('close')}</button>
      <div class="preview-timeline">
        <span class="preview-badge">Превью</span>
        <input id="preview-seek" type="range" min="0" step="0.1" aria-label="Позиция превью" />
        <span id="preview-time"></span>
      </div>` : `
      <div class="mini-progress"><span></span></div>`}
  `;
  mini.querySelector('#mini-play')?.addEventListener('click', () => {
    if (preview) togglePreview();
    else void engine.togglePlayPause();
  });
  mini.querySelector('#mini-next')?.addEventListener('click', () => {
    if (preview) previewNext();
    else void engine.next('mini-next');
  });
  mini.querySelector('#preview-close')?.addEventListener('click', stopPreview);
  bindScrubber(mini.querySelector('#preview-seek'));
  bindSwipe(mini, 'mini', (direction) => {
    if (direction === 'up') return mini.querySelector<HTMLElement>('#mini-open')?.click();
    if (direction === 'down') return previews.candidate ? stopPreview() : engine.stop();
    if (previews.candidate) return direction === 'left' ? previewNext() : previewPrev();
    if (direction === 'left') void engine.next('mini-next');
    else void engine.previous('mini-prev');
  });
  mini.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('button, input')) return;
    if (showNowPlaying) return;
    showNowPlaying = true;
    document.getElementById('app')?.insertAdjacentHTML('beforeend', renderNowPlayingSheet());
    const sheet = document.querySelector<HTMLElement>('#np-overlay .sheet');
    if (!sheet) return closeNowPlaying();
    sheet.parentElement?.classList.add('opening');
    applyNowPlayingBackground(sheet);
    bindSwipe(sheet, 'sheet');
    bindNowPlaying();
    if (preview) updatePreviewProgress();
    syncPlaybackDom();
  });
  return mini;
}

function loadingAudio(): boolean {
  return previews.candidate ? previews.state === 'loading' : playerState.status === 'loading';
}

function playbackLabel(playing: boolean): string {
  if (loadingAudio()) return 'Загрузка. Поставить на паузу';
  if (!previews.candidate && playerState.status === 'error') return 'Повторить воспроизведение';
  return playing ? 'Пауза' : 'Воспроизвести';
}

function syncMiniPlayer(): void {
  let mini = document.getElementById('mini-player');
  const current = previews.candidate ?? playerState.currentTrack;
  if (!current) {
    mini?.remove();
    return;
  }
  if (!mini || mini.classList.contains('preview-player') !== Boolean(previews.candidate)) {
    mini?.remove();
    mini = createMiniPlayer(Boolean(previews.candidate));
    document.querySelector('.tabbar')?.before(mini);
  }
  const title = mini.querySelector<HTMLElement>('.track-title')!;
  const artist = mini.querySelector<HTMLElement>('.track-sub')!;
  if (title.textContent !== current.title) title.textContent = current.title;
  const subtitle = !previews.candidate && playerState.status === 'error'
    ? 'Ошибка · нажмите ▶ для повтора' : current.artist;
  if (artist.textContent !== subtitle) artist.textContent = subtitle;
  const url = currentCoverUrl(current);
  updateCover(mini.querySelector('.cover')!, url);
  if (!url && 'opfsPath' in current && current.coverOpfsPath && isDownloaded(current)) {
    void storage.getTrackCoverUrl(current).then((src) => {
      if (!src || previews.candidate || playerState.currentTrack !== current ||
          src !== storage.covers.peek(current.id) || !mini?.isConnected) return;
      updateCover(mini.querySelector('.cover')!, src);
      const sheet = document.querySelector<HTMLElement>('#np-overlay .sheet');
      if (sheet) {
        updateCover(sheet.querySelector('.np-cover')!, src);
        applyCoverColor(sheet, current);
      }
    }).catch(() => {});
  }
  const playing = previews.candidate ? previews.state !== 'paused' : playerState.status === 'playing';
  updatePlayButton(mini.querySelector('#mini-play'), playing, playbackLabel(playing), loadingAudio());
  if (previews.candidate) updatePreviewProgress();
  else updateProgressDomOnly(playerState);
}

function syncPlaybackDom(): void {
  if (authPhase !== 'open') return;
  const activeId = previews.candidate ? null : playerState.currentTrack?.id;
  const page = document.querySelector('.page');
  if (page) {
    page.querySelectorAll('[data-track-id].playing').forEach((row) => row.classList.remove('playing'));
    markPlaying(page);
  }
  document.querySelectorAll<HTMLElement>('[data-preview-id]').forEach(button => {
    const id = button.dataset.previewId!;
    const track = findLocalBySourceId(id);
    if (id !== previews.candidate?.id && track && isDownloaded(track)) {
      delete button.dataset.previewId;
      button.dataset.playLocalId = track.id;
    }
  });
  document.querySelectorAll<HTMLElement>('[data-play-local-id]').forEach((button) => {
    const current = button.dataset.playLocalId === activeId;
    button.closest('.track-row')?.classList.toggle('playing', current);
    const playing = current && playerState.status === 'playing';
    updatePlayButton(button, playing, current ? playbackLabel(playing) : 'Воспроизвести', current && loadingAudio());
  });
  document.querySelectorAll<HTMLElement>('[data-preview-id]').forEach((button) => {
    const selected = button.dataset.previewId === previews.candidate?.id;
    const playing = selected && previews.state !== 'paused';
    button.closest('.track-row')?.classList.toggle('playing', selected);
    updatePlayButton(button, playing, selected ? (playing ? 'Пауза превью' : 'Продолжить превью') : 'Превью',
      selected && previews.state === 'loading');
  });
  syncMiniPlayer();
  const playing = previews.candidate ? previews.state !== 'paused' : playerState.status === 'playing';
  updatePlayButton(document.getElementById('np-play'), playing, playbackLabel(playing), loadingAudio());
}

function applyNowPlayingBackground(sheet: HTMLElement): void {
  if (previews.candidate) {
    // Для внешних обложек canvas может быть недоступен из-за CORS.
    const url = previews.candidate.coverUrl;
    sheet.style.setProperty('--preview-art', url ? `url(${JSON.stringify(url)})` : 'none');
  } else if (playerState.currentTrack) {
    applyCoverColor(sheet, playerState.currentTrack);
  }
}

function applyCoverColor(sheet: HTMLElement, track: LocalTrack): void {
  const image = sheet.querySelector<HTMLImageElement>('.np-cover img');
  if (!image) return;
  const cached = coverColors.get(track.id);
  if (cached) {
    sheet.style.setProperty('--cover-rgb', cached);
    return;
  }

  const sample = () => {
    if (!sheet.isConnected || !image.naturalWidth || playerState.currentTrack?.id !== track.id) return;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 16;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(image, 0, 0, 16, 16);
      const pixels = ctx.getImageData(0, 0, 16, 16).data;
      // Группируем близкие оттенки и усредняем самую частую группу.
      const groups = new Map<number, { count: number; r: number; g: number; b: number }>();
      let dominant = { count: 0, r: 0, g: 0, b: 0 };
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3] < 128) continue;
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
        const group = groups.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
        group.count++;
        group.r += r;
        group.g += g;
        group.b += b;
        groups.set(key, group);
        if (group.count > dominant.count) dominant = group;
      }
      if (!dominant.count) return;
      const color = [dominant.r, dominant.g, dominant.b].map((v) => Math.round(v / dominant.count)).join(' ');
      coverColors.set(track.id, color);
      if (coverColors.size > 96) coverColors.delete(coverColors.keys().next().value!);
      sheet.style.setProperty('--cover-rgb', color);
    } catch {
      // Недоступная обложка не должна мешать воспроизведению.
    }
  };
  if (image.complete) sample();
  else image.addEventListener('load', sample, { once: true });
}

async function loadLyrics(track: LocalTrack): Promise<void> {
  const { id, title, artist } = track;
  lyricsRequests.add(id);
  try {
    const lyrics = await findLyrics(artist, title, playerState.duration || track.durationSec);
    const local = tracks.find((t) => t.id === id);
    if (!local || local.title !== title || local.artist !== artist) return;
    if (!lyrics) {
      lyricsMessages.set(id, 'Текст не найден. Проверьте название и исполнителя.');
      return;
    }
    await storage.saveTrackLyrics(id, lyrics);
    Object.assign(local, lyrics);
  } catch {
    lyricsMessages.set(id, 'Не удалось получить или сохранить текст.');
  } finally {
    lyricsRequests.delete(id);
    if (lyricsTrackId === id && playerState.currentTrack?.id === id) renderLyricsPanel();
  }
}

function openLyrics(): void {
  const track = tracks.find((t) => t.id === playerState.currentTrack?.id);
  if (!track) return;
  const id = track.id;
  lyricsTrackId = id;
  lyricsMessages.delete(id);
  if (!track.lyricsSynced && !track.lyricsPlain && !lyricsRequests.has(id)) {
    void loadLyrics(track);
  }
  render();
}

function bindLyricLines(panel: HTMLElement, lines: LyricLine[]): void {
  panel.innerHTML = lines.map((line, index) =>
    `<button class="lyric-line" data-line="${index}">${esc(line.text)}</button>`
  ).join('');
  const buttons = panel.querySelectorAll<HTMLButtonElement>('.lyric-line');
  let active = -1;
  let manualUntil = 0;
  panel.addEventListener('touchmove', () => { manualUntil = Date.now() + 3000; }, { passive: true });
  panel.addEventListener('click', (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-line]');
    if (!button) return;
    manualUntil = 0;
    engine.seekTo(lines[Number(button.dataset.line)].time);
  });
  // Во время воспроизведения меняем только две строки, не пересоздавая список.
  syncLyrics = (time) => {
    let next = active;
    while (next + 1 < lines.length && lines[next + 1].time <= time) next++;
    while (next >= 0 && lines[next].time > time) next--;
    if (next === active) return;
    buttons[active]?.removeAttribute('aria-current');
    active = next;
    const line = buttons[active];
    line?.setAttribute('aria-current', 'true');
    if (Date.now() < manualUntil) return;
    panel.scrollTo({
      top: line ? line.offsetTop - (panel.clientHeight - line.offsetHeight) / 2 : 0,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
  };
  syncLyrics(playerState.currentTime);
}

function renderLyricsPanel(): void {
  syncLyrics = null;
  const panel = document.getElementById('lyrics-panel');
  if (!panel) return;
  const track = tracks.find((t) => t.id === lyricsTrackId);
  if (!track) return;
  const lines = parseLrc(track.lyricsSynced ?? '');
  if (lines.length) {
    bindLyricLines(panel, lines);
  } else if (track.lyricsPlain) {
    panel.textContent = track.lyricsPlain;
  } else {
    const message = lyricsMessages.get(track.id);
    panel.innerHTML = message
      ? `<div class="lyrics-status">${esc(message)}<button id="lyrics-retry">${icon('refresh')} Повторить</button></div>`
      : `<div class="lyrics-status" role="status">${icon('loading')} Загрузка текста…</div>`;
    document.getElementById('lyrics-retry')?.addEventListener('click', openLyrics);
  }
}

function previewActions(candidate: ExternalTrackCandidate): string {
  const local = findLocalBySourceId(candidate.id);
  const save = local
    ? `<button disabled>${icon('check')} В медиатеке</button>`
    : `<button id="np-save" ${transfers.active.has(candidate.id) ? 'disabled' : ''}>${icon('plus')} В медиатеку</button>`;
  const download = local && isDownloaded(local)
    ? `<button disabled>${icon('check')} Скачано</button>`
    : downloadButton(candidate.id, true);
  return save + download;
}

function renderNowPlayingSheet(): string {
  const cur = previews.candidate ?? playerState.currentTrack;
  if (!showNowPlaying || !cur) return '';
  const preview = 'coverUrl' in cur;
  const playing = preview ? previews.state !== 'paused' : playerState.status === 'playing';
  const maxDur = playerState.duration > 0 ? playerState.duration : 100;
  const curVal = Math.min(playerState.currentTime, maxDur);
  const repeatLabel = playerState.repeat === 'one' ? '1' : playerState.repeat === 'all' ? 'Все' : 'Выкл';

  return `
    <div class="overlay" id="np-overlay">
      <div class="sheet ${preview ? 'preview-sheet' : ''}" role="dialog" aria-labelledby="np-heading">
        <div class="sheet-head">
          <h2 id="np-heading">Сейчас играет <small>${preview ? 'Превью' : isDownloaded(cur) ? 'Офлайн' : 'Онлайн'}</small></h2>
          ${preview ? '' : `<button class="sm" id="np-queue" aria-haspopup="dialog">${icon('queue')} Очередь</button>`}
          <button class="sm" id="np-close" aria-label="Закрыть">${icon('close')}</button>
        </div>
        <div class="np-cover" ${lyricsTrackId ? 'hidden' : ''}>${renderCover(cur, true)}</div>
        ${lyricsTrackId ? '<div id="lyrics-panel" aria-label="Текст песни" role="region" tabindex="0"></div>' : ''}
        <div style="text-align:center">
          <div id="np-title" style="font-size:20px;font-weight:700">${esc(cur.title)}</div>
          <div id="np-artist" style="font-size:14px;color:var(--muted);margin-top:3px">${esc(cur.artist)}</div>
        </div>
        <div class="scrubber-row">
          <span id="np-time-cur">${formatTime(playerState.currentTime)}</span>
          <input id="np-scrubber" aria-label="Позиция воспроизведения" type="range" min="0" max="${maxDur}" step="0.5" value="${curVal}" />
          <span id="np-time-dur">${formatTime(playerState.duration)}</span>
        </div>
        <div class="np-controls">
          ${preview ? '' : `<button class="sm ${playerState.shuffle ? 'toggle-on' : ''}" id="np-shuffle" aria-label="Перемешать" aria-pressed="${playerState.shuffle}">${icon('shuffle')}</button>`}
          <button id="np-prev" aria-label="Предыдущий трек">${icon('next')}</button>
          <button class="primary big" id="np-play" aria-label="${playing ? 'Пауза' : 'Воспроизвести'}">${icon(playing ? 'pause' : 'play')}</button>
          <button id="np-next" aria-label="Следующий трек">${icon('next')}</button>
          ${preview ? '' : `<button class="sm ${playerState.repeat !== 'off' ? 'toggle-on' : ''}" id="np-repeat" aria-label="Повтор: ${repeatLabel}">${icon('repeat')}<span>${repeatLabel}</span></button>`}
        </div>
        <div class="input-row np-actions">
          ${preview ? previewActions(cur) : `
          <button id="np-lyrics" aria-pressed="${Boolean(lyricsTrackId)}">${icon('lyrics')} Текст</button>
          <button id="np-add-pl" style="flex:1">${icon('addPlaylist')} В плейлист</button>
          ${nowPlayingFileAction(cur)}`}
        </div>
      </div>
    </div>
  `;
}

function nowPlayingFileAction(track: LocalTrack): string {
  return isDownloaded(track)
    ? `<button id="np-export-track" style="flex:1">${icon('share')} В «Файлы»</button>`
    : downloadButton(track.sourceTrackId || '', true);
}

function closeNowPlaying(): void {
  dragging = null;
  showNowPlaying = false;
  lyricsTrackId = null;
  syncLyrics = null;
  document.getElementById('np-overlay')?.remove();
}

function syncNowPlayingTrack(): void {
  dragging = null;
  const track = previews.candidate ?? playerState.currentTrack;
  const sheet = document.querySelector<HTMLElement>('#np-overlay .sheet');
  if (!track || !sheet) return closeNowPlaying();
  lyricsTrackId = null;
  syncLyrics = null;
  sheet.querySelector('#lyrics-panel')?.remove();
  sheet.querySelector('#np-lyrics')?.setAttribute('aria-pressed', 'false');
  const cover = sheet.querySelector<HTMLElement>('.np-cover')!;
  cover.hidden = false;
  updateCover(cover, currentCoverUrl(track));
  sheet.style.removeProperty('--cover-rgb');
  applyNowPlayingBackground(sheet);
  sheet.querySelector('#np-title')!.textContent = track.title;
  sheet.querySelector('#np-artist')!.textContent = track.artist;
  if ('coverUrl' in track) {
    sheet.querySelector('.np-actions')!.innerHTML = previewActions(track);
    return;
  }
  sheet.querySelector('h2 small')!.textContent = isDownloaded(track) ? 'Офлайн' : 'Онлайн';
  sheet.querySelector('.np-actions button:last-child')!.outerHTML = nowPlayingFileAction(track);
}

function bindNowPlaying(): void {
  document.getElementById('np-queue')?.addEventListener('click', openQueue);
  document.getElementById('np-lyrics')?.addEventListener('click', () => {
    if (!lyricsTrackId) return openLyrics();
    lyricsTrackId = null;
    render();
  });
  document.getElementById('np-close')?.addEventListener('click', closeNowPlaying);
  document.getElementById('np-overlay')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeNowPlaying();
  });
  bindScrubber(document.querySelector('#np-scrubber'));
  if (previews.candidate) {
    document.getElementById('np-prev')?.addEventListener('click', previewPrev);
    document.getElementById('np-play')?.addEventListener('click', togglePreview);
    document.getElementById('np-next')?.addEventListener('click', previewNext);
    document.querySelector('.np-actions')?.addEventListener('click', (event) => {
      if (!previews.candidate || !(event.target instanceof Element)) return;
      if (event.target.closest('#np-save')) void saveCandidate(previews.candidate);
      if (event.target.closest('[data-dl-id]')) void handleDownloadCandidate(previews.candidate);
    });
    return;
  }
  document.getElementById('np-shuffle')?.addEventListener('click', () => engine.setShuffle(!playerState.shuffle));
  document.getElementById('np-prev')?.addEventListener('click', () => void engine.previous('np'));
  document.getElementById('np-play')?.addEventListener('click', () => void engine.togglePlayPause());
  document.getElementById('np-next')?.addEventListener('click', () => void engine.next('np'));
  document.getElementById('np-repeat')?.addEventListener('click', () => engine.cycleRepeat());
  document.getElementById('np-add-pl')?.addEventListener('click', () => {
    if (playerState.currentTrack) {
      playlistModalTrackId = playerState.currentTrack.id;
      render();
    }
  });
  document.querySelector('.np-actions')?.addEventListener('click', (event) => {
    const track = playerState.currentTrack;
    if (!track || !(event.target instanceof Element)) return;
    if (event.target.closest('#np-export-track')) void handleExportTrack(track.id);
    if (event.target.closest('[data-dl-id]')) {
      const candidate = remoteCandidate(track);
      if (candidate) void handleDownloadCandidate(candidate);
    }
  });
}

function queueTrackInfo(track: LocalTrack): string {
  return `<span class="cover">${renderCover(track)}</span>
    <span class="track-meta">
      <span class="track-title">${esc(track.title)}</span>
      <span class="track-sub">${esc(track.artist)}</span>
    </span>`;
}

function renderTrackMenu(): string {
  if (!trackMenuId) return '';
  const track = tracks.find((t) => t.id === trackMenuId);
  if (!track) return '';
  return `
    <div class="overlay" id="track-menu-overlay">
      <div class="sheet" role="dialog" aria-label="Действия с треком">
        <div class="sheet-head">
          ${queueTrackInfo(track)}
          <button id="track-menu-close" aria-label="Закрыть">${icon('close')}</button>
        </div>
        <div class="track-menu">
          <button id="play-next">${icon('playNext')} Играть далее</button>
          <button id="queue-end">${icon('queueEnd')} В конец очереди</button>
          <button id="open-queue">${icon('queue')} Очередь</button>
          <button data-open-pl="${esc(track.id)}">${icon('addPlaylist')} Добавить в плейлист</button>
          ${isDownloaded(track) ? `<button data-export-track="${esc(track.id)}">${icon('share')} Поделиться / В «Файлы»</button>` : ''}
          <button id="edit-track">${icon('edit')} Редактировать</button>
          ${isDownloaded(track) && remoteCandidate(track)
            ? `<button data-remove-download="${esc(track.id)}">${icon('remove')} Удалить загрузку</button>` : ''}
        </div>
        ${selectedPlaylistId
          ? `<button class="danger" data-rm-from-pl="${esc(track.id)}">${icon('remove')} Убрать из плейлиста</button>`
          : `<button class="danger" data-del-track="${esc(track.id)}">${icon('trash')} Удалить из медиатеки</button>`}
      </div>
    </div>`;
}

function renderTrackEditor(): string {
  if (!editingTrack) return '';
  const { title, artist, album } = editingTrack;
  return `
    <div class="overlay" id="edit-overlay">
      <form class="sheet" id="track-editor" role="dialog" aria-label="Редактировать трек">
        <div class="sheet-head">
          <h2>Редактировать трек</h2>
          <button type="button" id="edit-cancel">Отмена</button>
        </div>
        <label>Название<input class="text-input" name="title" required value="${esc(title)}" /></label>
        <label>Исполнитель<input class="text-input" name="artist" required value="${esc(artist)}" /></label>
        <label>Альбом<input class="text-input" name="album" value="${esc(album)}" /></label>
        <button class="primary" type="submit">${icon('check')} Сохранить</button>
      </form>
    </div>`;
}

function renderQueueSheet(): string {
  if (!showQueue) return '';
  const start = playerState.currentIndex + 1;
  const upcoming = engine.getQueue().slice(start);
  const editing = editingQueue && upcoming.length > 1;
  const current = playerState.currentTrack;
  return `
    <div class="overlay" id="queue-overlay">
      <div class="sheet" role="dialog" aria-label="Очередь">
        <div class="sheet-head">
          <h2>Очередь</h2>
          <button id="queue-close">Закрыть</button>
        </div>
        ${current ? `<div class="track-row playing">${queueTrackInfo(current)}${icon('note')}</div>` : ''}
        ${upcoming.length ? `
          <div class="queue-caption">
            <span>Далее · ${upcoming.length}</span>
            ${upcoming.length > 1 ? `<button class="sm" id="queue-order" aria-pressed="${editing}">
              ${icon(editing ? 'check' : 'sort')} ${editing ? 'Готово' : 'Изменить порядок'}</button>` : ''}
          </div>
          ${queueList.render(upcoming.length, (i) => {
            const track = upcoming[i];
            return `
              <div class="track-row">
                ${editing ? `<div class="queue-track">${queueTrackInfo(track)}</div>
                  <button class="queue-step" data-queue-up="${start + i}" aria-label="Выше · ${esc(track.title)}" ${i ? '' : 'disabled'}>${icon('back')}</button>
                  <button class="queue-step" data-queue-down="${start + i}" aria-label="Ниже · ${esc(track.title)}" ${i + 1 < upcoming.length ? '' : 'disabled'}>${icon('back')}</button>`
                : `<button class="queue-track" data-queue-play="${start + i}">
                  ${queueTrackInfo(track)}
                  ${icon('play')}
                </button>
                <button class="queue-remove" data-queue-remove="${start + i}" aria-label="Убрать из очереди: ${esc(track.title)}">
                  ${icon('remove')}
                </button>`}
              </div>`;
          })}` : '<div class="queue-caption">В очереди больше нет треков</div>'}
      </div>
    </div>`;
}

function renderPlaylistPickerModal(): string {
  if (!playlistModalTrackId) return '';
  const track = tracks.find((t) => t.id === playlistModalTrackId);
  if (!track) return '';

  return `
    <div class="overlay" id="pl-modal-overlay">
      <div class="sheet">
        <div class="sheet-head">
          <h2>В плейлист: ${esc(track.title)}</h2>
          <button class="sm" id="pl-modal-close">Готово</button>
        </div>
        <div class="input-row">
          <input id="modal-new-pl" class="text-input" type="text" placeholder="Новый плейлист..." />
          <button id="modal-create-pl" class="primary" aria-label="Создать плейлист">${icon('plus')}</button>
        </div>
        <div class="track-list">
          ${playlists
            .map((pl) => {
              const checked = pl.trackIds.includes(track.id);
              return `
                <div class="check-item ${checked ? 'checked' : ''}" data-toggle-pl="${esc(pl.id)}">
                  <span>${icon(pl.isSystem ? 'heart' : 'folder')} ${esc(pl.name)} (${pl.trackIds.length})</span>
                  <strong>${icon(checked ? 'check' : 'plus')} ${checked ? 'В плейлисте' : 'Добавить'}</strong>
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    </div>
  `;
}

let updateWaiting = false;

function updateLabel(): string {
  if (updatingApp) return icon('loading') + ' Проверка обновлений…';
  return icon('refresh') + (updateWaiting ? ' Установить обновление' : ' Проверить обновления');
}

function syncUpdateButton(): void {
  const button = document.querySelector<HTMLButtonElement>('#btn-update-app');
  if (!button) return;
  button.disabled = updatingApp || backupBusy || importingFiles || transfers.active.size > 0;
  button.innerHTML = updateLabel();
}

function canUpdate(): boolean {
  if (authPhase !== 'open' || !showSettings) return false;
  if (loadingAudio() || playerState.status === 'playing' || previews.state === 'playing') {
    showToast('Поставьте музыку на паузу перед обновлением');
    return false;
  }
  if (backupBusy || importingFiles || transfers.active.size || backupParts.length || savingCollections.size) {
    showToast('Завершите загрузки, импорт или экспорт перед обновлением');
    return false;
  }
  if (editingTrack || document.querySelector('#set-overlay input:checked#cfg-forget') ||
      Array.from(document.querySelectorAll<HTMLInputElement>('#set-overlay input.text-input'))
        .some((input) => input.value !== input.defaultValue)) {
    showToast('Сохраните изменения перед обновлением');
    return false;
  }
  return true;
}

async function updateApp(): Promise<void> {
  if (updatingApp || !canUpdate()) return;
  updatingApp = true;
  syncUpdateButton();
  try {
    const result = await installUpdate(canUpdate);
    if (result === 'current') showToast('Установлена последняя версия', 'ok');
    if (result === 'activated' && canUpdate()) {
      flushPlayback();
      window.location.reload();
    }
  } catch {
    showToast('Не удалось обновить приложение. Проверьте подключение к сети.', 'err');
  } finally {
    updatingApp = false;
    syncUpdateButton();
  }
}

function formatLog(): string {
  return logs
    .slice(-40)
    .reverse()
    .map((e) => `[${e.timeStr}] [${e.visibility === 'hidden' ? 'BG' : 'FG'}] [${e.category}] ${e.message}`)
    .join('\n');
}

function renderSettingsModal(): string {
  if (!showSettings) return '';
  const busy = backupBusy || updatingApp || importingFiles || transfers.active.size > 0;
  const logText = formatLog();

  return `
    <div class="overlay" id="set-overlay">
      <div class="sheet">
        <div class="sheet-head">
          <h2>Настройки и Диагностика</h2>
          <button class="sm" id="set-close">Закрыть</button>
        </div>
        <button id="btn-update-app" ${busy ? 'disabled' : ''}>
          ${updateLabel()}
        </button>
        <button id="set-import" ${busy ? 'disabled' : ''}>${icon('plus')} Импортировать файлы</button>
        <button id="btn-lock-app" class="danger" ${busy ? 'disabled' : ''}>${icon('lock')} Заблокировать / Выйти</button>

        <div class="card" style="display:flex;flex-direction:column;gap:10px">
          <label style="font-size:13px;color:var(--muted)">URL прокси-адаптера (Relay):</label>
          <input id="cfg-relay" class="text-input" type="url" placeholder="https://personal-music-relay.yourname.workers.dev" value="${esc(sourceConfig.relayUrl)}" />
          <label style="font-size:13px;color:var(--muted)">Личный токен доступа (опционально):</label>
          <input id="cfg-token" class="text-input" type="password" placeholder="${sourceConfig.relayToken ? 'Токен сохранён' : 'Если задан PERSONAL_TOKEN в Worker'}" autocomplete="off" data-configured="${Boolean(sourceConfig.relayToken)}" />
          ${sourceConfig.relayToken ? '<label><input type="checkbox" id="cfg-forget" /> Удалить сохранённый токен</label>' : ''}
          <label style="font-size:13px;color:var(--muted)">Домен-зеркало iMusic:</label>
          <input id="cfg-origin" class="text-input" type="url" value="${esc(sourceConfig.imusicOrigin)}" />
          <button id="cfg-save" class="primary">Сохранить настройки</button>
        </div>

        <div class="card" style="display:flex;flex-direction:column;gap:10px">
          <strong style="font-size:14px">Бэкап и защита коллекции (iCloud Drive / Файлы)</strong>
          <div style="font-size:12px;color:var(--muted);line-height:1.4">
            ZIP содержит скачанные аудиофайлы и обложки. Плейлисты и данные всех треков, включая онлайн-треки, сохраняются в <code>playlists-backup.json</code>.
          </div>
          ${backupIssues.length ? `<div class="banner err" role="alert">${esc(backupIssues.join(' · '))}</div>` : ''}
          ${backupParts.length ? `
            <strong>Бэкап подготовлен. Сохраните ${backupParts.length === 1 ? 'архив' : 'все части'} в «Файлы».</strong>
            ${backupParts.map((file, index) => `<button data-backup-part="${index}" ${busy ? 'disabled' : ''}>
              ${icon(sharedParts.has(file) ? 'check' : 'share')} Сохранить ${index + 1}/${backupParts.length} · ${formatBytes(file.size)}
            </button>`).join('')}
            <button id="backup-dismiss" ${busy ? 'disabled' : ''}>Завершить экспорт</button>` : ''}
          ${backupStatus ? `<div id="backup-status-text" class="banner">${esc(backupStatus)}</div>` : ''}
          <div class="action-bar">
            <button id="btn-backup-full" class="primary" ${busy || backupParts.length || tracks.length === 0 ? 'disabled' : ''}>${icon('archive')} Полный бэкап (.zip)</button>
            <button id="btn-backup-json" ${busy ? 'disabled' : ''}>${icon('document')} playlists-backup.json</button>
          </div>
          <label class="file-btn ${busy ? 'disabled' : ''}" for="restore-backup-input" style="width:100%">
            ${icon('download')} Восстановить из ZIP или JSON. Для набора выберите все части вместе
          </label>
          <input id="restore-backup-input" type="file" multiple ${busy ? 'disabled' : ''} accept=".zip,.json,application/zip,application/json,audio/*,.mp3,.m4a,.wav,.flac,.aac" />
        </div>

        <div class="card" style="display:flex;flex-direction:column;gap:8px;font-size:13px">
          <div id="quota-info"><div>OPFS: <b>${quota.opfsSupported ? 'доступно' : 'недоступно'}</b> · Занято: <b>${formatBytes(quota.usageBytes)}</b></div>
          <div>Доступно примерно: ${quota.quotaBytes ? formatBytes(Math.max(0, quota.quotaBytes - quota.usageBytes)) : 'нет данных'}</div>
          <div>Постоянное хранение: ${quota.persisted ? 'включено' : 'не подтверждено'}</div></div>
          <button id="check-integrity" ${busy || !quota.opfsSupported ? 'disabled' : ''}>Проверить медиатеку</button>
          ${integrityReport ? integrityReport.length
            ? `<div class="log-box" role="status">Замечания (${integrityReport.length}):\n${esc(integrityReport.join('\n'))}</div>`
            : '<div class="ok" role="status">Проверка завершена. Ошибок не найдено.</div>' : ''}
          <div style="display:flex;align-items:center;justify-content:space-between">
            <span>Фоновый переход iOS:</span>
            <button id="set-mode" class="sm">${playerState.transitionMode === 'pre-end' ? 'Pre-end (-0.45s)' : 'Standard (ended)'}</button>
          </div>
        </div>

        <div class="log-box diagnostic-log">${esc(logText || 'Лог пуст')}</div>
      </div>
    </div>
  `;
}

function render(): void {
  if (authPhase !== 'open') return;
  const root = document.getElementById('app');
  if (!root) return;
  if (!showNowPlaying || lyricsTrackId !== playerState.currentTrack?.id) lyricsTrackId = null;

  const titles: Record<TabId, string> = {
    library: 'Медиатека',
    downloaded: 'Скачанные',
    playlists: 'Плейлисты',
    search: collection ? (collection.card.source === 'imusic' ? 'iMusic' : 'Audius') : 'Поиск музыки',
  };

  // Анимируем только новые панели и сообщения.
  const restoreForm = captureFormState(root);
  const openOverlays = new Set(Array.from(root.querySelectorAll('.overlay'), (el) => el.id));
  const previousToast = root.querySelector('.toast')?.textContent;
  const settingsScroll = root.querySelector('#set-overlay .sheet')?.scrollTop ?? 0;
  const queueScroll = root.querySelector('#queue-overlay .sheet')?.scrollTop ?? 0;

  dragging = null;
  list.disconnect();
  queueList.disconnect();
  root.innerHTML = `
    <header class="topbar">
      <h1>${titles[activeTab]}</h1>
      <div class="topbar-actions">
        ${activeTab === 'library' ? `<button class="icon-btn" id="btn-import" title="Импортировать файлы" aria-label="Импортировать файлы">${icon('plus')}</button>` : ''}
        ${activeTab !== 'search' ? `<button class="icon-btn" id="btn-top-search" title="Поиск музыки" aria-label="Поиск музыки">${icon('search')}</button>` : ''}
        <button class="icon-btn" id="btn-settings" title="Настройки" aria-label="Настройки">${icon('settings')}</button>
      </div>
    </header>
    <div id="connection" role="status"></div>
    ${activeTab === 'downloaded' && !selectedGroup ? `<div id="download-activity">${transfers.render()}</div>` : ''}
    <input id="import-files-input" type="file" multiple accept="audio/*,.mp3,.m4a,.wav,.flac,.aac,.zip,application/zip" />

    ${activeTab === 'search' ? renderSearchTab() : activeTab === 'playlists' ? renderPlaylistsTab() : renderLibraryTab()}

    <nav class="tabbar">
      <button class="tab-btn ${activeTab === 'library' ? 'active' : ''}" data-tab="library" title="Медиатека · повторное нажатие вверху открывает фильтр">
        ${icon('note')}<span>Медиатека</span>
      </button>
      <button class="tab-btn ${activeTab === 'playlists' ? 'active' : ''}" data-tab="playlists">
        ${icon('folder')}<span>Плейлисты</span>
      </button>
      <button class="tab-btn ${activeTab === 'search' ? 'active' : ''}" data-tab="search">
        ${icon('search')}<span>Поиск</span>
      </button>
      <button class="tab-btn ${activeTab === 'downloaded' ? 'active' : ''}" data-tab="downloaded" title="Скачанные · повторное нажатие вверху открывает фильтр">
        ${icon('download')}<span>Скачанные</span>${transfers.badge()}
      </button>
    </nav>

    ${renderNowPlayingSheet()}
    ${renderTrackMenu()}
    ${renderTrackEditor()}
    ${renderQueueSheet()}
    ${renderPlaylistPickerModal()}
    ${renderSettingsModal()}
    ${toastState ? `<div class="toast ${toastState.kind}" role="status">${esc(toastState.text)}</div>` : ''}
  `;

  root.querySelectorAll('.overlay').forEach((el) => {
    if (!openOverlays.has(el.id)) el.classList.add('opening');
  });
  const toast = root.querySelector('.toast');
  if (toast && toast.textContent !== previousToast) toast.classList.add('opening');
  const count = root.querySelector('.library-toolbar .library-count');
  if (count) root.querySelector('.topbar h1')?.append(count.cloneNode(true));
  root.querySelector('.tab-btn.active')?.setAttribute('aria-current', 'page');
  syncConnection();
  const queueSheet = root.querySelector('#queue-overlay .sheet');
  const settingsSheet = root.querySelector('#set-overlay .sheet');
  if (settingsSheet) settingsSheet.scrollTop = settingsScroll;
  const playingSheet = root.querySelector<HTMLElement>('#np-overlay .sheet');
  if (playingSheet) applyNowPlayingBackground(playingSheet);

  coverObserver?.disconnect();
  observeCovers(root);
  mountList();
  bindDomEvents();
  if (queueSheet) queueSheet.scrollTop = queueScroll;
  syncPlaybackDom();
  restoreForm();
}

function openTrackMenu(button: HTMLElement): void {
  trackMenuId = button.dataset.trackMenu ?? null;
  document.getElementById('app')?.insertAdjacentHTML('beforeend', renderTrackMenu());
  const sheet = document.querySelector<HTMLElement>('#track-menu-overlay .sheet');
  if (!sheet) return;
  sheet.parentElement?.classList.add('opening');
  bindSwipe(sheet, 'sheet');
  observeCovers(sheet);
  bindTrackMenu(button);
  document.getElementById('track-menu-close')?.focus({ preventScroll: true });
}

function bindTrackMenu(trigger?: HTMLElement): void {
  const overlay = document.getElementById('track-menu-overlay');
  if (!overlay) return;
  const closeMenu = () => {
    trackMenuId = null;
    removeOverlay('track-menu-overlay');
    trigger?.focus({ preventScroll: true });
  };
  document.getElementById('track-menu-close')?.addEventListener('click', closeMenu);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) closeMenu();
  });

  const enqueue = (next: boolean) => {
    const track = tracks.find((t) => t.id === trackMenuId);
    if (!track) return;
    trackMenuId = null;
    showQueue = !playerState.currentTrack;
    removeOverlay('track-menu-overlay');
      if (!isDownloaded(track)) playingDownloads = false;
    if (next) engine.playNext(track);
    else engine.addToQueueEnd(track);
    if (!showQueue) showToast(next ? 'Трек сыграет следующим' : 'Трек добавлен в конец очереди', 'ok', 1800);
  };
  document.getElementById('play-next')?.addEventListener('click', () => enqueue(true));
  document.getElementById('queue-end')?.addEventListener('click', () => enqueue(false));

  document.getElementById('open-queue')?.addEventListener('click', openQueue);

  document.querySelector<HTMLElement>('[data-remove-download]')?.addEventListener('click', async (event) => {
    const id = (event.currentTarget as HTMLElement).dataset.removeDownload;
    if (!id) return;
    trackMenuId = null;
    if (playerState.currentTrack?.id === id) engine.stop();
    try {
      await storage.removeDownload(id);
      if (playingDownloads) removeTrackFromQueue(id);
      await refreshLibrary();
      showToast('Загрузка удалена. Трек остался в медиатеке.', 'ok');
    } catch {
      render();
      showToast('Не удалось удалить загрузку', 'err');
    }
  });

  document.querySelectorAll<HTMLElement>('[data-del-track]').forEach((el) => {
    el.addEventListener('click', async () => {
      const id = el.dataset.delTrack;
      if (!id) return;
      const track = tracks.find((entry) => entry.id === id);
      if (!track) return;
      const warning = isDownloaded(track) && !remoteCandidate(track)
        ? ' Файл будет удалён с устройства. Без копии его не восстановить.' : '';
      if (!confirm('Удалить «' + track.title + '» из медиатеки и всех плейлистов?' + warning)) return;
      trackMenuId = null;
      if (playerState.currentTrack?.id === id) engine.stop();
      try {
        await storage.deleteTrack(id);
      } catch (err) {
        render();
        return showToast(storageError(err), 'err');
      }
      storage.covers.delete(id);
      coverColors.delete(id);
      removeTrackFromQueue(id);
      await refreshLibrary();
    });
  });

  document.querySelectorAll<HTMLElement>('[data-export-track]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.exportTrack;
      if (!id) return;
      closeMenu();
      void handleExportTrack(id);
    });
  });

  document.querySelectorAll<HTMLElement>('[data-rm-from-pl]').forEach((el) => {
    el.addEventListener('click', async () => {
      if (!selectedPlaylistId || !el.dataset.rmFromPl) return;
      trackMenuId = null;
      await storage.toggleTrackInPlaylist(selectedPlaylistId, el.dataset.rmFromPl);
      await refreshLibrary();
    });
  });

  document.getElementById('edit-track')?.addEventListener('click', () => {
    const track = tracks.find((t) => t.id === trackMenuId);
    if (!track) return;
    const { id, title, artist, album } = track;
    editingTrack = { id, title, artist, album };
    trackMenuId = null;
    render();
    const input = document.querySelector<HTMLInputElement>('#track-editor [name=title]');
    input?.focus();
    input?.select();
  });
}

function openQueue(): void {
  editingQueue = false;
  trackMenuId = null;
  removeOverlay('track-menu-overlay');
  showQueue = true;
  refreshQueueSheet();
}

function refreshQueueSheet(): void {
  const previous = document.getElementById('queue-overlay');
  const scroll = previous?.querySelector('.sheet')?.scrollTop ?? 0;
  queueList.disconnect();
  removeOverlay('queue-overlay');
  if (!showQueue) return;
  document.getElementById('app')?.insertAdjacentHTML('beforeend', renderQueueSheet());
  const sheet = document.querySelector<HTMLElement>('#queue-overlay .sheet');
  if (!sheet) return;
  if (!previous) sheet.parentElement?.classList.add('opening');
  observeCovers(sheet);
  bindSwipe(sheet, 'sheet');
  bindQueueSheet();
  sheet.scrollTop = scroll;
}

function bindQueueSheet(): void {
  const overlay = document.getElementById('queue-overlay');
  if (!overlay) return;
  queueList.mount(observeCovers, unobserveCovers);
  overlay.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>('button');
    if (!button && event.target !== overlay) return;
    if (button?.id === 'queue-order') {
      editingQueue = !editingQueue;
      refreshQueueSheet();
      document.getElementById('queue-order')?.focus({ preventScroll: true });
      return;
    }
    if (button?.classList.contains('queue-step')) {
      const up = button.dataset.queueUp !== undefined;
      const from = Number(button.dataset.queueUp ?? button.dataset.queueDown);
      const to = from + (up ? -1 : 1);
      if (engine.moveUpcoming(from, to)) {
        refreshQueueSheet();
        requestAnimationFrame(() => {
          const target = document.querySelector<HTMLButtonElement>(`[data-queue-${up ? 'up' : 'down'}="${to}"]`);
          const focus = target?.disabled ? target.parentElement?.querySelector<HTMLButtonElement>('button:enabled') : target;
          focus?.focus({ preventScroll: true });
          focus?.scrollIntoView({ block: 'nearest' });
        });
      }
      return;
    }
    if (button?.dataset.queueRemove !== undefined) {
      engine.removeFromQueue(Number(button.dataset.queueRemove));
      return;
    }
    showQueue = false;
    queueList.disconnect();
    removeOverlay('queue-overlay');
    if (button?.dataset.queuePlay !== undefined) void engine.playIndex(Number(button.dataset.queuePlay), 'queue');
  });
}

function bindTrackEditor(): void {
  const form = document.querySelector<HTMLFormElement>('#track-editor');
  if (!form) return;
  const cancel = () => {
    editingTrack = null;
    render();
  };
  document.getElementById('edit-cancel')?.addEventListener('click', cancel);
  document.getElementById('edit-overlay')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) cancel();
  });
  form.addEventListener('input', (event) => {
    const field = event.target as HTMLInputElement;
    const key = field.name;
    if (!editingTrack || (key !== 'title' && key !== 'artist' && key !== 'album')) return;
    editingTrack[key] = field.value;
    field.setCustomValidity(field.required && !field.value.trim() ? 'Заполните поле' : '');
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const draft = editingTrack;
    if (!draft) return;
    const patch = { title: draft.title.trim(), artist: draft.artist.trim(), album: draft.album.trim() };
    try {
      await storage.updateTrackMeta(draft.id, patch);
      const track = tracks.find((t) => t.id === draft.id);
      if (track) engine.syncTrackMetadata(Object.assign(track, patch));
      if (editingTrack === draft) editingTrack = null;
      render();
    } catch {
      showToast('Не удалось сохранить изменения', 'err');
    }
  });
}

function playList(list: LocalTrack[], index: number, shuffle = false): void {
  playingDownloads = activeTab === 'downloaded';
  void engine.playTracks(list, index, shuffle);
}

function removeTrackFromQueue(id: string): void {
  const queue = engine.getQueue();
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].id === id) engine.removeFromQueue(i);
  }
}

function bindDomEvents(): void {
  renderLyricsPanel();
  bindTrackMenu();
  bindQueueSheet();
  bindTrackEditor();
  document.querySelectorAll<HTMLElement>('.sheet').forEach((sheet) => bindSwipe(sheet, 'sheet'));
  const playlist = document.querySelector<HTMLElement>('.playlist-detail');
  if (playlist) bindSwipe(playlist, 'detail', () => document.getElementById('btn-pl-back')?.click());
  const artistDetail = document.querySelector<HTMLElement>('.artist-detail');
  if (artistDetail) bindSwipe(artistDetail, 'detail', () => document.getElementById('btn-artist-back')?.click());
  document.getElementById('btn-settings')?.addEventListener('click', () => {
    showSettings = true;
    render();
  });

  const openSearchWithFocus = () => {
    collection = null;
    activeTab = 'search';
    selectedPlaylistId = null;
    selectedGroup = null;
    render();
    const input = document.getElementById('search-input') as HTMLInputElement | null;
    if (input) input.focus();
  };

  document.getElementById('btn-top-search')?.addEventListener('click', openSearchWithFocus);
  document.getElementById('btn-home-open-search')?.addEventListener('click', () => {
    if (navigator.onLine !== false) return openSearchWithFocus();
    if (!filterOpen) document.getElementById('lib-filter-toggle')?.click();
    else document.getElementById('lib-filter')?.focus();
  });

  document.querySelectorAll<HTMLElement>('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextTab = btn.dataset.tab as TabId;
      if (nextTab === activeTab && !selectedGroup && !selectedPlaylistId && !collection) {
        if (window.scrollY > 4) window.scrollTo(0, 0);
        else if (activeTab === 'search') document.getElementById('search-input')?.focus();
        else if (activeTab === 'library' || activeTab === 'downloaded') {
          if (filterOpen) document.getElementById('lib-filter')?.focus();
          else document.getElementById('lib-filter-toggle')?.click();
        }
        return;
      }
      activeTab = nextTab;
      if (activeTab !== 'search') {
        collection = null;
        stopPreview();
      }
      if (activeTab === 'downloaded' || activeTab === 'library') {
        libraryFilter = '';
        filterOpen = false;
        libraryView = 'tracks';
      }
      selectedPlaylistId = null;
      selectedGroup = null;
      render();
      window.scrollTo(0, 0);
    });
  });

  // Library events
  document.querySelectorAll<HTMLButtonElement>('[data-library-view]').forEach((button) => {
    button.addEventListener('click', () => {
      libraryView = button.dataset.libraryView as LibraryView;
      render();
    });
  });
  document.getElementById('btn-artist-back')?.addEventListener('click', () => {
    selectedGroup = null;
    render();
    window.scrollTo(0, groupScroll);
  });

  document.getElementById('btn-play-all')?.addEventListener('click', () => {
    playList(getLibraryTracks(), 0);
  });

  document.getElementById('btn-shuffle-all')?.addEventListener('click', () => {
    const items = getLibraryTracks();
    playList(items, Math.floor(Math.random() * items.length), true);
  });

  document.getElementById('lib-sort')?.addEventListener('change', (e) => {
    librarySort = (e.target as HTMLSelectElement).value as LibrarySort;
    try {
      localStorage.setItem(SORT_KEY, librarySort);
    } catch {
      showToast('Сортировка сохранится только до перезагрузки');
    }
    render();
  });

  const importFiles = () => document.getElementById('import-files-input')?.click();
  document.getElementById('btn-import')?.addEventListener('click', importFiles);
  document.getElementById('set-import')?.addEventListener('click', importFiles);
  document.getElementById('import-files-input')?.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    void handleImportFiles(input.files);
    input.value = '';
  });

  const filter = document.querySelector<HTMLInputElement>('#lib-filter');
  document.getElementById('lib-filter-toggle')?.addEventListener('click', () => {
    if (libraryFilter && filter) {
      libraryFilter = filter.value = '';
      updateLibraryResults();
    }
    filterOpen = !filterOpen;
    document.getElementById('lib-filter-toggle')?.setAttribute('aria-expanded', String(filterOpen));
    document.querySelector('.filter-panel')?.toggleAttribute('inert', !filterOpen);
    if (filterOpen) filter?.focus();
  });

  filter?.addEventListener('input', () => {
    libraryFilter = filter.value;
    updateLibraryResults();
  });

  // Playlists events
  const playlistSearch = document.querySelector<HTMLInputElement>('#pl-filter');
  playlistSearch?.addEventListener('input', () => {
    playlistFilter = playlistSearch.value;
    updatePlaylistResults();
  });
  document.getElementById('pl-results')?.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('[data-clear-playlist]') && playlistSearch) {
      playlistFilter = playlistSearch.value = '';
      updatePlaylistResults();
      playlistSearch.focus();
    } else if (event.target.closest('[data-go-library]')) {
      document.querySelector<HTMLButtonElement>('[data-tab=library]')?.click();
    }
  });
  const renameForm = document.querySelector<HTMLFormElement>('#pl-rename-form');
  const renameInput = document.querySelector<HTMLInputElement>('#pl-rename-input');
  if (renameForm && renameInput) {
    document.getElementById('btn-pl-rename')?.addEventListener('click', () => {
      renameForm.hidden = false;
      renameInput.select();
      renameInput.focus();
    });
    document.getElementById('pl-rename-cancel')?.addEventListener('click', () => {
      renameForm.reset();
      renameForm.hidden = true;
    });
    renameForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const name = renameInput.value.trim();
      if (!selectedPlaylistId || !name) return renameInput.focus();
      try {
        await storage.renamePlaylist(selectedPlaylistId, name);
        renameForm.hidden = true;
        await refreshLibrary();
      } catch {
        showToast('Не удалось переименовать плейлист', 'err');
      }
    });
  }

  document.getElementById('pl-create')?.addEventListener('submit', async event => {
    event.preventDefault();
    const input = document.getElementById('new-pl-name') as HTMLInputElement | null;
    const name = input?.value.trim();
    if (!name) return input?.focus();
    const create = document.querySelector<HTMLButtonElement>('#btn-create-pl')!;
    if (create.disabled) return;
    create.disabled = true;
    try {
      await storage.createPlaylist(name);
      if (input?.value.trim() === name) input.value = '';
      await refreshLibrary();
    } catch (error) {
      showToast(storageError(error), 'err');
    } finally {
      create.disabled = false;
    }
  });

  document.querySelectorAll<HTMLElement>('[data-select-pl]').forEach((el) => {
    el.addEventListener('click', () => {
      playlistFilter = '';
      selectedPlaylistId = el.dataset.selectPl || null;
      render();
      window.scrollTo(0, 0);
    });
  });

  document.getElementById('btn-pl-back')?.addEventListener('click', () => {
    selectedPlaylistId = null;
    render();
  });

  document.getElementById('btn-pl-delete')?.addEventListener('click', async () => {
    if (!selectedPlaylistId) return;
    if (!confirm('Удалить плейлист? Треки останутся в медиатеке.')) return;
    await storage.deletePlaylist(selectedPlaylistId);
    selectedPlaylistId = null;
    await refreshLibrary();
  });

  document.getElementById('btn-pl-play')?.addEventListener('click', () => {
    const pl = playlists.find((p) => p.id === selectedPlaylistId);
    if (!pl) return;
    playList(getPlaylistTracks(pl), 0);
  });

  document.getElementById('btn-pl-shuffle')?.addEventListener('click', () => {
    const pl = playlists.find((p) => p.id === selectedPlaylistId);
    if (!pl) return;
    const list = getPlaylistTracks(pl);
    playList(list, Math.floor(Math.random() * list.length), true);
  });

  const detail = document.querySelector<HTMLElement>('.collection-detail');
  if (detail) bindSwipe(detail, 'detail', closeCollection);
  document.getElementById('collection-back')?.addEventListener('click', closeCollection);
  document.getElementById('save-collection')?.addEventListener('click', () => void saveCollection());
  document.querySelectorAll<HTMLElement>('[data-collection]').forEach(btn => {
    btn.addEventListener('click', () => {
      const card = cards.find(item => item.id === btn.dataset.collection);
      if (card) void openCollection(card);
    });
  });

  // Search events
  document.getElementById('provider-select')?.addEventListener('change', (e) => {
    cancelSearch();
    selectedProviderId = (e.target as HTMLSelectElement).value;
    searchResults = [];
    searchError = null;
    render();
  });

  document.getElementById('search-input')?.addEventListener('input', (e) => {
    searchQuery = (e.target as HTMLInputElement).value;
    cancelSearch();
    searchError = null;
    searchResults = [];
    syncSearchResults();
  });

  document.getElementById('search-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    void handleSearch();
  });

  bindNowPlaying();

  // Playlist picker modal
  document.getElementById('pl-modal-close')?.addEventListener('click', () => {
    playlistModalTrackId = null;
    render();
  });
  document.getElementById('pl-modal-overlay')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) {
      playlistModalTrackId = null;
      render();
    }
  });
  document.getElementById('modal-create-pl')?.addEventListener('click', async () => {
    const input = document.getElementById('modal-new-pl') as HTMLInputElement | null;
    const name = input?.value.trim();
    if (!name || !playlistModalTrackId) return;
    const pl = await storage.createPlaylist(name);
    await storage.toggleTrackInPlaylist(pl.id, playlistModalTrackId);
    if (input?.value.trim() === name) input.value = '';
    await refreshLibrary();
  });
  document.querySelectorAll<HTMLElement>('[data-toggle-pl]').forEach((el) => {
    el.addEventListener('click', async () => {
      const plId = el.dataset.togglePl;
      if (!plId || !playlistModalTrackId) return;
      await storage.toggleTrackInPlaylist(plId, playlistModalTrackId);
      await refreshLibrary();
    });
  });

  // Settings modal
  document.getElementById('check-integrity')?.addEventListener('click', () => void checkLibrary());
  document.getElementById('btn-update-app')?.addEventListener('click', () => void updateApp());
  document.getElementById('btn-lock-app')?.addEventListener('click', lockApp);
  document.getElementById('set-close')?.addEventListener('click', () => {
    showSettings = false;
    render();
  });
  document.getElementById('set-overlay')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) {
      showSettings = false;
      render();
    }
  });
  document.getElementById('cfg-save')?.addEventListener('click', () => {
    const relay = (document.getElementById('cfg-relay') as HTMLInputElement | null)?.value.trim().replace(/\/+$/, '') || '';
    const token = (document.getElementById('cfg-token') as HTMLInputElement | null)?.value.trim() || '';
    const origin = (document.getElementById('cfg-origin') as HTMLInputElement | null)?.value.trim().replace(/\/+$/, '') || 'https://two.imusic.fm';
    collectionCache.clear();
    collection = null;
    const forget = document.querySelector<HTMLInputElement>('#cfg-forget')?.checked;
    const changed = relay !== sourceConfig.relayUrl;
    try {
      if (relay) {
        const url = new URL(relay);
        if ((url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) ||
            url.username || url.password || url.search || url.hash) throw new Error();
      }
    } catch {
      return showToast('Проверьте HTTPS-адрес Relay', 'err');
    }
    cancelSearch();
    searchError = null;
    searchResults = [];
    transfers.failed.clear();
    sourceConfig = { relayUrl: relay, relayToken: forget ? '' : token || (changed ? '' : sourceConfig.relayToken), imusicOrigin: origin };
    if (!saveConfig(sourceConfig)) showToast('Настройки действуют только до перезагрузки', 'err');
    if (changed || forget) {
      try { clearRememberedAuth(); } catch { showToast('Не удалось сбросить сохранённый вход', 'err'); }
    }
    showSettings = false;
    render();
  });
  document.getElementById('set-mode')?.addEventListener('click', () => {
    engine.setTransitionMode(playerState.transitionMode === 'pre-end' ? 'ended' : 'pre-end');
  });
  document.querySelectorAll<HTMLButtonElement>('[data-backup-part]').forEach((button) => {
    button.addEventListener('click', async () => {
      const file = backupParts[Number(button.dataset.backupPart)];
      if (!file || backupBusy) return;
      backupBusy = true;
      try {
        const outcome = await shareOrDownloadFile(file);
        if (outcome !== 'cancelled') {
          sharedParts.add(file);
          showToast('Проверьте наличие архива в «Файлах»');
        }
      } catch (err) {
        showToast(storageError(err), 'err');
      } finally {
        backupBusy = false;
        render();
      }
    });
  });
  document.getElementById('backup-dismiss')?.addEventListener('click', () => {
    if (backupBusy || (backupParts.some((file) => !sharedParts.has(file)) &&
        !confirm('Не все части переданы. Завершить экспорт?'))) return;
    backupParts = [];
    sharedParts.clear();
    render();
  });
  document.getElementById('btn-backup-full')?.addEventListener('click', () => {
    void handleFullBackup();
  });
  document.getElementById('btn-backup-json')?.addEventListener('click', () => {
    void handlePlaylistsJsonBackup();
  });
  document.getElementById('restore-backup-input')?.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    void handleRestoreBackup(input.files);
    input.value = '';
  });
}

function updateProgressDomOnly(state: PlayerStateSnapshot): void {
  const miniBar = document.querySelector<HTMLElement>('.mini-progress > span');
  if (miniBar) {
    miniBar.style.width = state.duration > 0 ? `${Math.min(100, (state.currentTime / state.duration) * 100)}%` : '0%';
  }
  const scrubber = document.getElementById('np-scrubber') as HTMLInputElement | null;
  if (scrubber) {
    const maxDur = state.duration > 0 ? state.duration : 100;
    scrubber.max = String(maxDur);
    if (scrubber !== dragging) scrubber.value = String(Math.min(state.currentTime, maxDur));
  }
  const curEl = document.getElementById('np-time-cur');
  if (curEl) curEl.textContent = formatTime(dragging && dragging === scrubber ? dragging.valueAsNumber : state.currentTime);
  const durEl = document.getElementById('np-time-dur');
  if (durEl) durEl.textContent = formatTime(state.duration);
}

function flushPlayback(): void {
  if (authPhase === 'open') persistence.save(engine.getState(), playingDownloads, true);
}

function syncConnection(): void {
  const notice = document.getElementById('connection');
  if (notice) notice.innerHTML = connectionNotice(activeTab === 'downloaded');
  const search = document.querySelector<HTMLButtonElement>('#btn-home-open-search');
  if (search) {
    const offline = navigator.onLine === false;
    search.hidden = offline && !document.getElementById('lib-filter');
    search.querySelector('span')!.textContent = offline ? 'Найти в моих треках' : 'Найти музыку...';
  }
}

window.addEventListener('online', syncConnection);
window.addEventListener('offline', syncConnection);
window.addEventListener('pagehide', flushPlayback);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushPlayback();
  else syncConnection();
});

engine.subscribe((state) => {
  if (authPhase !== 'open') {
    playerState = state;
    if (state.status === 'playing') engine.stop();
    return;
  }
  const prev = playerState;
  playerState = state;
  persistence.save(state, playingDownloads);
  if (state.status === 'error' && prev.status !== 'error' && state.errorMessage) {
    showToast(state.errorMessage, 'err');
  }

  const changedTrack = prev.currentTrack?.id !== state.currentTrack?.id;
  if (changedTrack) storage.covers.pinned = state.currentTrack?.id;
  if (changedTrack && showNowPlaying && !previews.candidate) syncNowPlayingTrack();
  if (lyricsTrackId === state.currentTrack?.id) syncLyrics?.(state.currentTime);

  if (showQueue && (changedTrack || prev.currentIndex !== state.currentIndex ||
      prev.shuffle !== state.shuffle || prev.queueLength !== state.queueLength)) {
    refreshQueueSheet();
  }
  if (prev.transitionMode !== state.transitionMode) {
    const mode = document.getElementById('set-mode');
    if (mode) mode.textContent = state.transitionMode === 'pre-end' ? 'Pre-end (-0.45s)' : 'Standard (ended)';
  }
  if (prev.shuffle !== state.shuffle || prev.repeat !== state.repeat) {
    const shuffle = document.getElementById('np-shuffle');
    shuffle?.classList.toggle('toggle-on', state.shuffle);
    shuffle?.setAttribute('aria-pressed', String(state.shuffle));
    const repeat = document.getElementById('np-repeat');
    if (repeat) {
      const label = state.repeat === 'one' ? '1' : state.repeat === 'all' ? 'Все' : 'Выкл';
      repeat.classList.toggle('toggle-on', state.repeat !== 'off');
      repeat.setAttribute('aria-label', 'Повтор: ' + label);
      repeat.querySelector('span')!.textContent = label;
    }
  }
  if (changedTrack || prev.status !== state.status) syncPlaybackDom();
  else if (!previews.candidate) updateProgressDomOnly(state);
});

diagLog.subscribe((entries) => {
  logs = entries;
  const box = document.querySelector('.diagnostic-log');
  if (box) box.textContent = formatLog() || 'Лог пуст';
});

async function bootstrap(): Promise<void> {
  quota = await storage.init();
  await refreshLibrary();
  if (authPhase !== 'open') return;
  playingDownloads = persistence.restore(tracks);
  if (tracks.length && !engine.getState().queueLength) engine.setQueue(tracks);
  if (tracks.length > 0) {
    activeTab = 'library';
    render();
    // Фоновая индексация SHA-256 для треков, скачанных до Этапа 2
    void storage.ensureTrackHashes().then((updated) => {
      if (updated > 0) void refreshLibrary(false);
    });
  }
}

function enterLibrary(token?: string): void {
  let saved = true;
  if (token !== undefined) {
    sourceConfig.relayToken = token;
    saved = saveConfig(sourceConfig);
    if (saved) {
      try {
        rememberAuth();
      } catch {
        saved = false;
      }
    }
  }
  authPhase = 'open';
  activeTab = 'library';
  render();
  if (!libraryStarted) {
    libraryStarted = true;
    void bootstrap().catch((error) => {
      libraryStarted = false;
      showToast('Медиатека недоступна. ' + storageError(error) + ' Повторите запуск.', 'err', 8000);
    });
  }
  if (!saved) showToast('Вход действует до перезагрузки страницы. Браузер запретил сохранение.', 'info');
}

function lockApp(): void {
  authPhase = 'locked';
  cancelSearch();
  searchQuery = '';
  searchResults = [];
  searchError = null;
  transfers.cancelAll();
  backupParts = [];
  sharedParts.clear();
  backupIssues = [];
  showSettings = false;
  showNowPlaying = false;
  showQueue = false;
  trackMenuId = null;
  editingTrack = null;
  playlistModalTrackId = null;
  selectedGroup = null;
  selectedPlaylistId = null;
  lyricsTrackId = null;
  syncLyrics = null;
  stopPreview();
  engine.stop();
  persistence.clear();
  list.disconnect();
  queueList.disconnect();
  coverObserver?.disconnect();
  storage.covers.clear();
  coverColors.clear();
  clearOfflineArtwork();
  try {
    clearRememberedAuth();
  } catch {
    // Продолжаем блокировку текущей страницы.
  }
  collectionCache.clear();
  collection = null;
  sourceConfig.relayToken = '';
  saveConfig(sourceConfig);
  renderLock();
}

function renderLock(message = ''): void {
  const root = document.getElementById('app');
  if (!root) return;
  const checking = authPhase === 'checking';
  root.innerHTML = `
    <main class="auth-screen">
      <section class="auth-card" aria-labelledby="auth-title">
        <img class="auth-app-icon" src="./apple-touch-icon.png" width="84" height="84" alt="" />
        <h1 id="auth-title">Моя музыка</h1>
        ${checking ? `<p class="auth-status" role="status">${icon('loading')} Проверка доступа…</p>` : `
          <form id="auth-form" method="post">
            <label for="auth-password">Пароль</label>
            <input id="auth-password" class="text-input" name="password" type="password"
              autocomplete="current-password" autocapitalize="off" spellcheck="false"
              placeholder="Введите пароль" aria-describedby="auth-error" required />
            <button id="auth-submit" type="submit" class="primary">Войти</button>
            <p id="auth-error" role="alert">${esc(message)}</p>
          </form>`}
      </section>
    </main>`;

  const form = root.querySelector<HTMLFormElement>('#auth-form');
  const input = root.querySelector<HTMLInputElement>('#auth-password');
  const submit = root.querySelector<HTMLButtonElement>('#auth-submit');
  const error = root.querySelector('#auth-error');
  if (!form || !input || !submit || !error) return;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const token = input.value.trim();
    if (submit.disabled || !token) return;
    submit.disabled = true;
    input.readOnly = true;
    submit.textContent = 'Проверяем…';
    error.textContent = '';
    input.removeAttribute('aria-invalid');
    try {
      const verified = await verifyPasscode(sourceConfig.relayUrl || DEFAULT_RELAY_URL, token);
      if (verified !== 'invalid') {
        enterLibrary(verified === 'accepted' ? token : undefined);
        return;
      }
      input.value = '';
      input.setAttribute('aria-invalid', 'true');
      error.textContent = 'Неверный пароль. Попробуйте ещё раз.';
    } catch {
      error.textContent = 'Не удалось проверить пароль. Проверьте подключение и повторите попытку.';
    } finally {
      submit.disabled = false;
      input.readOnly = false;
      submit.textContent = 'Войти';
    }
  });
}

async function startApp(): Promise<void> {
  clearLegacyUrlToken();
  void registerApp((waiting) => {
    updateWaiting = waiting;
    syncUpdateButton();
  }).catch(() => diagLog.log('ERROR', 'Не удалось зарегистрировать Service Worker'));
  if (rememberedAuth) {
    enterLibrary();
    return;
  }
  renderLock();
  const relay = sourceConfig.relayUrl || DEFAULT_RELAY_URL;
  let message = '';
  try {
    const access = await localAccess(relay);
    if (access !== 'protected') {
      enterLibrary();
      if (access === 'offline') showToast('Нет связи с источником. Скачанная музыка доступна.');
      return;
    }
  } catch {
    message = 'Не удалось проверить доступ. Подключитесь к сети и попробуйте войти.';
  }
  authPhase = 'locked';
  renderLock(message);
}

// Delegate once so rows added during filtering and scrolling need no listeners.
const app = document.getElementById('app');
app?.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  if (event.target instanceof HTMLElement && event.target.matches('.track-meta[role=button]')) {
    event.preventDefault();
    if (!event.repeat) event.target.click();
  }
});

app?.addEventListener('click', (event) => {
  if (!(event.target instanceof Element) || authPhase !== 'open') return;
  const target = event.target.closest<HTMLButtonElement>('button');
  if (target?.hasAttribute('data-go-downloads')) {
    document.querySelector<HTMLButtonElement>('[data-tab=downloaded]')?.click();
    return;
  }
  if (target?.hasAttribute('data-change-query')) {
    const input = document.querySelector<HTMLInputElement>('#search-input');
    input?.focus();
    input?.select();
    return;
  }
  if (target?.closest('#download-activity')) {
    const { cancelDownload, retryDownload, dismissDownload } = target.dataset;
    if (cancelDownload) transfers.active.get(cancelDownload)?.controller?.abort();
    if (dismissDownload) {
      transfers.failed.delete(dismissDownload);
      transfers.sync();
    }
    if (retryDownload) {
      const failed = transfers.failed.get(retryDownload);
      if (failed) void handleDownloadCandidate(failed.track);
    }
    return;
  }
  const action = event.target.closest<HTMLElement>(
    '[data-track-menu], [data-play-lib], [data-play-pl-idx], [data-artist], [data-dl-id], [data-open-pl], ' +
    '[data-reset-filter], [data-empty-action], [data-play-local-id], [data-preview-id], [data-save-id], [data-search-retry]'
  );
  if (!action) return;
  const data = action.dataset;
  if (data.openPl) {
    trackMenuId = null;
    playlistModalTrackId = data.openPl;
    return render();
  }
  if (!action.closest('.page')) return;
  if (data.searchRetry !== undefined) return void handleSearch();
  if (data.playLocalId) {
    if (data.playLocalId === playerState.currentTrack?.id && !previews.candidate) return void engine.togglePlayPause();
    const index = tracks.findIndex((track) => track.id === data.playLocalId);
    if (index >= 0) playList(tracks, index);
    return;
  }
  if (data.previewId || data.saveId) {
    const items = collection?.items ?? searchResults;
    const index = items.findIndex((candidate) => candidate.id === (data.previewId || data.saveId));
    if (index < 0) return;
    if (data.saveId) return void saveCandidate(items[index]);
    previews.select(items, index);
    return;
  }
  if (data.trackMenu) return openTrackMenu(action);
  if (data.playLib !== undefined) return playList(getLibraryTracks(), Number(data.playLib));
  if (data.playPlIdx !== undefined) {
    const pl = playlists.find((p) => p.id === selectedPlaylistId);
    if (pl) playList(getPlaylistTracks(pl), Number(data.playPlIdx));
  } else if (data.artist !== undefined) {
    groupScroll = window.scrollY;
    selectedGroup = data.artist;
    render();
    window.scrollTo(0, 0);
  } else if (data.dlId) {
    const track = findLocalBySourceId(data.dlId);
    const candidate = (collection?.items ?? searchResults).find((c) => c.id === data.dlId) || (track && remoteCandidate(track));
    if (candidate) void handleDownloadCandidate(candidate);
  } else if (data.resetFilter !== undefined) {
    const filter = document.querySelector<HTMLInputElement>('#lib-filter');
    if (filter) {
      libraryFilter = filter.value = '';
      updateLibraryResults();
      filter.focus();
    }
  } else if (data.emptyAction !== undefined) {
    if (activeTab === 'downloaded') document.querySelector<HTMLButtonElement>('[data-tab=library]')?.click();
    else document.getElementById('import-files-input')?.click();
  }
});

void startApp();
