import imusicCatalog from '../relay/collections.json';
import './styles.css';
import { installUpdate, registerApp } from './adapters/pwa/appUpdates';
import { OpfsStorageAdapter } from './adapters/pwa/OpfsStorageAdapter';
import { clearOfflineArtwork } from './adapters/pwa/artworkGenerator';
import { PlaybackPersistence } from './adapters/pwa/PlaybackPersistence';
import { PlaybackCoordinator } from './adapters/pwa/PlaybackCoordinator';
import { Html5AudioEngine } from './adapters/pwa/Html5AudioEngine';
import { diagLog } from './core/logger';
import { ImusicProvider } from './core/sources/ImusicProvider';
import { YouTubeProvider } from './core/sources/YouTubeProvider';
import { MuzonovProvider } from './core/sources/MuzonovProvider';
import { AudiusProvider } from './core/sources/AudiusProvider';
import { InternetArchiveProvider } from './core/sources/InternetArchiveProvider';
import { deduplicateCandidates } from './core/sources/dedupe';
import type { ISourceProvider, SourceConfig } from './core/sources/ISourceProvider';
import { downloadCandidateToLibrary } from './core/sources/downloadService';
import { remoteCandidate } from './core/sources/remoteTrack';
import { isDownloaded } from './core/types';
import { findLyrics, parseLrc, type LyricLine } from './core/sources/lyricsService';
import { storageError } from './core/storageError';
import { computeBlobSha256 } from './core/hash';
import { checkAuthRequired, clearRememberedAuth, isAuthRemembered, rememberAuth, takeUrlToken, verifyPasscode } from './core/authLock';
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

function resolveRemoteStreamUrl(track: LocalTrack): string {
  const candidate = remoteCandidate(track);
  const provider = providers.find((p) => p.id === candidate?.sourceId);
  if (!candidate || !provider) throw new Error('Источник трека недоступен');
  if (provider.requiresRelay && !sourceConfig.relayUrl.trim()) throw new Error('Укажите Relay URL в настройках');
  return provider.buildDownloadRequestUrl(candidate, sourceConfig);
}

type TabId = 'library' | 'playlists' | 'search' | 'downloaded';

let activeTab: TabId = 'library';
let playingDownloads = false;
let selectedPlaylistId: string | null = null;
let selectedProviderId = 'all';

let tracks: LocalTrack[] = [];
let playlists: Playlist[] = [];
let tracksById = new Map<string, LocalTrack>();
const coverColors = new Map<string, string>();
let quota: StorageQuotaInfo = { usageBytes: 0, quotaBytes: 0, persisted: false, opfsSupported: false };
let playerState: PlayerStateSnapshot = engine.getState();
let logs: DiagnosticLogEntry[] = diagLog.getEntries();

let libraryFilter = '';
let libraryView: 'tracks' | 'artists' = 'tracks';
let selectedArtist: string | null = null;
let filterOpen = false;
const SORT_KEY = 'gem_music_library_sort_v1';
const sortOptions = { recent: 'Недавние', title: 'По названию (А–Я)', artist: 'По исполнителю (А–Я)' };
type LibrarySort = keyof typeof sortOptions;
const collator = new Intl.Collator('ru', { sensitivity: 'base', numeric: true });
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
const downloads = new Map<string, AbortController>();
const downloadProgressMap = new Map<string, string>();

let playlistModalTrackId: string | null = null;
let trackMenuId: string | null = null;
let editingTrack: Pick<LocalTrack, 'id' | 'title' | 'artist' | 'album'> | null = null;
let showQueue = false;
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
const previewAudio = document.createElement('audio');
previewAudio.preload = 'none';
previewAudio.setAttribute('playsinline', '');
let previewQueue: ExternalTrackCandidate[] = [];
let previewIndex = -1;
let previewCandidate: ExternalTrackCandidate | null = null;
let previewState: 'idle' | 'loading' | 'playing' | 'paused' = 'idle';
let previewVersion = 0;

function stopPreview(): void {
  if (!previewCandidate) return;
  previewVersion++;
  if (showNowPlaying) closeNowPlaying();
  previewQueue = [];
  previewIndex = -1;
  previewCandidate = null;
  previewState = 'idle';
  previewAudio.pause();
  previewAudio.removeAttribute('src');
  previewAudio.load();
  if (playback.release('preview')) engine.restoreSession();
  syncPlaybackDom();
}

function previewFailed(): void {
  if (!previewCandidate) return;
  stopPreview();
  showToast('Не удалось воспроизвести превью. Попробуйте другой вариант.', 'err');
}

function seekPreview(seconds: number): void {
  if (!previewAudio.readyState || !Number.isFinite(seconds)) return;
  previewAudio.currentTime = Math.max(0, seconds);
  updatePreviewProgress();
}

function updatePreviewProgress(): void {
  if (!previewCandidate) return;
  const duration = Number.isFinite(previewAudio.duration) && previewAudio.duration > 0
    ? previewAudio.duration : previewCandidate.durationSec;
  playback.position('preview', previewAudio);
  const position = previewAudio.currentTime;
  const elapsed = formatTime(position);
  const total = duration ? formatTime(duration) : '–:––';
  const label = elapsed + ' / ' + total;
  for (const slider of document.querySelectorAll<HTMLInputElement>('#preview-seek, .preview-sheet #np-scrubber')) {
    slider.disabled = !duration || !previewAudio.readyState;
    slider.max = String(duration || 1);
    slider.value = String(position);
    slider.style.setProperty('--progress', duration ? Math.min(100, position / duration * 100) + '%' : '0%');
    if (slider.getAttribute('aria-valuetext') !== label) slider.setAttribute('aria-valuetext', label);
  }
  for (const [id, value] of [['preview-time', label], ['np-time-cur', elapsed], ['np-time-dur', total]]) {
    const time = document.getElementById(id);
    if (time && time.textContent !== value) time.textContent = value;
  }
}

function pausePreview(): void {
  previewVersion++;
  previewState = 'paused';
  previewAudio.pause();
  playback.state('preview', 'paused');
  playback.position('preview', previewAudio, true);
  syncPlaybackDom();
}

function bindPreviewSession(): void {
  if (!previewCandidate || previewAudio.paused || previewState === 'paused') return;
  playback.bind('preview');
  playback.state('preview', 'playing');
  playback.position('preview', previewAudio, true);
}

previewAudio.addEventListener('play', () => {
  if (previewState === 'paused' || !playback.owns('preview') || playback.interrupted) previewAudio.pause();
});
for (const event of ['waiting', 'stalled']) {
  previewAudio.addEventListener(event, () => {
    if (!previewCandidate || previewAudio.paused || (event === 'stalled' && previewAudio.readyState >= 3)) return;
    previewState = 'loading';
    syncPlaybackDom();
  });
}

for (const event of ['timeupdate', 'durationchange', 'loadedmetadata', 'seeked']) {
  previewAudio.addEventListener(event, updatePreviewProgress);
}

previewAudio.addEventListener('playing', () => {
  if (!previewCandidate || previewAudio.paused || previewState === 'paused' || !playback.owns('preview')) return;
  previewState = 'playing';
  bindPreviewSession();
  syncPlaybackDom();
});
previewAudio.addEventListener('pause', () => {
  if (!previewCandidate || !previewAudio.paused || previewAudio.ended) return;
  previewState = 'paused';
  playback.state('preview', 'paused');
  syncPlaybackDom();
});
previewAudio.addEventListener('ended', () => {
  if (!previewAudio.ended || !previewCandidate || previewState === 'paused') return;
  if (previewIndex + 1 < previewQueue.length) previewNext();
  else stopPreview();
});
previewAudio.addEventListener('error', () => {
  if (previewAudio.error) previewFailed();
});

function previewNext(): void {
  if (previewQueue.length) void playPreview((previewIndex + 1) % previewQueue.length, true);
}

function previewPrev(): void {
  if (previewQueue.length) void playPreview((previewIndex + previewQueue.length - 1) % previewQueue.length, true);
}

function togglePreview(): void {
  if (previewAudio.paused) void playPreview();
  else pausePreview();
}

async function playPreview(index = previewIndex, restart = false): Promise<void> {
  const candidate = previewQueue[index];
  if (!candidate || playback.interrupted) return;
  const version = ++previewVersion;
  try {
    playback.claim('preview', {
      play: () => { if (previewState === 'paused') void playPreview(); },
      pause: pausePreview,
      previoustrack: previewPrev,
      nexttrack: previewNext,
      seekto: ({ seekTime }) => { if (seekTime !== undefined) seekPreview(seekTime); },
    }, stopPreview);
    if (candidate.id !== previewCandidate?.id) {
      previewCandidate = candidate;
      previewIndex = index;
      const provider = providers.find((p) => p.id === candidate.sourceId);
      if (!provider) return previewFailed();
      previewAudio.src = provider.buildDownloadRequestUrl(candidate, sourceConfig);
      previewAudio.load();

      if (showNowPlaying) syncNowPlayingTrack();
    } else if (restart || previewAudio.ended) {
      previewAudio.currentTime = 0;
    }
    playback.metadata('preview', {
      title: candidate.title, artist: candidate.artist, album: candidate.album || 'Превью',
      artwork: candidate.coverUrl ? [{ src: candidate.coverUrl }] : [],
    });
    previewState = 'loading';
    syncPlaybackDom();
    await previewAudio.play();
    if (version === previewVersion) bindPreviewSession();
  } catch {
    // Смена трека, пауза и закрытие могут прервать ещё ожидающий play().
    if (version === previewVersion) previewFailed();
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

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

function esc(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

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

async function refreshLibrary(syncQueueIfIdle = false): Promise<void> {
  integrityReport = null;
  const previous = tracksById;
  tracks = await storage.listTracks();
  tracksById = new Map(tracks.map((t) => [t.id, t]));
  playlists = await storage.listPlaylists();
  quota = await storage.getQuotaInfo();

  for (const t of tracks) {
    const old = previous.get(t.id);
    if (old && (old.opfsPath !== t.opfsPath || old.coverOpfsPath !== t.coverOpfsPath)) {
      storage.covers.delete(t.id);
      coverColors.delete(t.id);
      engine.syncTrackMetadata(t);
    }
  }

  if (syncQueueIfIdle && playerState.queueLength === 0 && tracks.length > 0) {
    engine.setQueue(tracks);
  }
  render();
}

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
  if (backupBusy || importingFiles || downloadProgressMap.size) {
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
    });
    await refreshLibrary(true);
    backupIssues = summary.issues;
    const parts: string[] = [];
    if (summary.restoredTracks > 0) parts.push(`треков +${summary.restoredTracks}`);
    if (summary.restoredPlaylists > 0) parts.push(`плейлистов: ${summary.restoredPlaylists}`);
    if (summary.skippedDuplicates > 0) parts.push(`дублей пропущено: ${summary.skippedDuplicates}`);
    if (summary.failedFiles > 0) parts.push(`ошибок: ${summary.failedFiles}`);
    showToast(
      parts.length > 0 ? `Восстановлено: ${parts.join(', ')}` : 'Новых данных для восстановления не найдено',
      summary.failedFiles > 0 ? 'info' : 'ok',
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

async function searchProviderWithTimeout(
  provider: ISourceProvider,
  query: string,
  timeoutMs = 6000
): Promise<ExternalTrackCandidate[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await provider.search(query, sourceConfig, ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function handleSearch(): Promise<void> {
  const q = searchQuery.trim();
  if (!q || isSearching) return;

  isSearching = true;
  searchError = null;
  render();

  try {
    if (selectedProviderId === 'all') {
      const hasRelay = Boolean(sourceConfig.relayUrl.trim());
      const activeProviders = hasRelay
        ? providers.filter((p) => p.id === 'imusic' || p.id === 'youtube' || p.id === 'audius')
        : providers.filter((p) => !p.requiresRelay);

      diagLog.log('SEARCH', `Единый поиск "${q}" по ${activeProviders.map((p) => p.id).join(', ')}`);
      const settled = await Promise.allSettled(
        activeProviders.map((p) => searchProviderWithTimeout(p, q, p.id === 'youtube' ? 10000 : 5000))
      );

      const merged: ExternalTrackCandidate[] = [];
      const errors: string[] = [];
      for (const res of settled) {
        if (res.status === 'fulfilled') {
          merged.push(...res.value);
        } else {
          errors.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
        }
      }

      searchResults = deduplicateCandidates(merged);
      if (searchResults.length === 0) {
        searchError = errors[0] || 'Ничего не найдено. Попробуйте изменить запрос.';
      }
    } else {
      const provider = providers.find((p) => p.id === selectedProviderId) || providers[0];
      diagLog.log('SEARCH', `Поиск "${q}" через ${provider.name}`);
      const raw = await provider.search(q, sourceConfig);
      searchResults = deduplicateCandidates(raw);
      if (searchResults.length === 0) {
        searchError = 'Ничего не найдено. Попробуйте изменить запрос.';
      }
    }
  } catch (err) {
    searchResults = [];
    searchError = storageError(err);
    diagLog.log('ERROR', `Поиск ошибка: ${searchError}`);
  } finally {
    if (!searchQuery.trim()) {
      searchResults = [];
      searchError = null;
    }
    isSearching = false;
    render();
  }
}

async function saveCandidate(candidate: ExternalTrackCandidate): Promise<void> {
  try {
    await storage.saveRemoteTrack(candidate);
    await refreshLibrary(true);
  } catch {
    showToast('Не удалось добавить трек в медиатеку', 'err');
  }
}

async function handleDownloadCandidate(candidate: ExternalTrackCandidate): Promise<void> {
  if (downloadProgressMap.has(candidate.id)) {
    downloads.get(candidate.id)?.abort();
    return;
  }
  if (backupBusy || updatingApp) return showToast('Дождитесь завершения текущей операции');
  if (downloadProgressMap.size >= 2) return showToast('Уже скачиваются два трека. Дождитесь завершения одного из них.');
  const local = findLocalBySourceId(candidate.id);
  if (local && isDownloaded(local)) return;
  const provider = providers.find((p) => p.id === candidate.sourceId);
  if (!provider) return showToast('Источник трека недоступен', 'err');

  searchError = null;
  const controller = new AbortController();
  downloads.set(candidate.id, controller);
  downloadProgressMap.set(candidate.id, '0%');
  render();

  try {
    const result = await downloadCandidateToLibrary(candidate, provider, sourceConfig, storage, (p) => {
      const label = p.percent !== null ? `${p.percent}%` : formatBytes(p.loadedBytes);
      downloadProgressMap.set(candidate.id, label);
      document.querySelectorAll(`[data-dl-id="${CSS.escape(candidate.id)}"]`).forEach((btn) => {
        btn.textContent = label + ' ×';
      });
    }, local?.id, controller.signal, () => {
      downloads.delete(candidate.id);
      downloadProgressMap.set(candidate.id, 'Запись…');
      document.querySelectorAll<HTMLButtonElement>(`[data-dl-id="${CSS.escape(candidate.id)}"]`).forEach((btn) => {
        btn.disabled = true;
        btn.textContent = 'Запись…';
        btn.setAttribute('aria-label', 'Сохранение трека');
      });
    });
    downloadProgressMap.delete(candidate.id);
    await refreshLibrary(true);
    if (result.duplicate) {
      showToast(`Уже в медиатеке (дубль SHA-256): «${result.track.title}»`, 'info');
    }
  } catch (err) {
    downloadProgressMap.delete(candidate.id);
    downloads.delete(candidate.id);
    if (controller.signal.aborted) {
      render();
      return showToast('Загрузка отменена');
    }
    const message = `Не удалось скачать "${candidate.title}": ${storageError(err)}`;
    diagLog.log('ERROR', message);
    render();
    showToast(message, 'err');
  }
}

function findLocalBySourceId(sourceTrackId: string): LocalTrack | undefined {
  return tracks.find((t) => t.sourceTrackId === sourceTrackId);
}

function getPlaylistTracks(pl: Playlist): LocalTrack[] {
  const map = new Map(tracks.map((t) => [t.id, t]));
  return pl.trackIds.map((id) => map.get(id)).filter((t): t is LocalTrack => Boolean(t));
}

const icons = {
  lock: '<rect x="4" y="10" width="16" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  lyrics: '<path d="M5 3h14a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H9l-5 3v-3a3 3 0 0 1-2-3V6a3 3 0 0 1 3-3Z"/><path d="M7 8h10M7 13h7"/>',
  spark: '<path d="M10 3Q10 12 2 13Q10 14 10 22Q11 14 19 13Q11 12 10 3ZM19 2v6m-3-3h6"/>',
  chart: '<path d="M4 20v-6m5 6V9m5 11V3m5 17V7" stroke-width="3"/>',
  mic: '<rect x="8" y="2" width="8" height="13" rx="4"/><path d="M4 11a8 8 0 0 0 16 0M12 19v3"/>',
  bolt: '<path d="M14 2 4 14h7l-1 8 10-13h-7Z" fill="currentColor"/>',
  disc: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="3"/><path d="M5 12a7 7 0 0 1 7-7m7 7a7 7 0 0 1-7 7"/>',
  wave: '<path d="M2 10v4m4-8v12m4-15v18m4-13v8m4-11v14m4-9v4"/>',
  filter: '<path d="M3 6h18M6 12h12m-9 6h6"/>',
  more: '<g fill="currentColor" stroke="none"><circle cx="4" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="20" cy="12" r="1.9"/></g>',
  queue: '<path d="M3 5h18M3 12h8M3 19h8"/><path d="m15 10 6 5-6 5Z" fill="currentColor"/>',
  playNext: '<path d="M3 12h18M3 18h18M3 3l6 3-6 3Z M13 6h8"/>',
  queueEnd: '<path d="M3 5h18M3 11h18M3 18h8m6.5-3.5v7M14 18h7"/>',
  sort: '<path d="M3 5h12M3 11h8M3 17h5m10-8v12m-4-4 4 4 4-4"/>',
  edit: '<path d="m4 15 12-12a2 2 0 0 1 3 0l2 2a2 2 0 0 1 0 3L9 20l-6 1Zm10-10 5 5"/>',
  remove: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
  refresh: '<path d="M20 10a8.5 8.5 0 1 0-.6 6M20 4v6h-6"/>',
  note: '<path fill="currentColor" stroke="none" d="M20 2.9c0-.9-.6-1.3-1.5-1.1L7.7 4c-.8.2-1.2.6-1.2 1.5v10.1l-2.7.6C.1 17 .6 22.4 5 21.7c2.4-.4 3.2-1.8 3.2-4.1V9l10.1-2.1v6.6l-2.7.6c-3.8.9-3.1 6.3 1.2 5.5 2.4-.4 3.2-1.8 3.2-4.1Z"/>',
  folder: '<path d="M2 7V5.8C2 4.8 2.8 4 3.8 4H9l2.5 2.5h8.7c1 0 1.8.8 1.8 1.8v9.9c0 1-.8 1.8-1.8 1.8H3.8c-1 0-1.8-.8-1.8-1.8ZM2 9.5h20"/>',
  search: '<circle cx="10.3" cy="10.3" r="7.6"/><path d="m16 16 5.5 5.5"/>',
  settings: '<path d="m9.9 2-.6 2.4-1.6.7-2.2-1.2-2.6 3 1.3 2.2-.6 1.5-2 .7v3.1l2.4.7.7 1.5-1 2 2.8 2.4 2.2-1.3 1.4.5.7 2h3.1l.7-2.3 1.6-.7 2 1.1 2.6-2.8-1.2-2.1.6-1.6 2.2-.7V9.8L20 9.1l-.7-1.5 1-2-2.8-2.3-2.2 1.3-1.5-.5-.7-2.1Z"/><circle cx="12" cy="12" r="3.5"/>',
  play: '<path fill="currentColor" stroke="none" d="M5 4.4c0-1.8 1.4-2.5 2.9-1.6l12.4 7.6c1.3.8 1.3 2.4 0 3.2L7.9 21.2C6.4 22.1 5 21.4 5 19.6Z"/>',
  pause: '<g fill="currentColor" stroke="none"><rect x="4.5" y="3" width="5.5" height="18" rx="1.4"/><rect x="14" y="3" width="5.5" height="18" rx="1.4"/></g>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/>',
  next: '<path fill="currentColor" stroke="none" d="M1 5.8Q1 4 2.7 5l8.1 5.5V5.8q0-1.8 1.7-.8l10 6.1q1.4.9 0 1.8l-10 6.1q-1.7 1-1.7-.8v-4.7L2.7 19Q1 20 1 18.2Z"/>',
  shuffle: '<path d="M2 6h2.5c7.5 0 7.5 12 15 12H22m-3-3 3 3-3 3M2 18h2.5c2.5 0 4-1.3 5.5-3.3m4-5.4C15.5 7.3 17 6 19.5 6H22m-3-3 3 3-3 3"/>',
  repeat: '<path d="M3 11v-1a5 5 0 0 1 5-5h12m-3-3 3 3-3 3m4 5v1a5 5 0 0 1-5 5H4m3 3-3-3 3-3"/>',
  download: '<path d="M12 2v13m-5-5 5 5 5-5M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4"/>',
  share: '<path d="M12 15V2M8 6l4-4 4 4M7 9H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-9a2 2 0 0 0-2-2h-2"/>',
  plus: '<path d="M12 4v16M4 12h16"/>',
  addPlaylist: '<path d="M3 5h15M3 11h9M3 17h6m8-5v9m-4.5-4.5h9"/>',
  close: '<path d="m5 5 14 14M5 19 19 5"/>',
  trash: '<path d="M3 6h18M9 5V3h6v2M5 6l1 14q.1 1.5 1.8 1.5h8.4q1.7 0 1.8-1.5l1-14M10 10v7m4-7v7"/>',
  back: '<path d="m15.5 4-8 8 8 8"/>',
  heart: '<path fill="currentColor" d="M12 21C9 18.5 2 14 2 8.6 2 3 8.5 1 12 6c3.5-5 10-3 10 2.6C22 14 15 18.5 12 21Z"/>',
  globe: '<circle cx="12" cy="12" r="9.5"/><ellipse cx="12" cy="12" rx="4" ry="9.5"/><path d="M3 12h18"/>',
  loading: '<path d="M21 12a9 9 0 1 1-9-9"/>',
  check: '<path d="m3.5 12 5.5 5.5L20.5 6"/>',
  archive: '<rect x="2" y="3" width="20" height="5" rx="1.3"/><path d="M4 8v11q0 2 2 2h12q2 0 2-2V8m-11 4h6"/>',
  document: '<path d="M14 2H6q-2 0-2 2v16q0 2 2 2h12q2 0 2-2V8Zm0 0v6h6M8 13h8m-8 4h6"/>',
};

function icon(name: keyof typeof icons): string {
  return `<svg class="icon icon-${name}" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;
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
    else loadListCover(image);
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
  const progress = downloadProgressMap.get(id);
  const cancel = downloads.has(id);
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
  const q = libraryFilter.trim().toLowerCase();
  const visible = scope.filter((track) => selectedArtist !== null
    ? artistKey(track) === selectedArtist
    : !q || track.title.toLowerCase().includes(q) || track.artist.toLowerCase().includes(q));
  const sort = librarySort;
  return visible.sort((a, b) => sort === 'recent'
    ? b.addedAt - a.addedAt
    : collator.compare(a[sort], b[sort]) || collator.compare(a.title, b.title));
}

function trackCount(count: number): string {
  const last = count % 10;
  const suffix = count % 100 >= 11 && count % 100 <= 14 ? 'ов' : last === 1 ? '' : last >= 2 && last <= 4 ? 'а' : 'ов';
  return `${count} трек${suffix}`;
}

function artistName(track: LocalTrack): string {
  return track.artist.trim() || 'Неизвестный исполнитель';
}

function artistKey(track: LocalTrack): string {
  return artistName(track).normalize('NFC').toLocaleLowerCase('ru');
}

function renderArtistCards(visible: LocalTrack[], scope: LocalTrack[]): string {
  const matchingKeys = new Set(visible.map(artistKey));
  const groups = new Map<string, { first: LocalTrack; count: number }>();
  for (const track of scope) {
    const key = artistKey(track);
    if (!matchingKeys.has(key)) continue;
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { first: track, count: 1 });
  }
  const ordered = [...groups.entries()].sort(([, a], [, b]) => collator.compare(artistName(a.first), artistName(b.first)));
  return `<div class="track-list">
    ${ordered.map(([key, { first, count }]) => `
      <button type="button" class="pl-card artist-card" data-artist="${esc(key)}">
        <span class="cover">${renderCover(first)}</span>
        <span class="track-meta">
          <span class="track-title">${esc(artistName(first))}</span>
          <span class="track-sub">${trackCount(count)}</span>
        </span>
        ${icon('back')}
      </button>`).join('')}
  </div>`;
}

function renderLibraryTab(): string {
  const scope = libraryScope();
  if (selectedArtist !== null && !scope.some((track) => artistKey(track) === selectedArtist)) selectedArtist = null;
  const visible = getLibraryTracks(scope);
  const artistDetail = selectedArtist !== null;
  const artistCards = libraryView === 'artists' && !artistDetail;

  return `
    <div class="page${artistDetail ? ' artist-detail' : ''}">
      ${artistDetail ? `
      <div class="action-bar artist-heading">
        <button id="btn-artist-back" class="sm">${icon('back')} Назад</button>
        <strong>${esc(artistName(visible[0]))}</strong>
      </div>` : `
      <button id="btn-home-open-search" class="home-search-btn" type="button">
        ${icon('search')}
        <span>Найти музыку...</span>
      </button>`}

      ${artistCards ? '' : `<div class="action-bar">
        <button id="btn-play-all" class="primary" ${visible.length === 0 ? 'disabled' : ''}>${icon('play')} Слушать всё</button>
        <button id="btn-shuffle-all" ${visible.length === 0 ? 'disabled' : ''}>${icon('shuffle')} Вперемешку</button>
      </div>`}

      ${scope.length && !artistDetail ? `
        <div class="library-tools">
          <div class="library-toolbar">
            <div class="library-segments" role="group" aria-label="Вид медиатеки">
              <button data-library-view="tracks" aria-pressed="${libraryView === 'tracks'}">Треки</button>
              <button data-library-view="artists" aria-pressed="${libraryView === 'artists'}">Исполнители</button>
            </div>
            <span class="library-count">${trackCount(visible.length)}</span>
            ${artistCards ? '' : `<label class="sort-picker" title="${sortOptions[librarySort]}">
              ${icon('sort')} <span>${librarySort === 'recent' ? 'Сортировка' : librarySort === 'title' ? 'Название' : 'Исполнитель'}</span>
              <select id="lib-sort" aria-label="Сортировка">
                ${Object.entries(sortOptions).map(([value, label]) =>
                  `<option value="${value}" ${librarySort === value ? 'selected' : ''}>${label}</option>`).join('')}
              </select>
            </label>`}
            <button id="lib-filter-toggle" aria-controls="lib-filter" aria-expanded="${filterOpen}" aria-label="Фильтр по трекам" title="Поиск по моим трекам">${icon('filter')}</button>
          </div>
          <div class="filter-panel" ${filterOpen ? '' : 'inert'}>
            <div><input id="lib-filter" class="text-input" type="search" placeholder="Поиск по моим трекам" aria-label="Поиск по моим трекам" value="${esc(libraryFilter)}" /></div>
          </div>
        </div>` : ''}

      ${
        visible.length === 0
          ? `<div class="empty-state">
              ${
                scope.length === 0
                  ? `<div class="album-art" aria-hidden="true"><span>${icon('note')}</span></div>
                     ${activeTab === 'downloaded'
                       ? '<h2>Пока нет загрузок</h2>Нажмите «Скачать» у трека в медиатеке или поиске, чтобы слушать его без интернета.'
                       : '<h2>Медиатека пуста</h2>Найдите песню в поиске и нажмите «+» или импортируйте файл.'}`
                  : 'По фильтру ничего не найдено.'
              }
            </div>`
          : artistCards ? renderArtistCards(visible, scope) : `<div class="track-list">
              ${visible
                .map((t, idx) => {
                  return `
                    <div class="track-row" data-track-id="${esc(t.id)}">
                      <div class="cover" data-play-lib="${idx}">${renderCover(t)}</div>
                      <div class="track-meta" data-play-lib="${idx}">
                        <div class="track-title">${esc(t.title)}</div>
                        <div class="track-sub">${esc(t.artist)} · ${t.durationSec ? formatTime(t.durationSec) + ' · ' : ''}${isDownloaded(t) ? formatBytes(t.sizeBytes) : 'Онлайн'}</div>
                      </div>
                      <div class="track-actions">
                        ${downloadStatus(t)}
                        <button class="sm" data-track-menu="${esc(t.id)}" aria-label="Действия с треком ${esc(t.title)}" aria-haspopup="dialog">${icon('more')}</button>
                      </div>
                    </div>
                  `;
                })
                .join('')}
            </div>`
      }
    </div>
  `;
}

function renderPlaylistsTab(): string {
  if (selectedPlaylistId) {
    const pl = playlists.find((p) => p.id === selectedPlaylistId);
    if (!pl) {
      selectedPlaylistId = null;
      return renderPlaylistsTab();
    }
    const plTracks = getPlaylistTracks(pl);
    return `
      <div class="page playlist-detail">
        <div class="action-bar playlist-title">
          <button id="btn-pl-back" class="sm">${icon('back')} Назад</button>
          <strong style="font-size:17px;flex:1">${esc(pl.name)} (${plTracks.length})</strong>
          ${!pl.isSystem ? `
            <button id="btn-pl-rename" class="sm" aria-label="Переименовать плейлист" title="Переименовать">${icon('edit')}</button>
            <button id="btn-pl-delete" class="sm danger" aria-label="Удалить плейлист" title="Удалить">${icon('trash')}</button>` : ''}
        </div>
        ${!pl.isSystem ? `<form id="pl-rename-form" hidden>
          <input id="pl-rename-input" class="text-input" value="${esc(pl.name)}" aria-label="Новое название плейлиста" required />
          <button type="submit" class="primary" aria-label="Сохранить название">${icon('check')}</button>
          <button type="button" id="pl-rename-cancel" aria-label="Отменить">${icon('close')}</button>
        </form>` : ''}
        <div class="action-bar">
          <button id="btn-pl-play" class="primary" ${plTracks.length === 0 ? 'disabled' : ''}>${icon('play')} Играть</button>
          <button id="btn-pl-shuffle" ${plTracks.length === 0 ? 'disabled' : ''}>${icon('shuffle')} Вперемешку</button>
        </div>
        ${
          plTracks.length === 0
            ? `<div class="empty-state">В этом плейлисте пока пусто.<br/>Нажмите <b>${icon('addPlaylist')} «Добавить в плейлист»</b> у любого трека в Медиатеке или Поиске.</div>`
            : `<div class="track-list">
                ${plTracks
                  .map((t, idx) => {
                    return `
                      <div class="track-row" data-track-id="${esc(t.id)}">
                        <div class="cover" data-play-pl-idx="${idx}">${renderCover(t)}</div>
                        <div class="track-meta" data-play-pl-idx="${idx}">
                          <div class="track-title">${esc(t.title)}</div>
                          <div class="track-sub">${esc(t.artist)}</div>
                        </div>
                        <div class="track-actions">
                          ${downloadStatus(t)}
                          <button class="sm" data-track-menu="${esc(t.id)}" aria-label="Действия с треком ${esc(t.title)}" aria-haspopup="dialog">${icon('more')}</button>
                        </div>
                      </div>
                    `;
                  })
                  .join('')}
              </div>`
        }
      </div>
    `;
  }

  return `
    <div class="page">
      <div class="input-row">
        <input id="new-pl-name" class="text-input" type="text" placeholder="Название нового плейлиста..." />
        <button id="btn-create-pl" class="primary">${icon('plus')} Создать</button>
      </div>
      <div class="track-list">
        ${playlists
          .map(
            (pl) => `
            <div class="pl-card" data-select-pl="${esc(pl.id)}">
              <span class="pl-art ${pl.isSystem ? 'favorites' : ''}">${icon(pl.isSystem ? 'heart' : 'folder')}</span>
              <div>
                <div class="track-title">${esc(pl.name)}</div>
                <div class="track-sub">${pl.trackIds.length} треков</div>
              </div>
              ${icon('back')}
            </div>
          `
          )
          .join('')}
      </div>
    </div>
  `;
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
const cardIcons: Record<string, keyof typeof icons> = {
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
    collection.error = err instanceof Error ? err.message : 'Не удалось загрузить подборку';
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
                  ${local && isDownloaded(local)
                    ? `<button class="sm" data-play-local-id="${esc(local.id)}" aria-label="Воспроизвести">${icon('play')}</button>`
                    : `<button class="sm" data-preview-id="${esc(c.id)}" title="Превью" aria-label="Превью">${icon('play')}</button>`}
                  ${local ? '' : `<button class="sm" data-save-id="${esc(c.id)}" title="В медиатеку" aria-label="В медиатеку" ${downloadProgressMap.has(c.id) ? 'disabled' : ''}>${icon('plus')}</button>`}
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
        <input id="search-input" class="text-input" type="search" placeholder="Исполнитель или название песни..." value="${esc(searchQuery)}" />
        <button type="submit" class="primary" aria-label="${isSearching ? 'Поиск' : 'Найти'}" ${isSearching ? 'disabled' : ''}>${isSearching ? icon('loading') : 'Найти'}</button>
      </form>

      ${searchError ? `<div id="search-error" class="banner err">${esc(searchError)}</div>` : ''}

      ${renderBrowse()}
      <div id="search-results">${renderCandidates(searchResults)}</div>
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
  mini.querySelector('#preview-seek')?.addEventListener('input', (event) => {
    seekPreview((event.target as HTMLInputElement).valueAsNumber);
  });
  bindSwipe(mini, 'mini');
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
  return previewCandidate ? previewState === 'loading' : playerState.status === 'loading';
}

function playbackLabel(playing: boolean): string {
  if (loadingAudio()) return 'Загрузка. Поставить на паузу';
  if (!previewCandidate && playerState.status === 'error') return 'Повторить воспроизведение';
  return playing ? 'Пауза' : 'Воспроизвести';
}

function syncMiniPlayer(): void {
  let mini = document.getElementById('mini-player');
  const current = previewCandidate ?? playerState.currentTrack;
  if (!current) {
    mini?.remove();
    return;
  }
  if (!mini || mini.classList.contains('preview-player') !== Boolean(previewCandidate)) {
    mini?.remove();
    mini = createMiniPlayer(Boolean(previewCandidate));
    document.querySelector('.tabbar')?.before(mini);
  }
  const title = mini.querySelector<HTMLElement>('.track-title')!;
  const artist = mini.querySelector<HTMLElement>('.track-sub')!;
  if (title.textContent !== current.title) title.textContent = current.title;
  const subtitle = !previewCandidate && playerState.status === 'error'
    ? 'Ошибка · нажмите ▶ для повтора' : current.artist;
  if (artist.textContent !== subtitle) artist.textContent = subtitle;
  const url = currentCoverUrl(current);
  updateCover(mini.querySelector('.cover')!, url);
  if (!url && 'opfsPath' in current && current.coverOpfsPath && isDownloaded(current)) {
    void storage.getTrackCoverUrl(current).then((src) => {
      if (!src || previewCandidate || playerState.currentTrack !== current ||
          src !== storage.covers.peek(current.id) || !mini?.isConnected) return;
      updateCover(mini.querySelector('.cover')!, src);
      const sheet = document.querySelector<HTMLElement>('#np-overlay .sheet');
      if (sheet) {
        updateCover(sheet.querySelector('.np-cover')!, src);
        applyCoverColor(sheet, current);
      }
    }).catch(() => {});
  }
  const playing = previewCandidate ? previewState !== 'paused' : playerState.status === 'playing';
  updatePlayButton(mini.querySelector('#mini-play'), playing, playbackLabel(playing), loadingAudio());
  if (previewCandidate) updatePreviewProgress();
  else updateProgressDomOnly(playerState);
}

function syncPlaybackDom(): void {
  if (authPhase !== 'open') return;
  const activeId = previewCandidate ? null : playerState.currentTrack?.id;
  document.querySelectorAll<HTMLElement>('.page [data-track-id]').forEach((row) => {
    row.classList.toggle('playing', row.dataset.trackId === activeId);
  });
  document.querySelectorAll<HTMLElement>('[data-play-local-id]').forEach((button) => {
    const current = button.dataset.playLocalId === activeId;
    button.closest('.track-row')?.classList.toggle('playing', current);
    const playing = current && playerState.status === 'playing';
    updatePlayButton(button, playing, current ? playbackLabel(playing) : 'Воспроизвести', current && loadingAudio());
  });
  document.querySelectorAll<HTMLElement>('[data-preview-id]').forEach((button) => {
    const selected = button.dataset.previewId === previewCandidate?.id;
    const playing = selected && previewState !== 'paused';
    button.closest('.track-row')?.classList.toggle('playing', selected);
    updatePlayButton(button, playing, selected ? (playing ? 'Пауза превью' : 'Продолжить превью') : 'Превью',
      selected && previewState === 'loading');
  });
  syncMiniPlayer();
  const playing = previewCandidate ? previewState !== 'paused' : playerState.status === 'playing';
  updatePlayButton(document.getElementById('np-play'), playing, playbackLabel(playing), loadingAudio());
}

function applyNowPlayingBackground(sheet: HTMLElement): void {
  if (previewCandidate) {
    // Для внешних обложек canvas может быть недоступен из-за CORS.
    const url = previewCandidate.coverUrl;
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
    : `<button id="np-save" ${downloadProgressMap.has(candidate.id) ? 'disabled' : ''}>${icon('plus')} В медиатеку</button>`;
  const download = local && isDownloaded(local)
    ? `<button disabled>${icon('check')} Скачано</button>`
    : downloadButton(candidate.id, true);
  return save + download;
}

function renderNowPlayingSheet(): string {
  const cur = previewCandidate ?? playerState.currentTrack;
  if (!showNowPlaying || !cur) return '';
  const preview = 'coverUrl' in cur;
  const playing = preview ? previewState !== 'paused' : playerState.status === 'playing';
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
  showNowPlaying = false;
  lyricsTrackId = null;
  syncLyrics = null;
  document.getElementById('np-overlay')?.remove();
}

function syncNowPlayingTrack(): void {
  const track = previewCandidate ?? playerState.currentTrack;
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
  document.getElementById('np-scrubber')?.addEventListener('input', (e) => {
    const seconds = (e.target as HTMLInputElement).valueAsNumber;
    if (previewCandidate) seekPreview(seconds);
    else engine.seekTo(seconds);
  });
  if (previewCandidate) {
    document.getElementById('np-prev')?.addEventListener('click', previewPrev);
    document.getElementById('np-play')?.addEventListener('click', togglePreview);
    document.getElementById('np-next')?.addEventListener('click', previewNext);
    document.querySelector('.np-actions')?.addEventListener('click', (event) => {
      if (!previewCandidate || !(event.target instanceof Element)) return;
      if (event.target.closest('#np-save')) void saveCandidate(previewCandidate);
      if (event.target.closest('[data-dl-id]')) void handleDownloadCandidate(previewCandidate);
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
  const current = playerState.currentTrack;
  return `
    <div class="overlay" id="queue-overlay">
      <div class="sheet" role="dialog" aria-label="Очередь">
        <div class="sheet-head">
          <h2>Очередь</h2>
          <button id="queue-close">Готово</button>
        </div>
        ${current ? `<div class="track-row playing">${queueTrackInfo(current)}${icon('note')}</div>` : ''}
        ${upcoming.length ? `
          <div class="queue-caption">Далее · ${upcoming.length}</div>
          <div class="track-list">
            ${upcoming.map((track, i) => `
              <div class="track-row">
                <button class="queue-track" data-queue-play="${start + i}">
                  ${queueTrackInfo(track)}
                  ${icon('play')}
                </button>
                <button class="queue-remove" data-queue-remove="${start + i}" aria-label="Убрать из очереди: ${esc(track.title)}">
                  ${icon('remove')}
                </button>
              </div>`).join('')}
          </div>` : '<div class="queue-caption">В очереди больше нет треков</div>'}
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
  button.disabled = updatingApp || backupBusy || importingFiles || downloadProgressMap.size > 0;
  button.innerHTML = updateLabel();
}

function canUpdate(): boolean {
  if (authPhase !== 'open' || !showSettings) return false;
  if (loadingAudio() || playerState.status === 'playing' || previewState === 'playing') {
    showToast('Поставьте музыку на паузу перед обновлением');
    return false;
  }
  if (backupBusy || importingFiles || downloadProgressMap.size || backupParts.length || savingCollections.size) {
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
  const busy = backupBusy || updatingApp || importingFiles || downloadProgressMap.size > 0;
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
          <div>OPFS: <b>${quota.opfsSupported ? 'доступно' : 'недоступно'}</b> · Занято: <b>${formatBytes(quota.usageBytes)}</b></div>
          <div>Доступно примерно: ${quota.quotaBytes ? formatBytes(Math.max(0, quota.quotaBytes - quota.usageBytes)) : 'нет данных'}</div>
          <div>Постоянное хранение: ${quota.persisted ? 'включено' : 'не подтверждено'}</div>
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
  const openOverlays = new Set(Array.from(root.querySelectorAll('.overlay'), (el) => el.id));
  const previousToast = root.querySelector('.toast')?.textContent;
  const settingsScroll = root.querySelector('#set-overlay .sheet')?.scrollTop ?? 0;
  const queueScroll = root.querySelector('#queue-overlay .sheet')?.scrollTop ?? 0;

  root.innerHTML = `
    <header class="topbar">
      <h1>${titles[activeTab]}</h1>
      <div class="topbar-actions">
        ${activeTab === 'library' ? `<button class="icon-btn" id="btn-import" title="Импортировать файлы" aria-label="Импортировать файлы">${icon('plus')}</button>` : ''}
        ${activeTab !== 'search' ? `<button class="icon-btn" id="btn-top-search" title="Поиск музыки" aria-label="Поиск музыки">${icon('search')}</button>` : ''}
        <button class="icon-btn" id="btn-settings" title="Настройки" aria-label="Настройки">${icon('settings')}</button>
      </div>
    </header>
    <input id="import-files-input" type="file" multiple accept="audio/*,.mp3,.m4a,.wav,.flac,.aac,.zip,application/zip" />

    ${activeTab === 'search' ? renderSearchTab() : activeTab === 'playlists' ? renderPlaylistsTab() : renderLibraryTab()}

    <nav class="tabbar">
      <button class="tab-btn ${activeTab === 'library' ? 'active' : ''}" data-tab="library">
        ${icon('note')}<span>Медиатека</span>
      </button>
      <button class="tab-btn ${activeTab === 'playlists' ? 'active' : ''}" data-tab="playlists">
        ${icon('folder')}<span>Плейлисты</span>
      </button>
      <button class="tab-btn ${activeTab === 'search' ? 'active' : ''}" data-tab="search">
        ${icon('search')}<span>Поиск</span>
      </button>
      <button class="tab-btn ${activeTab === 'downloaded' ? 'active' : ''}" data-tab="downloaded">
        ${icon('download')}<span>Скачанные</span>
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
  const queueSheet = root.querySelector('#queue-overlay .sheet');
  if (queueSheet) queueSheet.scrollTop = queueScroll;
  const settingsSheet = root.querySelector('#set-overlay .sheet');
  if (settingsSheet) settingsSheet.scrollTop = settingsScroll;
  const playingSheet = root.querySelector<HTMLElement>('#np-overlay .sheet');
  if (playingSheet) applyNowPlayingBackground(playingSheet);

  coverObserver?.disconnect();
  observeCovers(root);
  bindDomEvents();
  syncPlaybackDom();
}

type SwipeSurface = 'sheet' | 'detail' | 'mini';

function swipeDirection(surface: SwipeSurface, dx: number, dy: number) {
  if (surface === 'sheet') return dy > Math.abs(dx) ? 'down' : null;
  if (surface === 'detail') return dx > Math.abs(dy) * 1.5 ? 'right' : null;
  if (dy > Math.abs(dx) * 1.2) return 'down';
  if (-dy > Math.abs(dx)) return 'up';
  if (Math.abs(dx) > Math.abs(dy)) return dx < 0 ? 'left' : 'right';
  return null;
}

function dismissSheet(sheet: HTMLElement): void {
  const overlay = sheet.closest<HTMLElement>('.overlay');
  sheet.classList.add('dismissing');
  // При уменьшенном движении перехода нет, и шторка закроется сразу.
  const transitions = sheet.getAnimations().map((animation) => animation.finished);
  void Promise.allSettled(transitions).then(() => {
    if (overlay?.isConnected) overlay.click();
  });
}

function bindSwipe(element: HTMLElement, surface: SwipeSurface, goBack?: () => void): void {
  let start: Touch | null = null;
  let direction: ReturnType<typeof swipeDirection> = null;

  function reset(): void {
    start = null;
    if (!direction) return;
    direction = null;
    element.classList.remove('swiping');
    element.style.removeProperty('transform');
    element.style.removeProperty('opacity');
  }

  element.addEventListener('touchstart', (event) => {
    reset();
    if (event.touches.length !== 1 || element.classList.contains('dismissing')) return;
    if (event.target instanceof Element && event.target.closest('input, select, textarea, .log-box, #lyrics-panel')) return;
    if (surface === 'sheet' && element.scrollTop > 0) return;
    start = event.touches[0];
  }, { passive: true });

  element.addEventListener('touchmove', (event) => {
    if (!start) return;
    const touch = event.touches[0];
    if (event.touches.length !== 1 || touch.identifier !== start.identifier) return reset();
    if (surface === 'sheet' && element.scrollTop > 0) return reset();

    const dx = touch.clientX - start.clientX;
    const dy = touch.clientY - start.clientY;
    // Не перехватываем тап и не превращаем начатую прокрутку в свайп.
    if (!direction && Math.max(Math.abs(dx), Math.abs(dy)) < 6) return;
    const current = swipeDirection(surface, dx, dy);
    if (!current || (direction && current !== direction)) return reset();
    if (!direction) {
      direction = current;
      element.closest('.overlay')?.classList.remove('opening');
      element.classList.add('swiping');
    }

    if (event.cancelable) event.preventDefault();
    if (surface === 'mini' && direction === 'down') {
      element.style.transform = `translateY(${dy}px)`;
      element.style.opacity = String(Math.max(0, 1 - dy / 110));
    } else if (surface === 'sheet') {
      element.style.transform = `translateY(${dy}px)`;
    } else if (surface === 'detail') {
      element.style.transform = `translateX(${dx * 0.4}px)`;
    } else {
      const offset = direction === 'up' ? dy : dx;
      const axis = direction === 'up' ? 'Y' : 'X';
      element.style.transform = `translate${axis}(${Math.max(-24, Math.min(24, offset * 0.25))}px)`;
    }
  }, { passive: false });

  element.addEventListener('touchend', (event) => {
    if (!start || !direction) return reset();
    const touch = event.changedTouches[0];
    if (event.touches.length || touch.identifier !== start.identifier) return reset();
    const dx = touch.clientX - start.clientX;
    const dy = touch.clientY - start.clientY;
    const swipe = direction;
    if (surface === 'sheet' && element.scrollTop > 0) return reset();
    reset();
    if (event.cancelable) event.preventDefault();
    if (swipe !== swipeDirection(surface, dx, dy)) return;

    if (surface === 'sheet') {
      if (dy > 90) dismissSheet(element);
    } else if (surface === 'detail') {
      if (dx > 75) goBack?.();
    } else if (swipe === 'up') {
      if (-dy > 35) document.getElementById('mini-open')?.click();
    } else if (swipe === 'down') {
      if (dy > 45) {
        if (previewCandidate) stopPreview();
        else engine.stop();
      }
    } else if (Math.abs(dx) > 55) {
      if (previewCandidate) {
        if (swipe === 'left') previewNext();
        else previewPrev();
      } else if (swipe === 'left') void engine.next('mini-next');
      else void engine.previous('mini-prev');
    }
  }, { passive: false });

  element.addEventListener('touchcancel', reset, { passive: true });
}

function bindQueueEvents(): void {
  document.querySelectorAll<HTMLElement>('[data-track-menu]').forEach((btn) => {
    btn.addEventListener('click', () => {
      trackMenuId = btn.dataset.trackMenu ?? null;
      render();
    });
  });

  const closeMenu = () => {
    trackMenuId = null;
    render();
  };
  document.getElementById('track-menu-close')?.addEventListener('click', closeMenu);
  document.getElementById('track-menu-overlay')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeMenu();
  });

  const enqueue = (next: boolean) => {
    const track = tracks.find((t) => t.id === trackMenuId);
    if (!track) return;
    trackMenuId = null;
    showQueue = !playerState.currentTrack;
    document.getElementById('track-menu-overlay')?.remove();
    if (next) engine.playNext(track);
    else engine.addToQueueEnd(track);
    if (!showQueue) showToast(next ? 'Трек сыграет следующим' : 'Трек добавлен в конец очереди', 'ok', 1800);
  };
  document.getElementById('play-next')?.addEventListener('click', () => enqueue(true));
  document.getElementById('queue-end')?.addEventListener('click', () => enqueue(false));

  document.getElementById('open-queue')?.addEventListener('click', openQueue);
  bindQueueSheet();
}

function openQueue(): void {
  trackMenuId = null;
  document.getElementById('track-menu-overlay')?.remove();
  showQueue = true;
  refreshQueueSheet();
}

function refreshQueueSheet(): void {
  const previous = document.getElementById('queue-overlay');
  const scroll = previous?.querySelector('.sheet')?.scrollTop ?? 0;
  previous?.remove();
  if (!showQueue) return;
  document.getElementById('app')?.insertAdjacentHTML('beforeend', renderQueueSheet());
  const sheet = document.querySelector<HTMLElement>('#queue-overlay .sheet');
  if (!sheet) return;
  if (!previous) sheet.parentElement?.classList.add('opening');
  sheet.scrollTop = scroll;
  observeCovers(sheet);
  bindSwipe(sheet, 'sheet');
  bindQueueSheet();
}

function bindQueueSheet(): void {
  const closeQueue = () => {
    showQueue = false;
    document.getElementById('queue-overlay')?.remove();
  };
  document.getElementById('queue-close')?.addEventListener('click', closeQueue);
  document.getElementById('queue-overlay')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeQueue();
  });
  document.querySelectorAll<HTMLElement>('[data-queue-play]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeQueue();
      void engine.playIndex(Number(btn.dataset.queuePlay), 'queue');
    });
  });
  document.querySelectorAll<HTMLElement>('[data-queue-remove]').forEach((btn) => {
    btn.addEventListener('click', () => engine.removeFromQueue(Number(btn.dataset.queueRemove)));
  });
}

function bindTrackEditor(): void {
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
  bindQueueEvents();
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
    render();
    const input = document.getElementById('search-input') as HTMLInputElement | null;
    if (input) input.focus();
  };

  document.getElementById('btn-top-search')?.addEventListener('click', openSearchWithFocus);
  document.getElementById('btn-home-open-search')?.addEventListener('click', openSearchWithFocus);

  document.querySelectorAll<HTMLElement>('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.tab as TabId;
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
      selectedArtist = null;
      render();
    });
  });

  // Library events
  document.querySelectorAll<HTMLButtonElement>('[data-library-view]').forEach((button) => {
    button.addEventListener('click', () => {
      libraryView = button.dataset.libraryView === 'artists' ? 'artists' : 'tracks';
      render();
    });
  });
  document.querySelectorAll<HTMLButtonElement>('[data-artist]').forEach((button) => {
    button.addEventListener('click', () => {
      selectedArtist = button.dataset.artist ?? null;
      render();
      window.scrollTo(0, 0);
    });
  });
  document.getElementById('btn-artist-back')?.addEventListener('click', () => {
    selectedArtist = null;
    render();
  });

  document.getElementById('btn-play-all')?.addEventListener('click', () => {
    playList(getLibraryTracks(), 0);
  });

  document.getElementById('btn-shuffle-all')?.addEventListener('click', () => {
    const list = getLibraryTracks();
    playList(list, Math.floor(Math.random() * list.length), true);
  });

  document.getElementById('lib-sort')?.addEventListener('change', (e) => {
    librarySort = (e.target as HTMLSelectElement).value as LibrarySort;
    try {
      localStorage.setItem(SORT_KEY, librarySort);
    } catch {
      showToast('Сортировка сохранится только до перезагрузки');
      return;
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

  document.getElementById('lib-filter-toggle')?.addEventListener('click', () => {
    if (libraryFilter) {
      libraryFilter = '';
      render();
    }
    filterOpen = !filterOpen;
    document.getElementById('lib-filter-toggle')?.setAttribute('aria-expanded', String(filterOpen));
    document.querySelector('.filter-panel')?.toggleAttribute('inert', !filterOpen);
    if (filterOpen) document.getElementById('lib-filter')?.focus();
  });

  document.getElementById('lib-filter')?.addEventListener('input', (e) => {
    libraryFilter = (e.target as HTMLInputElement).value;
    render();
    const el = document.getElementById('lib-filter') as HTMLInputElement | null;
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  });

  document.querySelectorAll<HTMLElement>('[data-play-lib]').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = Number(el.dataset.playLib);
      playList(getLibraryTracks(), idx);
    });
  });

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

  document.querySelectorAll<HTMLElement>('[data-open-pl]').forEach((el) => {
    el.addEventListener('click', () => {
      trackMenuId = null;
      playlistModalTrackId = el.dataset.openPl || null;
      render();
    });
  });

  document.querySelectorAll<HTMLElement>('[data-export-track]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.exportTrack;
      if (!id) return;
      trackMenuId = null;
      render();
      void handleExportTrack(id);
    });
  });

  // Playlists events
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
        await refreshLibrary();
      } catch {
        showToast('Не удалось переименовать плейлист', 'err');
      }
    });
  }

  document.getElementById('btn-create-pl')?.addEventListener('click', async () => {
    const input = document.getElementById('new-pl-name') as HTMLInputElement | null;
    const name = input?.value.trim();
    if (!name) return;
    await storage.createPlaylist(name);
    await refreshLibrary();
  });

  document.querySelectorAll<HTMLElement>('[data-select-pl]').forEach((el) => {
    el.addEventListener('click', () => {
      selectedPlaylistId = el.dataset.selectPl || null;
      render();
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

  document.querySelectorAll<HTMLElement>('[data-play-pl-idx]').forEach((el) => {
    el.addEventListener('click', () => {
      const pl = playlists.find((p) => p.id === selectedPlaylistId);
      if (!pl) return;
      playList(getPlaylistTracks(pl), Number(el.dataset.playPlIdx));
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
    selectedProviderId = (e.target as HTMLSelectElement).value;
    searchResults = [];
    searchError = null;
    render();
  });

  document.getElementById('search-input')?.addEventListener('input', (e) => {
    searchQuery = (e.target as HTMLInputElement).value;
    const browse = document.getElementById('browse');
    if (browse) browse.hidden = isSearching || Boolean(searchQuery.trim());
    if (!searchQuery.trim()) {
      searchResults = [];
      searchError = null;
      document.getElementById('search-results')?.replaceChildren();
      document.getElementById('search-error')?.remove();
    }
  });

  document.getElementById('search-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    void handleSearch();
  });

  document.querySelectorAll<HTMLElement>('[data-preview-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const items = collection?.items ?? searchResults;
      const index = items.findIndex((c) => c.id === btn.dataset.previewId);
      if (index < 0) return;
      previewQueue = [...items];
      if (previewCandidate?.id === items[index].id) {
        previewIndex = index;
        togglePreview();
      } else {
        void playPreview(index);
      }
    });
  });

  document.querySelectorAll<HTMLElement>('[data-save-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const candidate = (collection?.items ?? searchResults).find((c) => c.id === btn.dataset.saveId);
      if (candidate) void saveCandidate(candidate);
    });
  });

  document.querySelectorAll<HTMLElement>('.page [data-dl-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.dlId;
      if (!id) return;
      const track = findLocalBySourceId(id);
      const cand = (collection?.items ?? searchResults).find((c) => c.id === id) || (track && remoteCandidate(track));
      if (cand) void handleDownloadCandidate(cand);
    });
  });

  document.querySelectorAll<HTMLElement>('[data-play-local-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.playLocalId;
      if (id === playerState.currentTrack?.id && !previewCandidate) {
        void engine.togglePlayPause();
        return;
      }
      const idx = tracks.findIndex((t) => t.id === id);
      if (idx >= 0) playList(tracks, idx);
    });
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
    scrubber.value = String(Math.min(state.currentTime, maxDur));
  }
  const curEl = document.getElementById('np-time-cur');
  if (curEl) curEl.textContent = formatTime(state.currentTime);
  const durEl = document.getElementById('np-time-dur');
  if (durEl) durEl.textContent = formatTime(state.duration);
}

function flushPlayback(): void {
  if (authPhase === 'open') persistence.save(engine.getState(), playingDownloads, true);
}

window.addEventListener('pagehide', flushPlayback);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushPlayback();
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
  if (changedTrack && showNowPlaying && !previewCandidate) syncNowPlayingTrack();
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
  else if (!previewCandidate) updateProgressDomOnly(state);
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
  for (const controller of downloads.values()) controller.abort();
  backupParts = [];
  sharedParts.clear();
  backupIssues = [];
  showSettings = false;
  showNowPlaying = false;
  showQueue = false;
  trackMenuId = null;
  editingTrack = null;
  playlistModalTrackId = null;
  selectedArtist = null;
  selectedPlaylistId = null;
  lyricsTrackId = null;
  syncLyrics = null;
  stopPreview();
  engine.stop();
  persistence.clear();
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
  const urlToken = takeUrlToken();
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
    if (!await checkAuthRequired(relay)) {
      enterLibrary();
      return;
    }
    if (urlToken) {
      const verified = await verifyPasscode(relay, urlToken);
      if (verified !== 'invalid') {
        enterLibrary(verified === 'accepted' ? urlToken : undefined);
        return;
      }
      message = 'Пароль из ссылки не подошёл. Введите пароль вручную.';
    }
  } catch {
    message = 'Не удалось проверить доступ. Подключитесь к сети и попробуйте войти.';
  }
  authPhase = 'locked';
  renderLock(message);
}

void startApp();
