import { initializeApp } from 'firebase/app';
import {
  getAuth,
  signInWithPopup,
  reauthenticateWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);

// Keep the Firebase user session remembered across reloads & PWA reopens
void setPersistence(auth, browserLocalPersistence).catch(() => {
  // Fallback silently if browser blocks IndexedDB persistence
});

// Minimal read-only scope required for reading YouTube subscriptions and searching videos
export const YOUTUBE_SCOPES = ['https://www.googleapis.com/auth/youtube.readonly'];

function buildGoogleProvider(options?: { loginHint?: string; forceAccountPicker?: boolean }) {
  const provider = new GoogleAuthProvider();
  for (const scope of YOUTUBE_SCOPES) {
    provider.addScope(scope);
  }
  const params: Record<string, string> = {};
  if (options?.loginHint) {
    params.login_hint = options.loginHint;
  }
  if (options?.forceAccountPicker) {
    params.prompt = 'select_account';
  }
  if (Object.keys(params).length > 0) {
    provider.setCustomParameters(params);
  }
  return provider;
}

let isSigningIn = false;
// Access token is cached strictly in memory (never written to localStorage or sessionStorage)
let cachedAccessToken: string | null = null;
let tokenExpiresAt = 0;
const TOKEN_LIFETIME_MS = 55 * 60 * 1000;

export function hasValidCachedToken(): boolean {
  return Boolean(cachedAccessToken && Date.now() < tokenExpiresAt);
}

export function initAuth(
  onAuthSuccess: (user: User, token: string) => void,
  onNeedsReconnect: (user: User) => void,
  onSignedOut: () => void
): () => void {
  return onAuthStateChanged(auth, (user: User | null) => {
    if (user) {
      if (cachedAccessToken && Date.now() < tokenExpiresAt) {
        onAuthSuccess(user, cachedAccessToken);
      } else if (!isSigningIn) {
        // User is still signed into Firebase; only the in-memory YouTube token needs a quick refresh
        cachedAccessToken = null;
        tokenExpiresAt = 0;
        onNeedsReconnect(user);
      }
    } else {
      cachedAccessToken = null;
      tokenExpiresAt = 0;
      onSignedOut();
    }
  });
}

export async function googleSignIn(options?: {
  loginHint?: string;
  forceAccountPicker?: boolean;
}): Promise<{ user: User; accessToken: string }> {
  try {
    isSigningIn = true;
    const currentUser = auth.currentUser;
    const useReconnect = Boolean(
      currentUser && options?.loginHint && !options?.forceAccountPicker
    );
    const provider = buildGoogleProvider({
      loginHint: options?.loginHint ?? currentUser?.email ?? undefined,
      forceAccountPicker: options?.forceAccountPicker ?? (!currentUser && !options?.loginHint),
    });

    const result =
      useReconnect && currentUser
        ? await reauthenticateWithPopup(currentUser, provider)
        : await signInWithPopup(auth, provider);

    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Could not obtain a YouTube access token from Google Sign-In.');
    }
    cachedAccessToken = credential.accessToken;
    tokenExpiresAt = Date.now() + TOKEN_LIFETIME_MS;
    return { user: result.user, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
}

export function getAccessToken(): string | null {
  if (!hasValidCachedToken()) {
    cachedAccessToken = null;
    tokenExpiresAt = 0;
    return null;
  }
  return cachedAccessToken;
}

export function clearCachedToken(): void {
  cachedAccessToken = null;
  tokenExpiresAt = 0;
}

export async function logout(): Promise<void> {
  cachedAccessToken = null;
  tokenExpiresAt = 0;
  await auth.signOut();
}
