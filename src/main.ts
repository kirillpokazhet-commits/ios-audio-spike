import './styles.css';
import { registerSW } from 'virtual:pwa-register';
import { OpfsStorageAdapter } from './adapters/pwa/OpfsStorageAdapter';
import { Html5AudioEngine } from './adapters/pwa/Html5AudioEngine';
import { diagLog } from './core/logger';
import { generateSyntheticTrack } from './core/syntheticTracks';
import type { DiagnosticLogEntry, LocalTrack, PlayerStateSnapshot, StorageQuotaInfo } from './core/types';

registerSW({
  immediate: true,
  onOfflineReady() {
    diagLog.log('SYSTEM', 'Service Worker: App Shell готов к работе в авиарежиме');
  },
});

const storage = new OpfsStorageAdapter();
const engine = new Html5AudioEngine(storage);

let tracks: LocalTrack[] = [];
let quota: StorageQuotaInfo = { usageBytes: 0, quotaBytes: 0, persisted: false, opfsSupported: false };
let playerState: PlayerStateSnapshot = engine.getState();
let logs: DiagnosticLogEntry[] = diagLog.getEntries();
let isBusy = false;

const isStandalone =
  window.matchMedia('(display-mode: standalone)').matches ||
  Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
const hasAudioSession = 'audioSession' in navigator;
const hasMediaSession = 'mediaSession' in navigator;

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

function escapeHtml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function guessMimeType(file: File): string {
  if (file.type) return file.type;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.m4a') || lower.endsWith('.mp4')) return 'audio/mp4';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.aac')) return 'audio/aac';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  return 'audio/mpeg';
}

function cleanTitle(fileName: string): string {
  return fileName.replace(/\.[^/.]+$/, '').replace(/[_]+/g, ' ').trim();
}

async function refreshLibrary(): Promise<void> {
  tracks = await storage.listTracks();
  quota = await storage.getQuotaInfo();
  engine.setQueue(tracks);
  render();
}

async function handleGenerateSynthetic(): Promise<void> {
  if (isBusy) return;
  isBusy = true;
  render();
  try {
    diagLog.log('SYSTEM', 'Генерация 5 тестовых WAV-треков по 16 сек в OPFS...');
    for (let i = 0; i < 5; i++) {
      const synth = generateSyntheticTrack(i, 16);
      await storage.saveAudioFile(synth.blob, {
        id: `synth-${i + 1}-${Date.now()}`,
        title: synth.title,
        artist: synth.artist,
        album: synth.album,
        fileName: synth.fileName,
        mimeType: synth.mimeType,
        durationSec: synth.durationSec,
        isSynthetic: true,
      });
    }
    await refreshLibrary();
  } catch (err) {
    diagLog.log('ERROR', `Ошибка генерации: ${String(err)}`);
  } finally {
    isBusy = false;
    render();
  }
}

async function handleImportFiles(fileList: FileList | null): Promise<void> {
  if (!fileList || fileList.length === 0 || isBusy) return;
  isBusy = true;
  render();
  try {
    const files = Array.from(fileList);
    diagLog.log('SYSTEM', `Импорт ${files.length} локальных файлов в OPFS...`);
    for (const file of files) {
      const id = crypto.randomUUID ? crypto.randomUUID() : `f-${Date.now()}-${Math.random()}`;
      await storage.saveAudioFile(file, {
        id,
        title: cleanTitle(file.name),
        artist: 'Imported Audio',
        album: 'Local Files',
        fileName: file.name,
        mimeType: guessMimeType(file),
        durationSec: 0,
      });
    }
    await refreshLibrary();
  } catch (err) {
    diagLog.log('ERROR', `Ошибка импорта: ${String(err)}`);
  } finally {
    isBusy = false;
    render();
  }
}

async function handleClearAll(): Promise<void> {
  if (isBusy) return;
  engine.stop();
  await storage.clearAll();
  await refreshLibrary();
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;

  const currentTrack = playerState.currentTrack;
  const maxDur = playerState.duration > 0 ? playerState.duration : 100;
  const curVal = Math.min(playerState.currentTime, maxDur);

  const logHtml = logs
    .slice()
    .reverse()
    .map((entry) => {
      const cls =
        entry.category === 'ERROR'
          ? 'log-err'
          : entry.visibility === 'hidden'
            ? 'log-bg'
            : entry.category === 'AUDIO'
              ? 'log-ok'
              : '';
      const vis = entry.visibility === 'hidden' ? 'LOCKED/BG' : 'FG';
      return `<div class="${cls}">[${entry.timeStr}] [${vis}] [${entry.category}] ${escapeHtml(entry.message)}</div>`;
    })
    .join('');

  root.innerHTML = `
    <section class="card">
      <h1>Offline Audio Spike · Этап 0</h1>
      <p class="subtitle">Валидация OPFS + фонового переключения треков на iPhone</p>
      ${
        !isStandalone
          ? `<div class="banner-warn" style="margin-top:10px">
              Открыто во вкладке браузера. Для корректного теста iOS нажмите <b>Поделиться → На экран «Домой»</b> и откройте установленную иконку.
            </div>`
          : ''
      }
      <div class="badges">
        <span class="badge ${isStandalone ? 'ok' : 'warn'}">${isStandalone ? 'PWA Standalone' : 'Browser Tab'}</span>
        <span class="badge ${quota.opfsSupported ? 'ok' : 'err'}">OPFS: ${quota.opfsSupported ? 'OK' : 'НЕТ'}</span>
        <span class="badge ${quota.persisted ? 'ok' : 'warn'}">Persist: ${quota.persisted ? 'Да' : 'Best-effort'}</span>
        <span class="badge ${hasAudioSession ? 'ok' : 'warn'}">AudioSession: ${hasAudioSession ? 'OK' : 'Нет'}</span>
        <span class="badge ${hasMediaSession ? 'ok' : 'err'}">MediaSession: ${hasMediaSession ? 'OK' : 'Нет'}</span>
        <span class="badge">Диск: ${formatBytes(quota.usageBytes)} / ${formatBytes(quota.quotaBytes)}</span>
      </div>
    </section>

    <section class="card controls-grid">
      <h2>1. Наполнение OPFS (100% локально)</h2>
      <div class="btn-row">
        <button id="btn-gen" class="primary" ${isBusy ? 'disabled' : ''}>
          ${isBusy ? 'Запись в OPFS…' : '+ 5 тестовых треков (16с)'}
        </button>
        <label class="file-label" for="file-input">Импорт MP3/M4A/WAV</label>
        <input id="file-input" type="file" multiple accept="audio/*,.mp3,.m4a,.wav,.flac,.aac" />
        <button id="btn-clear" class="danger" ${isBusy || tracks.length === 0 ? 'disabled' : ''}>Очистить</button>
      </div>

      <div class="toggle-row" style="margin-top:6px">
        <span>Режим перехода треков:</span>
        <div class="segmented">
          <button id="mode-preend" class="${playerState.transitionMode === 'pre-end' ? 'active' : ''}">Pre-end (-0.45s)</button>
          <button id="mode-ended" class="${playerState.transitionMode === 'ended' ? 'active' : ''}">Standard (ended)</button>
        </div>
      </div>

      <div class="toggle-row">
        <span>navigator.audioSession = "playback":</span>
        <div class="segmented">
          <button id="as-on" class="${playerState.audioSessionEnabled ? 'active' : ''}">Вкл</button>
          <button id="as-off" class="${!playerState.audioSessionEnabled ? 'active' : ''}">Выкл</button>
        </div>
      </div>
    </section>

    <section class="card player-now">
      <h2>2. Плеер (${tracks.length} в очереди)</h2>
      <div class="now-title">${currentTrack ? escapeHtml(currentTrack.title) : 'Выберите или сгенерируйте треки'}</div>
      <div class="now-meta">
        ${
          currentTrack
            ? `#${playerState.currentIndex + 1}/${tracks.length} · ${escapeHtml(currentTrack.mimeType)} · ${formatBytes(currentTrack.sizeBytes)} · статус: <b>${playerState.status}</b>`
            : 'Воспроизведение идёт строго из OPFS (можно включить Авиарежим)'
        }
      </div>
      ${playerState.errorMessage ? `<div class="banner-warn">${escapeHtml(playerState.errorMessage)}</div>` : ''}

      <div class="scrubber-row">
        <span>${formatTime(playerState.currentTime)}</span>
        <input id="scrubber" type="range" min="0" max="${maxDur}" step="0.2" value="${curVal}" ${!currentTrack ? 'disabled' : ''} />
        <span>${formatTime(playerState.duration)}</span>
      </div>

      <div class="transport">
        <button id="btn-prev" ${tracks.length === 0 ? 'disabled' : ''}>⏮ Пред</button>
        <button id="btn-play" class="primary" ${tracks.length === 0 ? 'disabled' : ''}>
          ${playerState.status === 'playing' ? '⏸ Пауза' : '▶ Играть'}
        </button>
        <button id="btn-next" ${tracks.length === 0 ? 'disabled' : ''}>След ⏭</button>
      </div>

      <div class="track-list">
        ${tracks
          .map(
            (t, idx) => `
          <div class="track-item ${idx === playerState.currentIndex ? 'active' : ''}" data-idx="${idx}">
            <div class="track-info">
              <div class="track-name">${idx + 1}. ${escapeHtml(t.title)}</div>
              <div class="track-sub">${escapeHtml(t.fileName)} · ${formatBytes(t.sizeBytes)}</div>
            </div>
            <span class="badge">${idx === playerState.currentIndex && playerState.status === 'playing' ? '▶' : 'OPFS'}</span>
          </div>
        `
          )
          .join('')}
      </div>
    </section>

    <section class="card">
      <div class="toggle-row" style="margin-bottom:8px">
        <h2 style="margin:0">3. Диагностический лог (голубой = экран заблокирован)</h2>
        <div class="btn-row">
          <button id="btn-copy-log" style="padding:5px 9px;font-size:12px">Копировать</button>
          <button id="btn-clear-log" style="padding:5px 9px;font-size:12px">Сброс</button>
        </div>
      </div>
      <div class="log-box">${logHtml || 'Лог пуст'}</div>
    </section>
  `;

  document.getElementById('btn-gen')?.addEventListener('click', () => void handleGenerateSynthetic());
  document.getElementById('btn-clear')?.addEventListener('click', () => void handleClearAll());
  document.getElementById('file-input')?.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    void handleImportFiles(input.files);
    input.value = '';
  });

  document.getElementById('mode-preend')?.addEventListener('click', () => engine.setTransitionMode('pre-end'));
  document.getElementById('mode-ended')?.addEventListener('click', () => engine.setTransitionMode('ended'));
  document.getElementById('as-on')?.addEventListener('click', () => engine.setAudioSessionEnabled(true));
  document.getElementById('as-off')?.addEventListener('click', () => engine.setAudioSessionEnabled(false));

  document.getElementById('btn-prev')?.addEventListener('click', () => void engine.previous('ui'));
  document.getElementById('btn-play')?.addEventListener('click', () => void engine.togglePlayPause());
  document.getElementById('btn-next')?.addEventListener('click', () => void engine.next('ui'));

  document.getElementById('scrubber')?.addEventListener('input', (e) => {
    const val = Number((e.target as HTMLInputElement).value);
    engine.seekTo(val);
  });

  document.querySelectorAll<HTMLElement>('.track-item').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = Number(el.dataset.idx);
      if (Number.isInteger(idx)) {
        void engine.playIndex(idx, 'track-list');
      }
    });
  });

  document.getElementById('btn-copy-log')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(diagLog.exportText());
      diagLog.log('SYSTEM', 'Лог скопирован в буфер обмена');
    } catch {
      diagLog.log('ERROR', 'Не удалось скопировать лог автоматически');
    }
  });

  document.getElementById('btn-clear-log')?.addEventListener('click', () => diagLog.clear());
}

engine.subscribe((state) => {
  playerState = state;
  render();
});

diagLog.subscribe((entries) => {
  logs = entries;
  render();
});

async function bootstrap(): Promise<void> {
  diagLog.log('SYSTEM', `Старт Spike | standalone=${isStandalone} | UA=${navigator.userAgent.slice(0, 75)}`);
  quota = await storage.init();
  await refreshLibrary();
}

void bootstrap();
