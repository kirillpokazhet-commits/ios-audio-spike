type SwipeSurface = 'sheet' | 'detail' | 'mini';

export function swipeDirection(surface: SwipeSurface, dx: number, dy: number) {
  if (surface === 'sheet') return dy > Math.abs(dx) * 1.35 ? 'down' : null;
  if (surface === 'detail') return dx > Math.abs(dy) * 1.5 ? 'right' : null;
  if (dy > Math.abs(dx) * 1.2) return 'down';
  if (-dy > Math.abs(dx) * 1.2) return 'up';
  if (Math.abs(dx) > Math.abs(dy) * 1.3) return dx < 0 ? 'left' : 'right';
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

type Direction = NonNullable<ReturnType<typeof swipeDirection>>;

export function bindSwipe(element: HTMLElement, surface: SwipeSurface, onSwipe?: (direction: Direction) => void): void {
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
    if (event.target instanceof Element && event.target.closest(
      'input, select, textarea, button, label, a, [contenteditable], [role=slider], .scrubber-row, .preview-timeline, .log-box, #lyrics-panel'
    )) return;
    const touch = event.touches[0];
    // Reserve the Safari back gesture and never dismiss a scrolling sheet from its rows.
    if (surface === 'detail' && touch.clientX < 24) return;
    if (surface === 'sheet') {
      if (element.scrollTop > 0) return;
      const header = event.target instanceof Element && event.target.closest('.sheet-head');
      if (!header && element.scrollHeight > element.clientHeight + 1 &&
          touch.clientY - element.getBoundingClientRect().top > 32) return;
    }
    start = touch;
  }, { passive: true });

  element.addEventListener('touchmove', (event) => {
    if (!start) return;
    if (!event.cancelable) return reset();
    const touch = event.touches[0];
    if (event.touches.length !== 1 || touch.identifier !== start.identifier) return reset();
    if (surface === 'sheet' && element.scrollTop > 0) return reset();

    const dx = touch.clientX - start.clientX;
    const dy = touch.clientY - start.clientY;
    // Не перехватываем тап и не превращаем начатую прокрутку в свайп.
    if (!direction && Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
    const current = swipeDirection(surface, dx, dy);
    if (!current || (direction && current !== direction)) return reset();
    if (!direction) {
      direction = current;
      element.closest('.overlay')?.classList.remove('opening');
      element.classList.add('swiping');
    }

    event.preventDefault();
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
    if (!start || !direction || !event.changedTouches.length) return reset();
    const touch = event.changedTouches[0];
    if (event.touches.length || touch.identifier !== start.identifier) return reset();
    const dx = touch.clientX - start.clientX;
    const dy = touch.clientY - start.clientY;
    const swipe = direction;
    if (surface === 'sheet' && element.scrollTop > 0) return reset();
    reset();
    if (event.cancelable) event.preventDefault();

    if (!passesThreshold(surface, swipe, dx, dy)) return;
    if (surface === 'sheet') dismissSheet(element);
    else onSwipe?.(swipe);
  }, { passive: false });

  element.addEventListener('touchcancel', reset, { passive: true });
}

export function passesThreshold(surface: SwipeSurface, direction: Direction, dx: number, dy: number): boolean {
  if (direction !== swipeDirection(surface, dx, dy)) return false;
  if (surface === 'sheet') return dy > 90;
  if (surface === 'detail') return dx > 75;
  if (direction === 'up') return -dy > 35;
  if (direction === 'down') return dy > 45;
  return Math.abs(dx) > 55;
}
