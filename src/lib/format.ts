import type {
  FilterMode,
  InterestSignals,
  LikedVideoSummary,
  SyncedInterests,
  WatchHistoryEntry,
  YouTubeChannel,
  YouTubeVideo,
} from '../types/youtube.ts';

export function formatViewCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return 'No views';
  if (count >= 1_000_000_000) return `${(count / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B views`;
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M views`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, '')}K views`;
  return `${count.toLocaleString()} views`;
}

export function formatCompactNumber(count?: number): string {
  if (count === undefined || !Number.isFinite(count)) return '';
  if (count >= 1_000_000_000) return `${(count / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return count.toLocaleString();
}

export function formatRelativeTime(isoDate: string): string {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '';
  const diffSeconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSeconds < 60) return 'Just now';
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  const diffWeeks = Math.floor(diffDays / 7);
  if (diffWeeks < 5) return `${diffWeeks}w ago`;
  const diffMonths = Math.floor(diffDays / 30);
  if (diffMonths < 12) return `${diffMonths}mo ago`;
  const diffYears = Math.floor(diffDays / 365);
  return `${diffYears}y ago`;
}

export function formatFullDate(isoDate: string): string {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function getInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'Y';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

export function safeExternalUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export interface DescriptionSegment {
  type: 'text' | 'link';
  value: string;
  href?: string;
}

// Safely splits plain description text into text and validated http/https links
export function parseDescriptionSegments(text: string): DescriptionSegment[] {
  const urlPattern = /(https?:\/\/[^\s<>"')]+)/g;
  const segments: DescriptionSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null = urlPattern.exec(text);

  while (match !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, match.index) });
    }
    const safeHref = safeExternalUrl(match[1]);
    if (safeHref) {
      segments.push({ type: 'link', value: match[1], href: safeHref });
    } else {
      segments.push({ type: 'text', value: match[1] });
    }
    lastIndex = match.index + match[1].length;
    match = urlPattern.exec(text);
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return segments;
}

const HISTORY_PREFIX = 'ytws_history_v1_';
const MAX_HISTORY_ITEMS = 120;

export function loadWatchHistory(uid: string): WatchHistoryEntry[] {
  try {
    const raw = window.localStorage.getItem(`${HISTORY_PREFIX}${uid}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is WatchHistoryEntry =>
        Boolean(entry && typeof entry === 'object' && 'video' in entry && 'watchedAt' in entry)
    );
  } catch {
    return [];
  }
}

export function saveWatchHistoryEntry(uid: string, video: YouTubeVideo): WatchHistoryEntry[] {
  const existing = loadWatchHistory(uid).filter((e) => e.video.id !== video.id);
  const next: WatchHistoryEntry[] = [
    { video, watchedAt: new Date().toISOString() },
    ...existing,
  ].slice(0, MAX_HISTORY_ITEMS);
  try {
    window.localStorage.setItem(`${HISTORY_PREFIX}${uid}`, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
  return next;
}

export function removeWatchHistoryEntry(uid: string, videoId: string): WatchHistoryEntry[] {
  const next = loadWatchHistory(uid).filter((e) => e.video.id !== videoId);
  try {
    window.localStorage.setItem(`${HISTORY_PREFIX}${uid}`, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  return next;
}

export function clearWatchHistory(uid: string): void {
  try {
    window.localStorage.removeItem(`${HISTORY_PREFIX}${uid}`);
  } catch {
    // Ignore storage errors
  }
}

const FILTER_PREF_KEY = 'ytws_filter_mode';

export function loadFilterMode(): FilterMode {
  try {
    const value = window.localStorage.getItem(FILTER_PREF_KEY);
    if (value === 'strict' || value === 'standard' || value === 'medium' || value === 'long') {
      return value;
    }
  } catch {
    // Ignore
  }
  return 'strict';
}

export function saveFilterMode(mode: FilterMode): void {
  try {
    window.localStorage.setItem(FILTER_PREF_KEY, mode);
  } catch {
    // Ignore
  }
}

const THEME_PREF_KEY = 'ytws_theme';

export function loadTheme(): 'dark' | 'light' {
  try {
    const val = window.localStorage.getItem(THEME_PREF_KEY);
    if (val === 'light' || val === 'dark') return val;
  } catch {
    // Ignore
  }
  return 'dark';
}

export function saveTheme(theme: 'dark' | 'light'): void {
  try {
    window.localStorage.setItem(THEME_PREF_KEY, theme);
  } catch {
    // Ignore
  }
}

const SESSION_CACHE_PREFIX = 'ytws_cache_v1_';

export function saveSessionCache<T>(uid: string, key: string, data: T): void {
  if (!uid) return;
  try {
    window.localStorage.setItem(
      `${SESSION_CACHE_PREFIX}${uid}_${key}`,
      JSON.stringify({ savedAt: Date.now(), data })
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function loadSessionCache<T>(uid: string, key: string): T | null {
  if (!uid) return null;
  try {
    const raw = window.localStorage.getItem(`${SESSION_CACHE_PREFIX}${uid}_${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { savedAt?: number; data?: T };
    if (!parsed || typeof parsed !== 'object' || !('data' in parsed)) return null;
    return parsed.data as T;
  } catch {
    return null;
  }
}

export function clearUserSessionCaches(uid: string): void {
  if (!uid) return;
  try {
    const prefix = `${SESSION_CACHE_PREFIX}${uid}_`;
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(prefix)) toRemove.push(k);
    }
    for (const k of toRemove) {
      window.localStorage.removeItem(k);
    }
  } catch {
    // Ignore
  }
}

const GUEST_SESSION_KEY = 'ytws_guest_session_id';
const INTERESTS_PREFIX = 'ytws_interests_v1_';
const MAX_SAVED_SEARCHES = 20;
const MAX_SAVED_CHANNELS = 24;
const MAX_SAVED_TOPICS = 32;

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'about', 'what', 'when',
  'where', 'which', 'how', 'why', 'who', 'will', 'into', 'over', 'after', 'before', 'just',
  'like', 'more', 'most', 'only', 'very', 'also', 'than', 'then', 'have', 'has', 'had',
  'are', 'was', 'were', 'been', 'being', 'you', 'our', 'their', 'they', 'them', 'his',
  'her', 'its', 'but', 'not', 'out', 'all', 'any', 'can', 'new', 'now', 'one', 'two',
  'video', 'videos', 'official', 'full', 'part', 'episode', 'ep', 'live', 'stream', 'hd',
  '4k', '2024', '2025', '2026', 'best', 'top', 'made', 'make', 'making', 'gets', 'got',
]);

interface StoredInterestProfile {
  searches: Array<{ term: string; count: number; updatedAt: number }>;
  channels: Record<string, { title: string; count: number; updatedAt: number }>;
  topics: Record<string, { count: number; updatedAt: number }>;
}

function emptyInterestProfile(): StoredInterestProfile {
  return { searches: [], channels: {}, topics: {} };
}

export function getOrCreateGuestSessionId(): string {
  try {
    const existing = window.localStorage.getItem(GUEST_SESSION_KEY);
    if (existing && /^guest_[a-zA-Z0-9-]{8,64}$/.test(existing)) {
      return existing;
    }
    const randomPart =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    const nextId = `guest_${randomPart}`;
    window.localStorage.setItem(GUEST_SESSION_KEY, nextId);
    return nextId;
  } catch {
    return `guest_${Date.now().toString(36)}`;
  }
}

export function extractRealKeywords(title: string, tags: string[] = []): string[] {
  const candidates: string[] = [];

  for (const tag of tags.slice(0, 8)) {
    const cleaned = tag.replace(/[#]+/g, '').trim().toLowerCase();
    if (cleaned.length >= 3 && cleaned.length <= 28 && !STOP_WORDS.has(cleaned) && !/shorts?/i.test(cleaned)) {
      candidates.push(cleaned);
    }
  }

  const words = title
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && w.length <= 22 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));

  for (const w of words.slice(0, 6)) {
    candidates.push(w);
  }

  return Array.from(new Set(candidates)).slice(0, 8);
}

export function loadInterestProfile(profileId: string): StoredInterestProfile {
  if (!profileId) return emptyInterestProfile();
  try {
    const raw = window.localStorage.getItem(`${INTERESTS_PREFIX}${profileId}`);
    if (!raw) return emptyInterestProfile();
    const parsed = JSON.parse(raw) as Partial<StoredInterestProfile>;
    return {
      searches: Array.isArray(parsed?.searches) ? parsed.searches : [],
      channels: parsed?.channels && typeof parsed.channels === 'object' ? parsed.channels : {},
      topics: parsed?.topics && typeof parsed.topics === 'object' ? parsed.topics : {},
    };
  } catch {
    return emptyInterestProfile();
  }
}

function saveInterestProfile(profileId: string, profile: StoredInterestProfile): void {
  if (!profileId) return;
  try {
    window.localStorage.setItem(`${INTERESTS_PREFIX}${profileId}`, JSON.stringify(profile));
  } catch {
    // Ignore storage quota errors
  }
}

function pruneMap<T extends { count: number; updatedAt: number }>(
  map: Record<string, T>,
  maxEntries: number
): Record<string, T> {
  const entries = Object.entries(map)
    .sort((a, b) => b[1].count * 10 + b[1].updatedAt / 1e12 - (a[1].count * 10 + a[1].updatedAt / 1e12))
    .slice(0, maxEntries);
  return Object.fromEntries(entries);
}

export function recordSearchInterest(profileId: string, query: string): void {
  const term = query.trim().slice(0, 80);
  if (!profileId || term.length < 2) return;
  const profile = loadInterestProfile(profileId);
  const now = Date.now();
  const lower = term.toLowerCase();
  const existing = profile.searches.find((s) => s.term.toLowerCase() === lower);

  if (existing) {
    existing.term = term;
    existing.count += 1;
    existing.updatedAt = now;
  } else {
    profile.searches.unshift({ term, count: 1, updatedAt: now });
  }

  profile.searches = profile.searches
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_SAVED_SEARCHES);

  for (const kw of extractRealKeywords(term)) {
    const prev = profile.topics[kw];
    profile.topics[kw] = { count: (prev?.count || 0) + 1, updatedAt: now };
  }
  profile.topics = pruneMap(profile.topics, MAX_SAVED_TOPICS);

  saveInterestProfile(profileId, profile);
}

export function recordChannelInterest(profileId: string, channelId: string, title = ''): void {
  if (!profileId || !/^UC[a-zA-Z0-9_-]{20,26}$/.test(channelId)) return;
  const profile = loadInterestProfile(profileId);
  const now = Date.now();
  const prev = profile.channels[channelId];
  profile.channels[channelId] = {
    title: title.slice(0, 80) || prev?.title || '',
    count: (prev?.count || 0) + 1,
    updatedAt: now,
  };
  profile.channels = pruneMap(profile.channels, MAX_SAVED_CHANNELS);
  saveInterestProfile(profileId, profile);
}

export function recordVideoInterest(profileId: string, video: YouTubeVideo): void {
  if (!profileId || !video?.id) return;
  const profile = loadInterestProfile(profileId);
  const now = Date.now();

  if (video.channelId && /^UC[a-zA-Z0-9_-]{20,26}$/.test(video.channelId)) {
    const prev = profile.channels[video.channelId];
    profile.channels[video.channelId] = {
      title: video.channelTitle.slice(0, 80) || prev?.title || '',
      count: (prev?.count || 0) + 2,
      updatedAt: now,
    };
    profile.channels = pruneMap(profile.channels, MAX_SAVED_CHANNELS);
  }

  for (const kw of extractRealKeywords(video.title || '', video.tags || [])) {
    const prev = profile.topics[kw];
    profile.topics[kw] = { count: (prev?.count || 0) + 1, updatedAt: now };
  }
  profile.topics = pruneMap(profile.topics, MAX_SAVED_TOPICS);

  saveInterestProfile(profileId, profile);
}

export function buildInterestSignals(
  profileId: string,
  history: WatchHistoryEntry[],
  excludeIds: string[] = [],
  syncedOverrides?: {
    interests?: SyncedInterests | null;
    liked?: LikedVideoSummary[];
    subscriptions?: YouTubeChannel[];
  }
): InterestSignals {
  const profile = syncedOverrides?.interests ?? loadInterestProfile(profileId);
  const liked = syncedOverrides?.liked ?? [];
  const subscriptions = syncedOverrides?.subscriptions ?? [];

  const channelScore = new Map<string, number>();
  for (const [id, meta] of Object.entries(profile.channels)) {
    channelScore.set(id, (channelScore.get(id) || 0) + meta.count * 2);
  }
  for (const lv of liked.slice(0, 25)) {
    if (lv.channelId && /^UC[a-zA-Z0-9_-]{20,26}$/.test(lv.channelId)) {
      channelScore.set(lv.channelId, (channelScore.get(lv.channelId) || 0) + 3);
    }
  }
  for (const entry of history.slice(0, 25)) {
    const chId = entry.video.channelId;
    if (chId && /^UC[a-zA-Z0-9_-]{20,26}$/.test(chId)) {
      channelScore.set(chId, (channelScore.get(chId) || 0) + 1);
    }
  }

  const channelIds = Array.from(channelScore.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id)
    .slice(0, 8);

  const queries = [...profile.searches]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((s) => s.term)
    .slice(0, 8);

  const topicScore = new Map<string, number>();
  for (const [term, meta] of Object.entries(profile.topics)) {
    topicScore.set(term, (topicScore.get(term) || 0) + meta.count);
  }
  for (const lv of liked.slice(0, 15)) {
    for (const kw of extractRealKeywords(lv.title || '', lv.tags || [])) {
      topicScore.set(kw, (topicScore.get(kw) || 0) + 2);
    }
  }
  for (const entry of history.slice(0, 15)) {
    for (const kw of extractRealKeywords(entry.video.title || '', entry.video.tags || [])) {
      topicScore.set(kw, (topicScore.get(kw) || 0) + 1);
    }
  }

  const tags = Array.from(topicScore.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([t]) => t)
    .slice(0, 12);

  const watchedIds = history
    .map((e) => e.video.id)
    .filter((id) => /^[a-zA-Z0-9_-]{11}$/.test(id))
    .slice(0, 40);

  const cleanExcludeIds = Array.from(
    new Set(excludeIds.filter((id) => /^[a-zA-Z0-9_-]{11}$/.test(id)))
  ).slice(0, 40);

  const likedChannelIds = Array.from(
    new Set(liked.map((lv) => lv.channelId).filter((id) => /^UC[a-zA-Z0-9_-]{20,26}$/.test(id)))
  ).slice(0, 12);

  const subscribedChannelIds = Array.from(
    new Set(subscriptions.map((s) => s.id).filter((id) => /^UC[a-zA-Z0-9_-]{20,26}$/.test(id)))
  ).slice(0, 16);

  return {
    queries,
    channelIds,
    tags,
    watchedIds,
    excludeIds: cleanExcludeIds,
    likedChannelIds: likedChannelIds.length > 0 ? likedChannelIds : undefined,
    subscribedChannelIds: subscribedChannelIds.length > 0 ? subscribedChannelIds : undefined,
  };
}

export function clearInterestProfile(profileId: string): void {
  if (!profileId) return;
  try {
    window.localStorage.removeItem(`${INTERESTS_PREFIX}${profileId}`);
  } catch {
    // Ignore
  }
}

