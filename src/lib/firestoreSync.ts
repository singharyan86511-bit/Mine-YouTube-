import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import { auth, db } from './firebase.ts';
import type {
  FilterMode,
  LikedVideoSummary,
  SyncedInterests,
  WatchHistoryEntry,
  YouTubeChannel,
  YouTubeVideo,
} from '../types/youtube.ts';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const currentUser = auth.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      tenantId: currentUser?.tenantId,
      providerInfo:
        currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

const VALID_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const VALID_CHANNEL_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_FILTER_MODES = new Set<FilterMode>(['strict', 'standard', 'medium', 'long']);

// Limits match firebase-blueprint.json & firestore.rules verbatim (UTF-8 byte safe for Hindi/multilingual text)
const utf8Encoder = new TextEncoder();

function clampStr(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  let trimmed = value.trim().slice(0, maxLen);
  while (trimmed.length > 0 && utf8Encoder.encode(trimmed).length > maxLen) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

function clampNonEmpty(value: unknown, fallback: string, maxLen: number): string {
  const cleaned = clampStr(value, maxLen);
  return cleaned.length > 0 ? cleaned : clampStr(fallback, maxLen);
}

function clampNum(value: unknown, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.max(min, Math.min(max, num));
}

function sanitizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const t of tags) {
    if (typeof t !== 'string') continue;
    const item = clampStr(t, 64);
    if (!item || seen.has(item.toLowerCase()) || /shorts?/i.test(item)) continue;
    seen.add(item.toLowerCase());
    cleaned.push(item);
    if (cleaned.length >= 10) break;
  }
  return cleaned;
}

// Deterministic safe Firestore doc ID matching ^[a-zA-Z0-9_-]+$
function hashString(input: string): string {
  let h1 = 0xdeadbeef ^ input.length;
  let h2 = 0x41c6ce57 ^ input.length;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
}

function interestDocId(kind: 'search' | 'topic' | 'channel', value: string): string {
  const normalized = value.trim().toLowerCase();
  if (kind === 'channel' && VALID_CHANNEL_ID_RE.test(value.trim())) {
    return `c_${value.trim()}`;
  }
  const prefix = kind === 'search' ? 's' : kind === 'topic' ? 't' : 'c';
  return `${prefix}_${hashString(normalized)}`;
}

// Ensures parent auth session matches target uid before ANY Firestore access
function isActiveOwner(uid: string): boolean {
  const user = auth.currentUser;
  return Boolean(uid && user && user.uid === uid && user.emailVerified);
}

const ensuredProfiles = new Set<string>();
const ensureProfileInflight = new Map<string, Promise<boolean>>();

export function resetEnsuredProfileCache(): void {
  ensuredProfiles.clear();
  ensureProfileInflight.clear();
}

export async function ensureUserProfile(uid: string, filterMode: FilterMode): Promise<boolean> {
  if (!isActiveOwner(uid)) return false;
  if (ensuredProfiles.has(uid)) return true;

  const inflight = ensureProfileInflight.get(uid);
  if (inflight) return inflight;

  const promise = (async () => {
    const path = `users/${uid}`;
    let op: OperationType = OperationType.GET;
    try {
      const ref = doc(db, 'users', uid);
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        op = OperationType.CREATE;
        const safeFilter: FilterMode = VALID_FILTER_MODES.has(filterMode) ? filterMode : 'strict';
        await setDoc(ref, {
          ownerId: uid,
          filterMode: safeFilter,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      ensuredProfiles.add(uid);
      return true;
    } catch (error) {
      handleFirestoreError(error, op, path);
    } finally {
      ensureProfileInflight.delete(uid);
    }
  })();

  ensureProfileInflight.set(uid, promise);
  return promise;
}

export async function syncUserFilterMode(uid: string, filterMode: FilterMode): Promise<void> {
  if (!isActiveOwner(uid)) return;
  const safeFilter: FilterMode = VALID_FILTER_MODES.has(filterMode) ? filterMode : 'strict';
  const path = `users/${uid}`;
  try {
    await ensureUserProfile(uid, safeFilter);
    const ref = doc(db, 'users', uid);
    await updateDoc(ref, {
      filterMode: safeFilter,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function syncWatchHistoryEntry(uid: string, video: YouTubeVideo): Promise<void> {
  if (!isActiveOwner(uid)) return;
  const videoId = video.id?.trim() || '';
  if (!VALID_VIDEO_ID_RE.test(videoId)) return;
  const path = `users/${uid}/history/${videoId}`;

  let op: OperationType = OperationType.GET;
  try {
    await ensureUserProfile(uid, 'strict');
    const ref = doc(db, 'users', uid, 'history', videoId);
    const snap = await getDoc(ref);
    const nowMs = Date.now();
    const watchedAtIso = new Date(nowMs).toISOString();

    const mutableFields = {
      title: clampNonEmpty(video.title, 'Untitled video', 200),
      channelId: clampStr(video.channelId, 64),
      channelTitle: clampStr(video.channelTitle, 120),
      channelAvatar: clampStr(video.channelAvatar, 500),
      thumbnail: clampStr(video.thumbnail, 500),
      durationSeconds: clampNum(video.durationSeconds, 0, 864000),
      durationFormatted: clampStr(video.durationFormatted, 24),
      viewCount: clampNum(video.viewCount, 0, 1e13),
      publishedAt: clampStr(video.publishedAt, 40),
      isLive: Boolean(video.isLive),
      tags: sanitizeTags(video.tags),
      watchedAt: clampNonEmpty(watchedAtIso, new Date().toISOString(), 40),
      watchedAtMs: nowMs,
      updatedAt: serverTimestamp(),
    };

    if (snap.exists()) {
      op = OperationType.UPDATE;
      await updateDoc(ref, mutableFields);
    } else {
      op = OperationType.CREATE;
      await setDoc(ref, {
        ownerId: uid,
        videoId,
        ...mutableFields,
        createdAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, op, path);
  }
}

export async function removeSyncedWatchHistoryEntry(uid: string, videoId: string): Promise<void> {
  if (!isActiveOwner(uid) || !VALID_VIDEO_ID_RE.test(videoId)) return;
  const path = `users/${uid}/history/${videoId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'history', videoId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function clearSyncedWatchHistory(uid: string): Promise<void> {
  if (!isActiveOwner(uid)) return;
  const path = `users/${uid}/history`;
  try {
    const q = query(collection(db, 'users', uid, 'history'), where('ownerId', '==', uid), limit(100));
    const snap = await getDocs(q);
    if (snap.empty) return;
    const batch = writeBatch(db);
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function syncInterestEntry(
  uid: string,
  kind: 'search' | 'topic' | 'channel',
  rawValue: string,
  rawLabel = '',
  countDelta = 1
): Promise<void> {
  if (!isActiveOwner(uid)) return;
  const value = clampStr(kind === 'channel' ? rawValue : rawValue.toLowerCase(), 120);
  if (value.length < (kind === 'channel' ? 1 : 2)) return;
  if (kind === 'channel' && !VALID_CHANNEL_ID_RE.test(rawValue.trim())) return;

  const docId = interestDocId(kind, value);
  const path = `users/${uid}/interests/${docId}`;

  let op: OperationType = OperationType.GET;
  try {
    await ensureUserProfile(uid, 'strict');
    const ref = doc(db, 'users', uid, 'interests', docId);
    const snap = await getDoc(ref);
    const nowMs = Date.now();
    const label = clampStr(rawLabel || rawValue, 120);

    if (snap.exists()) {
      op = OperationType.UPDATE;
      const existing = snap.data() as { count?: number; label?: string };
      const nextCount = clampNum((existing.count || 0) + countDelta, 1, 100000);
      await updateDoc(ref, {
        label: label || clampStr(existing.label, 120),
        count: nextCount,
        updatedAtMs: nowMs,
        updatedAt: serverTimestamp(),
      });
    } else {
      op = OperationType.CREATE;
      await setDoc(ref, {
        ownerId: uid,
        kind,
        value,
        label,
        count: clampNum(countDelta, 1, 100000),
        updatedAtMs: nowMs,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, op, path);
  }
}

export async function syncLikedVideos(uid: string, videos: YouTubeVideo[]): Promise<void> {
  if (!isActiveOwner(uid) || videos.length === 0) return;
  const path = `users/${uid}/liked`;
  try {
    await ensureUserProfile(uid, 'strict');
    const existingSnap = await getDocs(
      query(collection(db, 'users', uid, 'liked'), where('ownerId', '==', uid), limit(50))
    );
    const existingIds = new Set(existingSnap.docs.map((d) => d.id));
    const candidates = videos.filter((v) => VALID_VIDEO_ID_RE.test(v.id)).slice(0, 25);
    const nowMs = Date.now();

    // Only write new or refreshed entries in a single batch to keep quota usage minimal
    const batch = writeBatch(db);
    let ops = 0;

    for (let i = 0; i < candidates.length; i++) {
      const v = candidates[i];
      const ref = doc(db, 'users', uid, 'liked', v.id);
      const mutableFields = {
        title: clampNonEmpty(v.title, 'Liked video', 200),
        channelId: clampStr(v.channelId, 64),
        channelTitle: clampStr(v.channelTitle, 120),
        thumbnail: clampStr(v.thumbnail, 500),
        durationSeconds: clampNum(v.durationSeconds, 0, 864000),
        tags: sanitizeTags(v.tags),
        likedAtMs: nowMs - i * 1000,
        updatedAt: serverTimestamp(),
      };

      if (existingIds.has(v.id)) {
        // Skip unchanged liked videos to save daily write units
        continue;
      } else {
        batch.set(ref, {
          ownerId: uid,
          videoId: v.id,
          ...mutableFields,
          createdAt: serverTimestamp(),
        });
        ops += 1;
      }
    }

    if (ops > 0) {
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function syncSubscriptionsList(uid: string, channels: YouTubeChannel[]): Promise<void> {
  if (!isActiveOwner(uid) || channels.length === 0) return;
  const path = `users/${uid}/subscriptions`;
  try {
    await ensureUserProfile(uid, 'strict');
    const existingSnap = await getDocs(
      query(collection(db, 'users', uid, 'subscriptions'), where('ownerId', '==', uid), limit(100))
    );
    const existingMap = new Map<string, { title?: string; thumbnail?: string }>();
    for (const d of existingSnap.docs) {
      existingMap.set(d.id, d.data() as { title?: string; thumbnail?: string });
    }

    const candidates = channels.filter((c) => VALID_CHANNEL_ID_RE.test(c.id)).slice(0, 40);
    const nowMs = Date.now();
    const batch = writeBatch(db);
    let ops = 0;

    for (const ch of candidates) {
      const title = clampNonEmpty(ch.title, 'Channel', 120);
      const thumbnail = clampStr(ch.thumbnail, 500);
      const existing = existingMap.get(ch.id);

      if (existing && existing.title === title && existing.thumbnail === thumbnail) {
        continue;
      }

      const ref = doc(db, 'users', uid, 'subscriptions', ch.id);
      const mutableFields = {
        title,
        description: clampStr(ch.description, 500),
        thumbnail,
        customUrl: clampStr(ch.customUrl, 120),
        syncedAtMs: nowMs,
        updatedAt: serverTimestamp(),
      };

      if (existing) {
        batch.update(ref, mutableFields);
      } else {
        batch.set(ref, {
          ownerId: uid,
          channelId: ch.id,
          ...mutableFields,
          createdAt: serverTimestamp(),
        });
      }
      ops += 1;
    }

    if (ops > 0) {
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

// --- Real-Time Cross-Device Listeners ---

export function subscribeUserProfile(
  uid: string,
  onFilterMode: (filterMode: FilterMode) => void,
  onError?: (err: unknown) => void
): Unsubscribe {
  if (!isActiveOwner(uid)) return () => {};
  const path = `users/${uid}`;
  return onSnapshot(
    doc(db, 'users', uid),
    (snap) => {
      if (!snap.exists()) return;
      const mode = snap.data()?.filterMode as FilterMode | undefined;
      if (mode && VALID_FILTER_MODES.has(mode)) {
        onFilterMode(mode);
      }
    },
    (error) => {
      if (onError) onError(error);
      try {
        handleFirestoreError(error, OperationType.GET, path);
      } catch {
        // Error already logged with structured context
      }
    }
  );
}

export function subscribeWatchHistory(
  uid: string,
  onData: (entries: WatchHistoryEntry[]) => void,
  onError?: (err: unknown) => void
): Unsubscribe {
  if (!isActiveOwner(uid)) return () => {};
  const path = `users/${uid}/history`;
  const q = query(collection(db, 'users', uid, 'history'), where('ownerId', '==', uid), limit(60));
  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs
        .map((d) => {
          const data = d.data();
          const video: YouTubeVideo = {
            id: String(data.videoId || d.id),
            title: String(data.title || 'Untitled video'),
            description: '',
            channelId: String(data.channelId || ''),
            channelTitle: String(data.channelTitle || ''),
            channelAvatar: typeof data.channelAvatar === 'string' && data.channelAvatar ? data.channelAvatar : undefined,
            publishedAt: String(data.publishedAt || ''),
            thumbnail: String(data.thumbnail || ''),
            durationSeconds: Number(data.durationSeconds || 0),
            durationFormatted: String(data.durationFormatted || ''),
            viewCount: Number(data.viewCount || 0),
            isLive: Boolean(data.isLive),
            tags: Array.isArray(data.tags) ? data.tags.filter((t): t is string => typeof t === 'string') : [],
          };
          return {
            watchedAtMs: Number(data.watchedAtMs || 0),
            entry: {
              video,
              watchedAt: String(data.watchedAt || new Date().toISOString()),
            } as WatchHistoryEntry,
          };
        })
        .sort((a, b) => b.watchedAtMs - a.watchedAtMs)
        .map((item) => item.entry);
      onData(items);
    },
    (error) => {
      if (onError) onError(error);
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch {
        // Error already logged with structured context
      }
    }
  );
}

export function subscribeInterests(
  uid: string,
  onData: (interests: SyncedInterests) => void,
  onError?: (err: unknown) => void
): Unsubscribe {
  if (!isActiveOwner(uid)) return () => {};
  const path = `users/${uid}/interests`;
  const q = query(collection(db, 'users', uid, 'interests'), where('ownerId', '==', uid), limit(80));
  return onSnapshot(
    q,
    (snap) => {
      const searches: SyncedInterests['searches'] = [];
      const channels: SyncedInterests['channels'] = {};
      const topics: SyncedInterests['topics'] = {};

      for (const d of snap.docs) {
        const data = d.data();
        const kind = data.kind;
        const value = String(data.value || '').trim();
        const label = String(data.label || value).trim();
        const count = Number(data.count || 1);
        const updatedAt = Number(data.updatedAtMs || 0);
        if (!value) continue;

        if (kind === 'search') {
          searches.push({ term: label || value, count, updatedAt });
        } else if (kind === 'channel') {
          channels[value] = { title: label, count, updatedAt };
        } else if (kind === 'topic') {
          topics[value] = { count, updatedAt };
        }
      }

      searches.sort((a, b) => b.updatedAt - a.updatedAt);
      onData({ searches: searches.slice(0, 20), channels, topics });
    },
    (error) => {
      if (onError) onError(error);
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch {
        // Error already logged with structured context
      }
    }
  );
}

export function subscribeLikedVideos(
  uid: string,
  onData: (liked: LikedVideoSummary[]) => void,
  onError?: (err: unknown) => void
): Unsubscribe {
  if (!isActiveOwner(uid)) return () => {};
  const path = `users/${uid}/liked`;
  const q = query(collection(db, 'users', uid, 'liked'), where('ownerId', '==', uid), limit(30));
  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs
        .map((d) => {
          const data = d.data();
          return {
            id: String(data.videoId || d.id),
            title: String(data.title || ''),
            channelId: String(data.channelId || ''),
            channelTitle: String(data.channelTitle || ''),
            thumbnail: String(data.thumbnail || ''),
            durationSeconds: Number(data.durationSeconds || 0),
            tags: Array.isArray(data.tags) ? data.tags.filter((t): t is string => typeof t === 'string') : [],
            likedAtMs: Number(data.likedAtMs || 0),
          } as LikedVideoSummary;
        })
        .sort((a, b) => b.likedAtMs - a.likedAtMs);
      onData(items);
    },
    (error) => {
      if (onError) onError(error);
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch {
        // Error already logged with structured context
      }
    }
  );
}

export function subscribeSubscriptions(
  uid: string,
  onData: (channels: YouTubeChannel[]) => void,
  onError?: (err: unknown) => void
): Unsubscribe {
  if (!isActiveOwner(uid)) return () => {};
  const path = `users/${uid}/subscriptions`;
  const q = query(
    collection(db, 'users', uid, 'subscriptions'),
    where('ownerId', '==', uid),
    limit(50)
  );
  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs
        .map((d) => {
          const data = d.data();
          return {
            id: String(data.channelId || d.id),
            title: String(data.title || 'Channel'),
            description: String(data.description || ''),
            thumbnail: String(data.thumbnail || ''),
            customUrl: typeof data.customUrl === 'string' && data.customUrl ? data.customUrl : undefined,
          } as YouTubeChannel;
        })
        .sort((a, b) => a.title.localeCompare(b.title));
      onData(items);
    },
    (error) => {
      if (onError) onError(error);
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch {
        // Error already logged with structured context
      }
    }
  );
}
