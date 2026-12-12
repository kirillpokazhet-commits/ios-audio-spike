// Workbox's default reload handler can interrupt playback in a different tab.
// Only the page that requested installation may decide to reload.
export async function registerApp(onWaiting: (ready: boolean) => void): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  const script = import.meta.env.DEV ? './dev-sw.js?dev-sw' : './sw.js';
  const registration = await navigator.serviceWorker.register(script, { scope: './' });
  const sync = () => onWaiting(Boolean(registration.waiting && registration.active));
  function watchInstall() {
    const worker = registration.installing;
    if (!worker) return;
    function changed() {
      sync();
      if (worker?.state === 'activated' || worker?.state === 'redundant') {
        worker.removeEventListener('statechange', changed);
      }
    }
    worker.addEventListener('statechange', changed);
  }
  registration.addEventListener('updatefound', watchInstall);
  watchInstall();
  sync();
}

function waitForState(worker: ServiceWorker, desired: ServiceWorkerState): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(false), 20000);
    function finish(ok: boolean) {
      clearTimeout(timer);
      worker.removeEventListener('statechange', check);
      if (ok) resolve();
      else reject(new Error('Установка не завершена'));
    }
    function check() {
      if (worker.state === desired || worker.state === 'activated') finish(true);
      else if (worker.state === 'redundant') finish(false);
    }
    worker.addEventListener('statechange', check);
    check();
  });
}

export async function installUpdate(allowed: () => boolean): Promise<'current' | 'activated' | 'deferred'> {
  const registration = await navigator.serviceWorker?.getRegistration();
  if (!registration?.active) throw new Error('Service Worker недоступен');
  if (!registration.waiting && !registration.installing) await registration.update();
  const pending = registration.installing;
  if (pending) await waitForState(pending, 'installed');
  const worker = registration.waiting;
  if (!worker) return 'current';
  if (!allowed()) return 'deferred';
  worker.postMessage({ type: 'SKIP_WAITING' });
  await waitForState(worker, 'activated');
  return 'activated';
}
