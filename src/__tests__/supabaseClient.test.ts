import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const GOOGLE_CLIENT_ID = '905048514453-nvuv8q589bhkv121o1lugquu19u2dgsc.apps.googleusercontent.com';

const makeAuthMock = () => ({
  signInWithOAuth: vi.fn().mockResolvedValue({ error: null }),
  signInWithIdToken: vi.fn().mockResolvedValue({ error: null }),
  signOut: vi.fn().mockResolvedValue({ error: null }),
  getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'u1', email: 'learner@basicfrench.org' } } }),
});

const loadModule = async (
  env: { url?: string; key?: string; googleClientId?: string },
  auth = makeAuthMock()
) => {
  vi.resetModules();
  vi.stubEnv('VITE_SUPABASE_URL', env.url ?? '');
  vi.stubEnv('VITE_SUPABASE_ANON_KEY', env.key ?? '');
  if (env.googleClientId !== undefined) {
    vi.stubEnv('VITE_GOOGLE_CLIENT_ID', env.googleClientId);
  }
  const createClient = vi.fn().mockReturnValue({ auth });
  vi.doMock('@supabase/supabase-js', () => ({ createClient }));
  const mod = await import('../services/supabaseClient');
  return { mod, auth, createClient };
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('@supabase/supabase-js');
  vi.resetModules();
});

describe('supabaseClient Security & Guest Fallback', () => {
  it('validates strictly HTTPS URLs and rejects HTTP, javascript:, data:, credentialed, and malformed URLs', async () => {
    const { mod } = await loadModule({});
    expect(mod.isSafeHttpsUrl('https://abc.supabase.co')).toBe(true);
    expect(mod.isSafeHttpsUrl('https://avatars.githubusercontent.com/u/12345')).toBe(true);

    expect(mod.isSafeHttpsUrl(null)).toBe(false);
    expect(mod.isSafeHttpsUrl(undefined)).toBe(false);
    expect(mod.isSafeHttpsUrl('')).toBe(false);
    expect(mod.isSafeHttpsUrl('http://insecure.example.com/avatar.png')).toBe(false);
    expect(mod.isSafeHttpsUrl('javascript:alert(1)')).toBe(false);
    expect(mod.isSafeHttpsUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
    expect(mod.isSafeHttpsUrl('https://user:pass@abc.supabase.co')).toBe(false);
    expect(mod.isSafeHttpsUrl('https://abc.supabase.co/\nfoo')).toBe(false);
    expect(mod.isSafeHttpsUrl('https://abc.supabase.co/\tfoo')).toBe(false);
    expect(mod.isSafeHttpsUrl('https://abc.supabase.co/\x7ffoo')).toBe(false);
    expect(mod.isSafeHttpsUrl('not-a-valid-url')).toBe(false);
  });

  it('rejects .env.example placeholder URL and anon key values', async () => {
    const placeholderUrl = await loadModule({ url: 'https://your-project-id.supabase.co', key: 'real-key' });
    expect(placeholderUrl.mod.isSupabaseConfigured()).toBe(false);

    const placeholderKey = await loadModule({ url: 'https://abc.supabase.co', key: 'your-anon-public-key' });
    expect(placeholderKey.mod.isSupabaseConfigured()).toBe(false);
  });

  it('gracefully operates in Guest Mode when Supabase env vars are absent', async () => {
    const { mod } = await loadModule({});
    expect(mod.isSupabaseConfigured()).toBe(false);
    expect(mod.supabase).toBeNull();

    const googleRes = await mod.signInWithGoogle();
    expect(googleRes.error?.message).toMatch(/Supabase is not configured/i);

    const githubRes = await mod.signInWithGithub();
    expect(githubRes.error?.message).toMatch(/Supabase is not configured/i);

    const entraRes = await mod.signInWithEntra();
    expect(entraRes.error?.message).toMatch(/Supabase is not configured/i);

    const signOutRes = await mod.signOutUser();
    expect(signOutRes.error).toBeNull();

    const user = await mod.getCurrentUser();
    expect(user).toBeNull();
  });
});

describe('supabaseClient - direct Google OIDC & configured cloud mode', () => {
  const env = { url: 'https://abc.supabase.co', key: 'valid-anon-key' };
  let assignMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sessionStorage.clear();
    assignMock = vi.fn();
    Object.defineProperty(window, 'location', {
      value: {
        ...window.location,
        origin: 'https://basicfrench.org',
        pathname: '/',
        search: '',
        hash: '',
        assign: assignMock,
      },
      writable: true,
    });
  });

  it('creates the Supabase client with persistent auto-refreshing PKCE session config', async () => {
    const { mod, createClient } = await loadModule(env);
    expect(mod.isSupabaseConfigured()).toBe(true);
    expect(mod.supabase).not.toBeNull();
    expect(createClient).toHaveBeenCalledWith('https://abc.supabase.co', 'valid-anon-key', {
      auth: { autoRefreshToken: true, persistSession: true, detectSessionInUrl: true, flowType: 'pkce' },
    });
  });

  it('signs in directly with Google OIDC using state + nonce and exchanges hash id_token with Supabase', async () => {
    const { mod, auth } = await loadModule(env);

    expect((await mod.signInWithGoogle()).error).toBeNull();
    expect(auth.signInWithOAuth).not.toHaveBeenCalled();
    expect(assignMock).toHaveBeenCalledTimes(1);

    const authUrl = new URL(assignMock.mock.calls[0][0]);
    expect(`${authUrl.origin}${authUrl.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(authUrl.searchParams.get('client_id')).toBe(GOOGLE_CLIENT_ID);
    expect(authUrl.searchParams.get('redirect_uri')).toBe('https://basicfrench.org/');
    expect(authUrl.searchParams.get('response_type')).toBe('id_token');
    expect(authUrl.searchParams.get('scope')).toBe('openid email profile');
    expect(authUrl.searchParams.get('nonce')).toMatch(/^[a-f0-9]{64}$/);
    const expectedState = authUrl.searchParams.get('state');
    expect(expectedState).toBeTruthy();
    const storedNonce = sessionStorage.getItem(mod.GOOGLE_NONCE_STORAGE_KEY);
    const storedState = sessionStorage.getItem(mod.GOOGLE_STATE_STORAGE_KEY);
    expect(storedNonce).toBeTruthy();
    expect(storedState).toBe(expectedState);

    const replaceStateSpy = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    window.location.hash = `#id_token=google.jwt.token&state=${encodeURIComponent(expectedState!)}`;
    await mod.consumeGoogleIdTokenFromHash();

    expect(auth.signInWithIdToken).toHaveBeenCalledWith({
      provider: 'google',
      token: 'google.jwt.token',
      nonce: storedNonce,
    });
    expect(sessionStorage.getItem(mod.GOOGLE_NONCE_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(mod.GOOGLE_STATE_STORAGE_KEY)).toBeNull();
    expect(replaceStateSpy).toHaveBeenCalledTimes(1);
    replaceStateSpy.mockRestore();
  });

  it('rejects hash id_token with missing or mismatched state/nonce (Login CSRF defense) while scrubbing hash', async () => {
    const { mod, auth } = await loadModule(env);
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});

    sessionStorage.removeItem(mod.GOOGLE_NONCE_STORAGE_KEY);
    sessionStorage.removeItem(mod.GOOGLE_STATE_STORAGE_KEY);
    window.location.hash = '#id_token=google.jwt.token&state=injected';
    await mod.consumeGoogleIdTokenFromHash();

    await mod.signInWithGoogle();
    window.location.hash = '#id_token=google.jwt.token&state=wrong-state';
    await mod.consumeGoogleIdTokenFromHash();

    await mod.signInWithGoogle();
    window.location.hash = '#id_token=google.jwt.token';
    await mod.consumeGoogleIdTokenFromHash();

    // Missing expectedState in sessionStorage while nonce exists must fail closed
    await mod.signInWithGoogle();
    sessionStorage.removeItem(mod.GOOGLE_STATE_STORAGE_KEY);
    window.location.hash = '#id_token=google.jwt.token&state=injected-state';
    await mod.consumeGoogleIdTokenFromHash();

    expect(auth.signInWithIdToken).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(mod.GOOGLE_NONCE_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(mod.GOOGLE_STATE_STORAGE_KEY)).toBeNull();
    expect(replaceStateSpy).toHaveBeenCalledTimes(4);
    replaceStateSpy.mockRestore();
  });

  it('scrubs OAuth #error= and bare #state= callbacks and clears stored nonce/state', async () => {
    const { mod, auth } = await loadModule(env);
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});

    await mod.signInWithGoogle();
    window.location.hash = '#error=access_denied&state=some-state';
    await mod.consumeGoogleIdTokenFromHash();

    expect(auth.signInWithIdToken).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(mod.GOOGLE_NONCE_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(mod.GOOGLE_STATE_STORAGE_KEY)).toBeNull();
    expect(replaceStateSpy).toHaveBeenCalledTimes(1);

    await mod.signInWithGoogle();
    window.location.hash = '#state=orphaned-state';
    await mod.consumeGoogleIdTokenFromHash();

    expect(sessionStorage.getItem(mod.GOOGLE_NONCE_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(mod.GOOGLE_STATE_STORAGE_KEY)).toBeNull();
    expect(replaceStateSpy).toHaveBeenCalledTimes(2);

    // signOutUser also clears any lingering OAuth nonce/state
    await mod.signInWithGoogle();
    expect(sessionStorage.getItem(mod.GOOGLE_NONCE_STORAGE_KEY)).toBeTruthy();
    expect(sessionStorage.getItem(mod.GOOGLE_STATE_STORAGE_KEY)).toBeTruthy();
    await mod.signOutUser();
    expect(sessionStorage.getItem(mod.GOOGLE_NONCE_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(mod.GOOGLE_STATE_STORAGE_KEY)).toBeNull();

    replaceStateSpy.mockRestore();
  });

  it('does not retry signInWithIdToken without nonce when nonced exchange fails', async () => {
    const { mod, auth } = await loadModule(env);
    await mod.signInWithGoogle();
    const state = sessionStorage.getItem(mod.GOOGLE_STATE_STORAGE_KEY)!;
    auth.signInWithIdToken.mockResolvedValueOnce({ error: { message: 'Nonce mismatch' } });
    window.location.hash = `#id_token=google.jwt.token&state=${encodeURIComponent(state)}`;

    await mod.consumeGoogleIdTokenFromHash();

    expect(auth.signInWithIdToken).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed or oversized id_token values in URL hash while scrubbing hash', async () => {
    const { mod, auth } = await loadModule(env);
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});

    await mod.signInWithGoogle();
    let state = sessionStorage.getItem(mod.GOOGLE_STATE_STORAGE_KEY)!;
    window.location.hash = `#id_token=not-a-jwt&state=${encodeURIComponent(state)}`;
    await mod.consumeGoogleIdTokenFromHash();

    await mod.signInWithGoogle();
    state = sessionStorage.getItem(mod.GOOGLE_STATE_STORAGE_KEY)!;
    window.location.hash = `#id_token=hdr.${'a'.repeat(4100)}.sig&state=${encodeURIComponent(state)}`;
    await mod.consumeGoogleIdTokenFromHash();

    expect(auth.signInWithIdToken).not.toHaveBeenCalled();
    expect(replaceStateSpy).toHaveBeenCalledTimes(2);
    replaceStateSpy.mockRestore();
  });

  it('triggers Google (fallback), GitHub, and Microsoft Entra OAuth with correct redirect and scopes', async () => {
    const { mod, auth } = await loadModule({ ...env, googleClientId: '' });

    expect((await mod.signInWithGoogle()).error).toBeNull();
    expect(assignMock).not.toHaveBeenCalled();
    expect(auth.signInWithOAuth).toHaveBeenCalledWith({
      provider: 'google',
      options: { redirectTo: 'https://basicfrench.org' },
    });

    expect((await mod.signInWithGithub()).error).toBeNull();
    expect(auth.signInWithOAuth).toHaveBeenCalledWith({
      provider: 'github',
      options: { redirectTo: 'https://basicfrench.org' },
    });

    expect((await mod.signInWithEntra()).error).toBeNull();
    expect(auth.signInWithOAuth).toHaveBeenCalledWith({
      provider: 'azure',
      options: { redirectTo: 'https://basicfrench.org', scopes: 'email profile openid' },
    });
  });

  it('surfaces OAuth and signOut errors cleanly and resolves getCurrentUser', async () => {
    const auth = makeAuthMock();
    const oauthErr = new Error('provider disabled');
    auth.signInWithOAuth.mockResolvedValue({ error: oauthErr });
    const { mod } = await loadModule({ ...env, googleClientId: '' }, auth);

    expect((await mod.signInWithGoogle()).error).toBe(oauthErr);
    expect((await mod.signInWithEntra()).error).toBe(oauthErr);
    expect((await mod.signInWithGithub()).error).toBe(oauthErr);

    expect(await mod.getCurrentUser()).toEqual({ id: 'u1', email: 'learner@basicfrench.org' });

    expect(await mod.signOutUser()).toEqual({ error: null });
    const signOutErr = new Error('network error');
    auth.signOut.mockResolvedValue({ error: signOutErr });
    expect((await mod.signOutUser()).error).toBe(signOutErr);
  });
});
