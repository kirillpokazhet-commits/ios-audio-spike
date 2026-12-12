const batchSize = 60;

export class ProgressiveList {
  private key = '';
  private shown = 0;
  private total = 0;
  private row?: (index: number) => string;
  private observer?: IntersectionObserver;

  // Reopening the same view after an edit must retain enough rows for its scroll position.
  render(key: string, total: number, row: (index: number) => string): string {
    this.disconnect();
    this.shown = Math.min(total, this.key === key ? Math.max(batchSize, this.shown) : batchSize);
    this.key = key;
    this.total = total;
    this.row = row;
    const more = this.shown < total ? '<button type="button" data-more-rows>Показать ещё</button>' : '';
    return `<div class="track-list" data-progressive>${this.rows(0)}${more}</div>`;
  }

  private rows(from: number): string {
    let html = '';
    for (let i = from; i < this.shown; i++) html += this.row!(i);
    return html;
  }

  mount(prepare: (fragment: DocumentFragment) => void): void {
    const button = document.querySelector<HTMLButtonElement>('[data-progressive] > [data-more-rows]');
    if (!button) return;
    const append = () => {
      if (!button.isConnected || this.shown >= this.total) return;
      const start = this.shown;
      this.shown = Math.min(this.total, start + batchSize);
      const template = document.createElement('template');
      template.innerHTML = this.rows(start);
      const first = template.content.firstElementChild as HTMLElement | null;
      const focused = document.activeElement === button;
      prepare(template.content);
      button.before(template.content);
      if (focused && first) {
        first.tabIndex = -1;
        first.focus({ preventScroll: true });
      }
      if (this.shown >= this.total) {
        button.remove();
        this.disconnect();
      }
    };
    button.addEventListener('click', append);
    if (typeof IntersectionObserver !== 'undefined') {
      this.observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting) && document.activeElement !== button) append();
      }, { rootMargin: '800px 0px' });
      this.observer.observe(button);
    }
  }

  disconnect(): void {
    this.observer?.disconnect();
    this.observer = undefined;
    this.row = undefined;
  }
}
