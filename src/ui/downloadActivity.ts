import type { ExternalTrackCandidate as Candidate } from '../core/types';
import { esc } from './format';
import { icon } from './icons';

interface Download {
  track: Candidate;
  progress: string;
  controller?: AbortController;
}

export class DownloadActivity {
  readonly active = new Map<string, Download>();
  readonly failed = new Map<string, { track: Candidate; reason: string }>();

  begin(track: Candidate, controller: AbortController): void {
    this.failed.delete(track.id);
    this.active.set(track.id, { track, controller, progress: '0%' });
  }

  progress(id: string, label: string): boolean {
    const job = this.active.get(id);
    if (!job?.controller || job.progress === label) return false;
    job.progress = label;
    return true;
  }

  saving(id: string): void {
    const job = this.active.get(id);
    if (!job) return;
    job.progress = 'Запись…';
    job.controller = undefined;
  }

  finish(id: string, reason?: string): void {
    const job = this.active.get(id);
    this.active.delete(id);
    if (!job || !reason || job.controller?.signal.aborted) return;
    // Retry details are session-only and never written to the library or backup.
    this.failed.set(id, { track: job.track, reason });
    if (this.failed.size > 5) this.failed.delete(this.failed.keys().next().value!);
  }

  cancelAll(): void {
    for (const job of this.active.values()) job.controller?.abort();
    this.failed.clear();
  }

  badge(): string {
    if (this.active.size) return `<span class="download-badge" aria-label="Активных загрузок ${this.active.size}">${this.active.size}</span>`;
    return this.failed.size ? '<span class="download-badge failed" aria-label="Ошибка загрузки">!</span>' : '';
  }

  render(): string {
    if (!this.active.size && !this.failed.size) return '';
    return `<section class="transfer-list" aria-label="Загрузки">
      ${[...this.active.values()].map(({ track, progress, controller }) => `
        <div class="transfer">
          <div class="track-meta"><div class="track-title">${esc(track.title)}</div>
          <div class="track-sub">${esc(track.artist)} · <span data-progress-id="${esc(track.id)}">${esc(progress)}</span></div></div>
          ${controller ? `<button data-cancel-download="${esc(track.id)}" aria-label="Отменить загрузку ${esc(track.title)}">${icon('close')}</button>` : icon('loading')}
        </div>`).join('')}
      ${[...this.failed.values()].map(({ track, reason }) => `
        <div class="transfer failed">
          <div class="track-meta"><div class="track-title">${esc(track.title)}</div>
            <div class="transfer-reason">${esc(reason)}</div></div>
          <button data-retry-download="${esc(track.id)}" aria-label="Повторить загрузку ${esc(track.title)}">Повторить</button>
          <button data-dismiss-download="${esc(track.id)}" aria-label="Скрыть ошибку загрузки ${esc(track.title)}">${icon('close')}</button>
        </div>`).join('')}
    </section>`;
  }

  sync(): void {
    const activity = document.getElementById('download-activity');
    if (activity) activity.innerHTML = this.render();
    const tab = document.querySelector('[data-tab="downloaded"]');
    tab?.querySelector('.download-badge')?.remove();
    tab?.insertAdjacentHTML('beforeend', this.badge());
  }

  paint(id: string): void {
    const job = this.active.get(id);
    if (!job) return;
    const key = CSS.escape(id);
    const summary = document.querySelector(`[data-progress-id="${key}"]`);
    if (summary) summary.textContent = job.progress;
    document.querySelectorAll<HTMLButtonElement>(`[data-dl-id="${key}"]`).forEach(btn => {
      btn.textContent = job.progress + (job.controller ? ' ×' : '');
      btn.disabled = !job.controller;
      btn.title = job.controller ? 'Отменить загрузку' : 'Сохранение трека';
      btn.setAttribute('aria-label', btn.title);
    });
  }
}
