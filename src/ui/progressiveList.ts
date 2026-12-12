const batchSize = 60;

export function windowStart(firstVisible: number, total: number): number {
  // Reuse overlapping rows and leave a buffer on both sides of the viewport.
  return Math.max(0, Math.min(total - batchSize, Math.floor(firstVisible / 15) * 15 - 15));
}

export class ProgressiveList {
  private total = 0;
  private row?: (index: number) => string;
  private cleanup?: () => void;

  constructor(private name: 'library' | 'queue' = 'library') {}

  render(total: number, row: (index: number) => string): string {
    this.disconnect();
    this.total = total;
    this.row = row;
    const more = total > batchSize ? ' data-more-rows' : '';
    return `<div class="track-list" data-progressive="${this.name}"${more}>${this.rows(0, Math.min(total, batchSize))}</div>`;
  }

  private rows(from: number, to: number): string {
    let html = '';
    for (let i = from; i < to; i++) html += this.row!(i);
    return html;
  }

  mount(prepare: (fragment: DocumentFragment) => void, release: (row: Element) => void): void {
    const list = document.querySelector<HTMLElement>(`[data-progressive="${this.name}"][data-more-rows]`);
    if (!list || !this.row) return;
    const sheet = list.closest<HTMLElement>('.sheet');
    const scroller = sheet ?? window;
    let start = 0;
    let stride = 0;
    let frame = 0;
    const insert = (from: number, to: number, before: boolean) => {
      if (to <= from) return;
      const template = document.createElement('template');
      template.innerHTML = this.rows(from, to);
      prepare(template.content);
      if (before) list.prepend(template.content);
      else list.append(template.content);
    };
    const move = (next: number) => {
      const delta = next - start;
      for (let i = 0; i < Math.min(batchSize, Math.abs(delta)); i++) {
        const node = (delta > 0 ? list.firstElementChild : list.lastElementChild)!;
        release(node);
        node.remove();
      }
      if (delta > 0) insert(Math.max(next, start + batchSize), next + batchSize, false);
      if (delta < 0) insert(next, Math.min(start, next + batchSize), true);
      start = next;
      list.style.paddingTop = start * stride + 'px';
      list.style.paddingBottom = (this.total - start - batchSize) * stride + 'px';
    };
    const update = () => {
      frame = 0;
      if (!stride || !list.isConnected) return;
      const offset = (sheet?.getBoundingClientRect().top ?? 0) - list.getBoundingClientRect().top;
      const next = windowStart(offset / stride, this.total);
      if (next !== start) move(next);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const measure = () => {
      stride = list.children[1].getBoundingClientRect().top - list.children[0].getBoundingClientRect().top;
      if (stride > 0) move(start);
      schedule();
    };
    measure();
    scroller.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', measure);
    this.cleanup = () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', measure);
    };
  }

  disconnect(): void {
    this.cleanup?.();
    this.cleanup = undefined;
    this.row = undefined;
  }
}
