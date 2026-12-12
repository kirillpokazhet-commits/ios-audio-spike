const UNLOCKED_KEY = 'gem_music_auth_unlocked_v1';
const PUBLIC_RELAY_KEY = 'gem_music_public_relay_v1';
const CHECK_TIMEOUT_MS = 6000;

export function isAuthRemembered(): boolean {
  try {
    return localStorage.getItem(UNLOCKED_KEY) === '1';
  } catch {
    return false;
  }
}

export function rememberAuth(): void {
  localStorage.setItem(UNLOCKED_KEY, '1');
}

export function clearRememberedAuth(): void {
  localStorage.removeItem(UNLOCKED_KEY);
  localStorage.removeItem(PUBLIC_RELAY_KEY);
}

// A public grant applies only to the verified relay and only during network failure.
export async function localAccess(relay: string): Promise<'public' | 'offline' | 'protected'> {
  let required: boolean;
  try {
    required = await checkAuthRequired(relay);
  } catch (error) {
    if (error instanceof TypeError || (error instanceof Error && error.name === 'AbortError')) {
      try {
        if (localStorage.getItem(PUBLIC_RELAY_KEY) === relay) return 'offline';
      } catch { /* No saved grant. */ }
    }
    throw error;
  }
  try {
    if (required) localStorage.removeItem(PUBLIC_RELAY_KEY);
    else localStorage.setItem(PUBLIC_RELAY_KEY, relay);
  } catch { /* Access for the current page still works. */ }
  return required ? 'protected' : 'public';
}

export function takeUrlToken(): string {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('token')) return '';
  const token = url.searchParams.get('token')?.trim() ?? '';
  url.searchParams.delete('token');
  history.replaceState(history.state, '', url);
  return token;
}

async function authRequest<T>(relayUrl: string, path: string, read: (response: Response) => Promise<T>, token?: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
  try {
    const response = await fetch(relayUrl.replace(/\/+$/, '') + path, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
      headers: token === undefined ? undefined : { 'X-Personal-Token': token },
    });
    return await read(response);
  } finally {
    clearTimeout(timer);
  }
}

export function checkAuthRequired(relayUrl: string): Promise<boolean> {
  return authRequest(relayUrl, '/health', async (response) => {
    if (!response.ok) throw new Error('Worker health check failed');
    const health: unknown = await response.json();
    if (!health || typeof health !== 'object' || !('authRequired' in health) || typeof health.authRequired !== 'boolean') {
      throw new Error('Invalid Worker health response');
    }
    return health.authRequired;
  });
}

export function verifyPasscode(relayUrl: string, token: string): Promise<'accepted' | 'invalid' | 'public'> {
  return authRequest(relayUrl, '/api/auth/verify', async (response) => {
    if (response.status === 401) return 'invalid';
    if (response.status !== 200) throw new Error('Worker verification failed');
    const result: unknown = await response.json();
    if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true ||
      !('authRequired' in result) || typeof result.authRequired !== 'boolean') {
      throw new Error('Invalid Worker verification response');
    }
    return result.authRequired ? 'accepted' : 'public';
  }, token);
}
