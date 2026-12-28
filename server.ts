import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import dotenv from 'dotenv';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';
const PORT = Number(process.env.PORT || 3000);
const CACHE_TTL_MS = 2 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;

type FilterMode = 'strict' | 'standard' | 'medium' | 'long';

const FILTER_MIN_SECONDS: Record<FilterMode, number> = {
  strict: 181,
  standard: 61,
  medium: 240,
  long: 900,
};

const CATEGORY_TO_YOUTUBE_ID: Record<string, string> = {
  tech: '28',
  education: '27',
  music: '10',
  gaming: '20',
  film: '1',
  news: '25',
  entertainment: '24',
  sports: '17',
};

const SHORTS_REGEX = /(?:^|[\s|/\\([{-])#?(?:shorts|ytshorts|youtubeshorts|shortsfeed)\b|\/shorts\//i;
const SINGLE_SHORT_TAG_REGEX = /(?:^|[\s|/\\([{-])#short\b/i;
const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
const CHANNEL_ID_REGEX = /^UC[a-zA-Z0-9_-]{20,26}$/;
const SAFE_PAGE_TOKEN_REGEX = /^[a-zA-Z0-9_-]{1,120}$/;

interface CacheEntry {
  expiresAt: number;
  data: unknown;
}

const responseCache = new Map<string, CacheEntry>();

function getCache(key: string): unknown | null {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCache(key: string, data: unknown, ttlMs = CACHE_TTL_MS): void {
  if (responseCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey) responseCache.delete(oldestKey);
  }
  responseCache.set(key, { expiresAt: Date.now() + ttlMs, data });
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+([^\s]+)$/);
  return match ? match[1] : null;
}

function parseFilterMode(raw: unknown): FilterMode {
  if (raw === 'standard' || raw === 'medium' || raw === 'long' || raw === 'strict') {
    return raw;
  }
  return 'strict';
}

function sanitizePageToken(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!SAFE_PAGE_TOKEN_REGEX.test(trimmed)) return undefined;
  return trimmed;
}

export function parseIsoDuration(iso: string | undefined): number {
  if (!iso || typeof iso !== 'string') return 0;
  const match = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!match) return 0;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  return hours * 3600 + minutes * 60 + seconds;
}

export function formatDuration(totalSeconds: number, isLive: boolean): string {
  if (isLive) return 'LIVE';
  if (totalSeconds <= 0) return '0:00';
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const paddedSec = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${paddedSec}`;
  }
  return `${minutes}:${paddedSec}`;
}

interface RawYouTubeThumbnailSet {
  maxres?: { url?: string };
  standard?: { url?: string };
  high?: { url?: string };
  medium?: { url?: string };
  default?: { url?: string };
}

interface RawYouTubeVideoItem {
  id: string;
  snippet?: {
    title?: string;
    description?: string;
    channelId?: string;
    channelTitle?: string;
    publishedAt?: string;
    liveBroadcastContent?: string;
    tags?: string[];
    thumbnails?: RawYouTubeThumbnailSet;
  };
  contentDetails?: {
    duration?: string;
  };
  statistics?: {
    viewCount?: string;
    likeCount?: string;
    commentCount?: string;
  };
}

interface FormattedVideo {
  id: string;
  title: string;
  description: string;
  channelId: string;
  channelTitle: string;
  channelAvatar?: string;
  publishedAt: string;
  thumbnail: string;
  durationSeconds: number;
  durationFormatted: string;
  viewCount: number;
  likeCount?: number;
  commentCount?: number;
  isLive: boolean;
  tags: string[];
}

interface FormattedChannel {
  id: string;
  title: string;
  description: string;
  thumbnail: string;
  subscriberCount?: number;
  videoCount?: number;
  customUrl?: string;
  publishedAt?: string;
  uploadsPlaylistId?: string;
}

function pickBestThumbnail(thumbs?: RawYouTubeThumbnailSet): string {
  if (!thumbs) return '';
  return (
    thumbs.high?.url ||
    thumbs.standard?.url ||
    thumbs.maxres?.url ||
    thumbs.medium?.url ||
    thumbs.default?.url ||
    ''
  );
}

function pickBestAvatar(thumbs?: RawYouTubeThumbnailSet): string {
  if (!thumbs) return '';
  return thumbs.medium?.url || thumbs.high?.url || thumbs.default?.url || '';
}

function isShortVideo(item: RawYouTubeVideoItem, minDurationSeconds: number): boolean {
  const snippet = item.snippet;
  if (!snippet) return true;

  const isLive = snippet.liveBroadcastContent === 'live';
  const durationSeconds = parseIsoDuration(item.contentDetails?.duration);

  // Exclude upcoming/premiere placeholders without playable duration
  if (snippet.liveBroadcastContent === 'upcoming' && durationSeconds === 0) {
    return true;
  }

  // Always exclude explicit Shorts hashtags in title, description, or tags
  const title = snippet.title || '';
  const description = snippet.description || '';
  const tags = Array.isArray(snippet.tags) ? snippet.tags : [];

  if (
    SHORTS_REGEX.test(title) ||
    SINGLE_SHORT_TAG_REGEX.test(title) ||
    SHORTS_REGEX.test(description) ||
    tags.some((t) => /^(?:shorts?|ytshorts|youtubeshorts)$/i.test(t.trim()))
  ) {
    return true;
  }

  // Live streams are long-form broadcasts and have PT0S duration
  if (isLive) {
    return false;
  }

  // Exclude by exact parsed ISO duration threshold (strict default > 180s)
  if (durationSeconds < minDurationSeconds) {
    return true;
  }

  return false;
}

function formatVideoItem(item: RawYouTubeVideoItem, avatarMap?: Map<string, string>): FormattedVideo {
  const snippet = item.snippet || {};
  const isLive = snippet.liveBroadcastContent === 'live';
  const durationSeconds = parseIsoDuration(item.contentDetails?.duration);
  const channelId = snippet.channelId || '';

  return {
    id: item.id,
    title: snippet.title || 'Untitled video',
    description: snippet.description || '',
    channelId,
    channelTitle: snippet.channelTitle || 'Unknown channel',
    channelAvatar: avatarMap?.get(channelId),
    publishedAt: snippet.publishedAt || '',
    thumbnail: pickBestThumbnail(snippet.thumbnails),
    durationSeconds,
    durationFormatted: formatDuration(durationSeconds, isLive),
    viewCount: Number(item.statistics?.viewCount || 0),
    likeCount: item.statistics?.likeCount ? Number(item.statistics.likeCount) : undefined,
    commentCount: item.statistics?.commentCount ? Number(item.statistics.commentCount) : undefined,
    isLive,
    tags: Array.isArray(snippet.tags) ? snippet.tags.slice(0, 12) : [],
  };
}

class YouTubeApiError extends Error {
  status: number;
  reason: string;

  constructor(message: string, status: number, reason = 'api_error') {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

function getPublicApiKey(): string {
  const raw = process.env.YOUTUBE_API_KEY || '';
  return raw.trim().replace(/^["']|["']$/g, '').trim();
}

async function ytFetch<T>(
  endpointPath: string,
  params: Record<string, string | undefined>,
  accessToken: string | null,
  allowApiKeyFallback = false
): Promise<T> {
  const apiKey = allowApiKeyFallback ? getPublicApiKey() : '';
  const url = new URL(`${YOUTUBE_API_BASE}/${endpointPath}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') {
      url.searchParams.set(k, v);
    }
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  } else if (apiKey) {
    url.searchParams.set('key', apiKey);
  } else {
    throw new YouTubeApiError('Authentication required.', 401, 'unauthorized');
  }

  const res = await fetch(url.toString(), { headers });
  if (!res.ok) {
    let message = `YouTube API request failed (${res.status}).`;
    let reason = 'api_error';
    try {
      const body = (await res.json()) as {
        error?: {
          message?: string;
          errors?: Array<{ reason?: string }>;
          details?: Array<{ reason?: string }>;
        };
      };
      if (body?.error?.message) {
        message = body.error.message;
      }
      if (body?.error?.errors?.[0]?.reason) {
        reason = body.error.errors[0].reason;
      }
      const hasDisabledDetail = body?.error?.details?.some(
        (d) => d.reason === 'SERVICE_DISABLED'
      );
      const hasReferrerBlock =
        body?.error?.details?.some((d) => d.reason === 'API_KEY_HTTP_REFERRER_BLOCKED') ||
        /requests from referer.*blocked|http referrer/i.test(message);

      if (
        hasDisabledDetail ||
        /has not been used in project|youtube\.googleapis\.com.*disabled|api has not been used/i.test(
          message
        )
      ) {
        reason = 'accessNotConfigured';
      } else if (hasReferrerBlock) {
        reason = 'apiKeyRestricted';
      }
    } catch {
      // Ignore JSON parse failure
    }

    // If a user's OAuth token is expired or missing YouTube scope on a public endpoint,
    // transparently retry with the server-side YOUTUBE_API_KEY when configured.
    if (
      accessToken &&
      apiKey &&
      (res.status === 401 ||
        reason === 'insufficientPermissions' ||
        reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' ||
        reason === 'authError' ||
        (res.status === 403 && reason === 'forbidden'))
    ) {
      return ytFetch<T>(endpointPath, params, null, true);
    }

    throw new YouTubeApiError(message, res.status, reason);
  }

  return (await res.json()) as T;
}

async function fetchChannelAvatars(
  channelIds: string[],
  accessToken: string | null,
  allowApiKeyFallback = false
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const uniqueIds = Array.from(new Set(channelIds.filter((id) => CHANNEL_ID_REGEX.test(id)))).slice(0, 50);
  if (uniqueIds.length === 0) return map;

  try {
    const data = await ytFetch<{
      items?: Array<{ id: string; snippet?: { thumbnails?: RawYouTubeThumbnailSet } }>;
    }>(
      'channels',
      {
        part: 'snippet',
        id: uniqueIds.join(','),
        maxResults: '50',
      },
      accessToken,
      allowApiKeyFallback
    );

    for (const ch of data.items || []) {
      const avatar = pickBestAvatar(ch.snippet?.thumbnails);
      if (avatar) map.set(ch.id, avatar);
    }
  } catch {
    // Avatar enrichment is best-effort
  }
  return map;
}

async function hydrateAndFilterVideos(
  videoIds: string[],
  accessToken: string | null,
  filterMode: FilterMode,
  allowApiKeyFallback = false
): Promise<{ items: FormattedVideo[]; excludedCount: number }> {
  const uniqueIds = Array.from(new Set(videoIds.filter((id) => VIDEO_ID_REGEX.test(id)))).slice(0, 50);
  if (uniqueIds.length === 0) {
    return { items: [], excludedCount: 0 };
  }

  const minDurationSeconds = FILTER_MIN_SECONDS[filterMode];
  const data = await ytFetch<{ items?: RawYouTubeVideoItem[] }>(
    'videos',
    {
      part: 'snippet,contentDetails,statistics',
      id: uniqueIds.join(','),
      maxResults: '50',
    },
    accessToken,
    allowApiKeyFallback
  );

  const rawItems = data.items || [];
  const passing = rawItems.filter((item) => !isShortVideo(item, minDurationSeconds));
  const excludedCount = rawItems.length - passing.length;

  const avatarMap = await fetchChannelAvatars(
    passing.map((v) => v.snippet?.channelId || ''),
    accessToken,
    allowApiKeyFallback
  );

  const formatted = passing.map((item) => formatVideoItem(item, avatarMap));
  return { items: formatted, excludedCount };
}

async function fetchUserSubscriptionsList(
  accessToken: string,
  pageToken?: string
): Promise<{ items: FormattedChannel[]; nextPageToken?: string; totalResults?: number }> {
  const data = await ytFetch<{
    items?: Array<{
      snippet?: {
        resourceId?: { channelId?: string };
        title?: string;
        description?: string;
        publishedAt?: string;
        thumbnails?: RawYouTubeThumbnailSet;
      };
      contentDetails?: {
        totalItemCount?: number;
      };
    }>;
    nextPageToken?: string;
    pageInfo?: { totalResults?: number };
  }>(
    'subscriptions',
    {
      part: 'snippet,contentDetails',
      mine: 'true',
      maxResults: '50',
      order: 'alphabetical',
      pageToken,
    },
    accessToken
  );

  const items: FormattedChannel[] = [];
  for (const sub of data.items || []) {
    const channelId = sub.snippet?.resourceId?.channelId;
    if (!channelId || !CHANNEL_ID_REGEX.test(channelId)) continue;
    items.push({
      id: channelId,
      title: sub.snippet?.title || 'Untitled channel',
      description: sub.snippet?.description || '',
      thumbnail: pickBestAvatar(sub.snippet?.thumbnails),
      publishedAt: sub.snippet?.publishedAt,
      videoCount: sub.contentDetails?.totalItemCount,
    });
  }

  return {
    items,
    nextPageToken: data.nextPageToken,
    totalResults: data.pageInfo?.totalResults,
  };
}

async function fetchSubscriptionFeed(
  accessToken: string,
  filterMode: FilterMode,
  channelLimit = 12,
  seed = 0
): Promise<{
  items: FormattedVideo[];
  excludedCount: number;
  source: string;
  subscribedChannelIds: string[];
}> {
  const subsResult = await fetchUserSubscriptionsList(accessToken);
  const allSubs = subsResult.items.map((c) => c.id);

  if (allSubs.length === 0) {
    return { items: [], excludedCount: 0, source: 'subscriptions', subscribedChannelIds: [] };
  }

  // Rotate subscribed channels by seed so Refresh discovers creators across the user's entire list
  const offset = seed > 0 && allSubs.length > channelLimit ? (seed * 5) % allSubs.length : 0;
  const rotated: string[] = [];
  for (let i = 0; i < Math.min(channelLimit, allSubs.length); i++) {
    rotated.push(allSubs[(offset + i) % allSubs.length]);
  }
  const channelIds = rotated;

  const channelsData = await ytFetch<{
    items?: Array<{
      id: string;
      contentDetails?: { relatedPlaylists?: { uploads?: string } };
      snippet?: { thumbnails?: RawYouTubeThumbnailSet };
    }>;
  }>(
    'channels',
    {
      part: 'contentDetails,snippet',
      id: channelIds.join(','),
      maxResults: '50',
    },
    accessToken
  );

  const uploadsPlaylists: Array<{ channelId: string; playlistId: string }> = [];
  const avatarMap = new Map<string, string>();
  for (const ch of channelsData.items || []) {
    const uploads = ch.contentDetails?.relatedPlaylists?.uploads;
    if (uploads) {
      uploadsPlaylists.push({ channelId: ch.id, playlistId: uploads });
    }
    const avatar = pickBestAvatar(ch.snippet?.thumbnails);
    if (avatar) avatarMap.set(ch.id, avatar);
  }

  // Fetch recent uploads per channel in parallel (1 quota unit per channel)
  const playlistResults = await Promise.allSettled(
    uploadsPlaylists.slice(0, channelLimit).map((entry) =>
      ytFetch<{
        items?: Array<{ contentDetails?: { videoId?: string } }>;
      }>(
        'playlistItems',
        {
          part: 'contentDetails',
          playlistId: entry.playlistId,
          maxResults: '6',
        },
        accessToken
      )
    )
  );

  const collectedIds: string[] = [];
  for (const res of playlistResults) {
    if (res.status === 'fulfilled') {
      for (const item of res.value.items || []) {
        const vid = item.contentDetails?.videoId;
        if (vid && VIDEO_ID_REGEX.test(vid)) {
          collectedIds.push(vid);
        }
      }
    }
  }

  if (collectedIds.length === 0) {
    return { items: [], excludedCount: 0, source: 'subscriptions', subscribedChannelIds: allSubs };
  }

  // Batch up to 50 unique video IDs per videos.list call (max 2 calls)
  const uniqueIds = Array.from(new Set(collectedIds)).slice(0, 100);
  const batches: string[][] = [];
  for (let i = 0; i < uniqueIds.length; i += 50) {
    batches.push(uniqueIds.slice(i, i + 50));
  }

  const minDurationSeconds = FILTER_MIN_SECONDS[filterMode];
  let allPassing: FormattedVideo[] = [];
  let totalExcluded = 0;

  for (const batch of batches) {
    const data = await ytFetch<{ items?: RawYouTubeVideoItem[] }>(
      'videos',
      {
        part: 'snippet,contentDetails,statistics',
        id: batch.join(','),
        maxResults: '50',
      },
      accessToken
    );

    for (const raw of data.items || []) {
      if (isShortVideo(raw, minDurationSeconds)) {
        totalExcluded += 1;
      } else {
        allPassing.push(formatVideoItem(raw, avatarMap));
      }
    }
  }

  allPassing.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());

  return {
    items: allPassing.slice(0, 48),
    excludedCount: totalExcluded,
    source: 'subscriptions',
    subscribedChannelIds: allSubs,
  };
}

const EXPLORE_CATEGORY_IDS = ['28', '27', '24', '20', '10', '1', '25', '17'];
const SERVER_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'about', 'what', 'when',
  'where', 'which', 'how', 'why', 'who', 'will', 'into', 'over', 'after', 'before', 'just',
  'like', 'more', 'most', 'only', 'very', 'also', 'than', 'then', 'have', 'has', 'had',
  'are', 'was', 'were', 'been', 'being', 'you', 'our', 'their', 'they', 'them', 'his',
  'her', 'its', 'but', 'not', 'out', 'all', 'any', 'can', 'new', 'now', 'one', 'two',
  'video', 'videos', 'official', 'full', 'part', 'episode', 'live', 'stream', 'best', 'top',
]);

function deterministicScore(input: string): number {
  const digest = crypto.createHash('sha256').update(input).digest();
  return digest.readUInt32BE(0) / 0xffffffff;
}

function extractServerKeywords(title: string, tags: string[] = []): string[] {
  const out: string[] = [];
  for (const tag of tags.slice(0, 8)) {
    const cleaned = tag.replace(/[#]+/g, '').trim().toLowerCase();
    if (cleaned.length >= 3 && cleaned.length <= 28 && !SERVER_STOP_WORDS.has(cleaned) && !/shorts?/i.test(cleaned)) {
      out.push(cleaned);
    }
  }
  const words = title
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && w.length <= 22 && !SERVER_STOP_WORDS.has(w) && !/^\d+$/.test(w));
  for (const w of words.slice(0, 6)) {
    out.push(w);
  }
  return Array.from(new Set(out));
}

async function fetchUploadsForChannelIds(
  channelIds: string[],
  accessToken: string | null,
  filterMode: FilterMode,
  allowApiKeyFallback: boolean,
  perChannelLimit = 5
): Promise<{ items: FormattedVideo[]; excludedCount: number }> {
  const validIds = Array.from(new Set(channelIds.filter((id) => CHANNEL_ID_REGEX.test(id)))).slice(0, 10);
  if (validIds.length === 0) return { items: [], excludedCount: 0 };

  const channelsData = await ytFetch<{
    items?: Array<{
      id: string;
      contentDetails?: { relatedPlaylists?: { uploads?: string } };
      snippet?: { thumbnails?: RawYouTubeThumbnailSet };
    }>;
  }>(
    'channels',
    {
      part: 'contentDetails,snippet',
      id: validIds.join(','),
      maxResults: '50',
    },
    accessToken,
    allowApiKeyFallback
  );

  const playlists: Array<{ channelId: string; playlistId: string }> = [];
  const avatarMap = new Map<string, string>();
  for (const ch of channelsData.items || []) {
    const uploads = ch.contentDetails?.relatedPlaylists?.uploads;
    if (uploads) playlists.push({ channelId: ch.id, playlistId: uploads });
    const avatar = pickBestAvatar(ch.snippet?.thumbnails);
    if (avatar) avatarMap.set(ch.id, avatar);
  }

  const results = await Promise.allSettled(
    playlists.map((entry) =>
      ytFetch<{ items?: Array<{ contentDetails?: { videoId?: string } }> }>(
        'playlistItems',
        {
          part: 'contentDetails',
          playlistId: entry.playlistId,
          maxResults: String(perChannelLimit),
        },
        accessToken,
        allowApiKeyFallback
      )
    )
  );

  const videoIds: string[] = [];
  for (const r of results) {
    if (r.status === 'fulfilled') {
      for (const item of r.value.items || []) {
        const vid = item.contentDetails?.videoId;
        if (vid && VIDEO_ID_REGEX.test(vid)) videoIds.push(vid);
      }
    }
  }

  if (videoIds.length === 0) return { items: [], excludedCount: 0 };
  const hydrated = await hydrateAndFilterVideos(
    videoIds.slice(0, 50),
    accessToken,
    filterMode,
    allowApiKeyFallback
  );

  return {
    items: hydrated.items.map((v) => ({
      ...v,
      channelAvatar: v.channelAvatar || avatarMap.get(v.channelId),
    })),
    excludedCount: hydrated.excludedCount,
  };
}

async function fetchLikedVideosSignals(
  accessToken: string,
  filterMode: FilterMode
): Promise<{
  items: FormattedVideo[];
  channelIds: string[];
  keywords: string[];
  excludedCount: number;
}> {
  const minDurationSeconds = FILTER_MIN_SECONDS[filterMode];
  const liked = await ytFetch<{ items?: RawYouTubeVideoItem[] }>(
    'videos',
    {
      part: 'snippet,contentDetails,statistics',
      myRating: 'like',
      maxResults: '25',
    },
    accessToken,
    false
  );

  const rawItems = liked.items || [];
  const passing = rawItems.filter((item) => !isShortVideo(item, minDurationSeconds));
  const excludedCount = rawItems.length - passing.length;
  const channelCounts = new Map<string, number>();
  const keywordCounts = new Map<string, number>();

  for (const item of rawItems) {
    const chId = item.snippet?.channelId || '';
    if (CHANNEL_ID_REGEX.test(chId)) {
      channelCounts.set(chId, (channelCounts.get(chId) || 0) + 1);
    }
    for (const kw of extractServerKeywords(item.snippet?.title || '', item.snippet?.tags || [])) {
      keywordCounts.set(kw, (keywordCounts.get(kw) || 0) + 1);
    }
  }

  const avatarMap = await fetchChannelAvatars(
    passing.map((v) => v.snippet?.channelId || ''),
    accessToken,
    false
  );

  return {
    items: passing.map((item) => formatVideoItem(item, avatarMap)),
    channelIds: Array.from(channelCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id)
      .slice(0, 8),
    keywords: Array.from(keywordCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([kw]) => kw)
      .slice(0, 10),
    excludedCount,
  };
}

interface CleanInterests {
  queries: string[];
  channelIds: string[];
  tags: string[];
  watchedIds: string[];
  excludeIds: string[];
  subscribedChannelIds: string[];
  likedChannelIds: string[];
}

function sanitizeInterests(raw: unknown): CleanInterests {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const cleanStrings = (val: unknown, maxItems: number, maxLen: number) =>
    Array.isArray(val)
      ? Array.from(
          new Set(
            val
              .filter((x): x is string => typeof x === 'string')
              .map((s) => s.trim().slice(0, maxLen))
              .filter((s) => s.length >= 2 && !/shorts?/i.test(s))
          )
        ).slice(0, maxItems)
      : [];

  const cleanIds = (val: unknown, regex: RegExp, maxItems: number) =>
    Array.isArray(val)
      ? Array.from(
          new Set(
            val
              .filter((x): x is string => typeof x === 'string')
              .map((s) => s.trim())
              .filter((s) => regex.test(s))
          )
        ).slice(0, maxItems)
      : [];

  return {
    queries: cleanStrings(obj.queries, 8, 80),
    channelIds: cleanIds(obj.channelIds, CHANNEL_ID_REGEX, 8),
    tags: cleanStrings(obj.tags, 12, 32),
    watchedIds: cleanIds(obj.watchedIds, VIDEO_ID_REGEX, 40),
    excludeIds: cleanIds(obj.excludeIds, VIDEO_ID_REGEX, 40),
    subscribedChannelIds: cleanIds(obj.subscribedChannelIds, CHANNEL_ID_REGEX, 16),
    likedChannelIds: cleanIds(obj.likedChannelIds, CHANNEL_ID_REGEX, 12),
  };
}

function diversifyAndRankVideos(
  candidates: FormattedVideo[],
  options: {
    profileKey: string;
    seed: number;
    subscribedChannelIds: Set<string>;
    likedChannelIds: Set<string>;
    watchedChannelIds: Set<string>;
    interestTerms: string[];
    watchedIds: Set<string>;
    excludeIds: Set<string>;
    preferUnseen: boolean;
  }
): FormattedVideo[] {
  const now = Date.now();
  const normalizedTerms = options.interestTerms.map((t) => t.toLowerCase());

  // Deduplicate by video ID
  const byId = new Map<string, FormattedVideo>();
  for (const v of candidates) {
    if (!byId.has(v.id)) {
      byId.set(v.id, v);
    }
  }

  let pool = Array.from(byId.values());
  if (options.preferUnseen && options.excludeIds.size > 0) {
    const fresh = pool.filter((v) => !options.excludeIds.has(v.id));
    if (fresh.length >= 10) {
      pool = fresh;
    }
  }

  const scored = pool.map((video) => {
    let score = 0;

    if (options.likedChannelIds.has(video.channelId)) score += 36;
    if (options.subscribedChannelIds.has(video.channelId)) score += 32;
    if (options.watchedChannelIds.has(video.channelId)) score += 26;

    const hay = `${video.title} ${video.channelTitle} ${(video.tags || []).join(' ')}`.toLowerCase();
    let termHits = 0;
    for (const term of normalizedTerms) {
      if (term.length >= 3 && hay.includes(term)) {
        termHits += 1;
      }
    }
    score += Math.min(termHits, 4) * 9;

    // Gentle recency boost
    const ageHours = (now - new Date(video.publishedAt || 0).getTime()) / (1000 * 60 * 60);
    if (Number.isFinite(ageHours) && ageHours >= 0) {
      if (ageHours < 48) score += 10;
      else if (ageHours < 168) score += 6;
      else if (ageHours < 720) score += 3;
    }

    // Demote already-watched videos so home feels fresh while keeping them eligible as fallback
    if (options.watchedIds.has(video.id)) score -= 45;
    if (options.excludeIds.has(video.id)) score -= 28;

    // Seeded personalization jitter ensures every user & refresh gets a unique fresh ordering
    score += deterministicScore(`${options.profileKey}:${options.seed}:${video.id}`) * 18;

    return { video, score };
  });

  scored.sort((a, b) => b.score - a.score);

  // Soft diversity cap: keep at most 3 videos per channel in the top 28 slots and avoid long streaks
  const ordered: FormattedVideo[] = [];
  const deferred: FormattedVideo[] = [];
  const channelCounts = new Map<string, number>();

  for (const entry of scored) {
    const ch = entry.video.channelId;
    const count = channelCounts.get(ch) || 0;
    if (ordered.length < 28 && count >= 3) {
      deferred.push(entry.video);
    } else {
      ordered.push(entry.video);
      channelCounts.set(ch, count + 1);
    }
  }

  return [...ordered, ...deferred].slice(0, 48);
}

function handleApiError(err: unknown, res: Response): void {
  if (err instanceof YouTubeApiError) {
    const clientStatus = err.status >= 400 && err.status < 600 ? err.status : 502;
    res.status(clientStatus).json({
      error: err.message,
      reason: err.reason,
    });
    return;
  }
  console.error('Unexpected YouTube proxy error:', err instanceof Error ? err.message : 'Unknown error');
  res.status(500).json({
    error: 'Unable to load YouTube data right now. Please try again.',
    reason: 'internal_error',
  });
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'Missing Google sign-in token.', reason: 'unauthorized' });
    return;
  }
  res.locals.accessToken = token;
  next();
}

function optionalAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!token && !getPublicApiKey()) {
    res.status(401).json({ error: 'Missing Google sign-in token.', reason: 'unauthorized' });
    return;
  }
  res.locals.accessToken = token;
  next();
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

// Security headers (preserve iframe compatibility for AI Studio preview)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/auth/capabilities', (_req, res) => {
  res.json({ publicApiEnabled: Boolean(getPublicApiKey()) });
});

app.get('/api/youtube/subscriptions', requireAuth, async (req, res) => {
  const accessToken = String(res.locals.accessToken);
  const pageToken = sanitizePageToken(req.query.pageToken);
  const cacheKey = `${hashToken(accessToken)}:subs:${pageToken || ''}`;
  const cached = getCache(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }

  try {
    const result = await fetchUserSubscriptionsList(accessToken, pageToken);
    setCache(cacheKey, result, 3 * 60 * 1000);
    res.json(result);
  } catch (err) {
    handleApiError(err, res);
  }
});

app.get('/api/youtube/subscriptions/feed', requireAuth, async (req, res) => {
  const accessToken = String(res.locals.accessToken);
  const filterMode = parseFilterMode(req.query.filterMode);
  const minDurationSeconds = FILTER_MIN_SECONDS[filterMode];
  const cacheKey = `${hashToken(accessToken)}:subsfeed:${filterMode}`;
  const cached = getCache(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }

  try {
    const feed = await fetchSubscriptionFeed(accessToken, filterMode, 14);
    const payload = {
      ...feed,
      filterMode,
      minDurationSeconds,
    };
    setCache(cacheKey, payload, 2 * 60 * 1000);
    res.json(payload);
  } catch (err) {
    handleApiError(err, res);
  }
});

app.get('/api/youtube/liked', requireAuth, async (req, res) => {
  const accessToken = String(res.locals.accessToken);
  const filterMode = parseFilterMode(req.query.filterMode);
  const minDurationSeconds = FILTER_MIN_SECONDS[filterMode];
  const cacheKey = `${hashToken(accessToken)}:liked:${filterMode}`;
  const cached = getCache(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }

  try {
    const liked = await fetchLikedVideosSignals(accessToken, filterMode);
    const payload = {
      items: liked.items,
      excludedCount: liked.excludedCount,
      source: 'liked',
      filterMode,
      minDurationSeconds,
    };
    setCache(cacheKey, payload, 3 * 60 * 1000);
    res.json(payload);
  } catch (err) {
    handleApiError(err, res);
  }
});

app.get('/api/youtube/home', optionalAuth, async (req, res) => {
  const accessToken = (res.locals.accessToken as string | null) || null;
  const tokenKey = accessToken ? hashToken(accessToken) : 'public';
  const category = typeof req.query.category === 'string' ? req.query.category.trim().toLowerCase() : 'all';
  const filterMode = parseFilterMode(req.query.filterMode);
  const minDurationSeconds = FILTER_MIN_SECONDS[filterMode];
  const pageToken = sanitizePageToken(req.query.pageToken);

  const cacheKey = `${tokenKey}:home:${category}:${filterMode}:${pageToken || ''}`;
  const cached = getCache(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }

  try {
    if (category === 'subscriptions') {
      if (!accessToken) {
        res.status(401).json({ error: 'Connect Google to load your subscriptions feed.', reason: 'unauthorized' });
        return;
      }
      const feed = await fetchSubscriptionFeed(accessToken, filterMode, 14);
      const payload = { ...feed, filterMode, minDurationSeconds };
      setCache(cacheKey, payload);
      res.json(payload);
      return;
    }

    // Standard YouTube category using videos.list?chart=mostPopular (1 quota unit)
    if (category !== 'all' && CATEGORY_TO_YOUTUBE_ID[category]) {
      const popular = await ytFetch<{ items?: RawYouTubeVideoItem[]; nextPageToken?: string }>(
        'videos',
        {
          part: 'snippet,contentDetails,statistics',
          chart: 'mostPopular',
          videoCategoryId: CATEGORY_TO_YOUTUBE_ID[category],
          maxResults: '50',
          pageToken,
        },
        accessToken,
        true
      );

      const rawItems = popular.items || [];
      const passing = rawItems.filter((item) => !isShortVideo(item, minDurationSeconds));
      const excludedCount = rawItems.length - passing.length;
      const avatarMap = await fetchChannelAvatars(
        passing.map((v) => v.snippet?.channelId || ''),
        accessToken,
        true
      );

      const payload = {
        items: passing.map((item) => formatVideoItem(item, avatarMap)),
        excludedCount,
        nextPageToken: popular.nextPageToken,
        source: category,
        filterMode,
        minDurationSeconds,
      };
      setCache(cacheKey, payload, 3 * 60 * 1000);
      res.json(payload);
      return;
    }

    // Default 'all' ("For You"): combine subscription uploads (when signed in) with popular long-form videos
    let subItems: FormattedVideo[] = [];
    let excludedCount = 0;

    if (!pageToken && accessToken) {
      try {
        const subFeed = await fetchSubscriptionFeed(accessToken, filterMode, 8);
        subItems = subFeed.items.slice(0, 12);
        excludedCount += subFeed.excludedCount;
      } catch {
        // Proceed with popular long-form videos if subscription fetch fails (e.g., no YouTube channel)
      }
    }

    const popular = await ytFetch<{ items?: RawYouTubeVideoItem[]; nextPageToken?: string }>(
      'videos',
      {
        part: 'snippet,contentDetails,statistics',
        chart: 'mostPopular',
        maxResults: '50',
        pageToken,
      },
      accessToken,
      true
    );

    const rawPopular = popular.items || [];
    const seenIds = new Set(subItems.map((v) => v.id));
    const passingPopular: RawYouTubeVideoItem[] = [];

    for (const raw of rawPopular) {
      if (isShortVideo(raw, minDurationSeconds)) {
        excludedCount += 1;
      } else if (!seenIds.has(raw.id)) {
        seenIds.add(raw.id);
        passingPopular.push(raw);
      }
    }

    const avatarMap = await fetchChannelAvatars(
      passingPopular.map((v) => v.snippet?.channelId || ''),
      accessToken,
      true
    );
    const formattedPopular = passingPopular.map((item) => formatVideoItem(item, avatarMap));

    const payload = {
      items: [...subItems, ...formattedPopular],
      excludedCount,
      nextPageToken: popular.nextPageToken,
      source: subItems.length > 0 ? 'mixed' : 'popular',
      filterMode,
      minDurationSeconds,
    };
    setCache(cacheKey, payload);
    res.json(payload);
  } catch (err) {
    handleApiError(err, res);
  }
});

app.post('/api/youtube/home', optionalAuth, async (req, res) => {
  const accessToken = (res.locals.accessToken as string | null) || null;
  const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
  const category = typeof body.category === 'string' ? body.category.trim().toLowerCase() : 'all';
  const filterMode = parseFilterMode(body.filterMode);
  const minDurationSeconds = FILTER_MIN_SECONDS[filterMode];
  const pageToken = sanitizePageToken(body.pageToken);
  const seedRaw = Number(body.seed);
  const seed = Number.isFinite(seedRaw) ? Math.max(0, Math.min(99999, Math.floor(seedRaw))) : 0;
  const refresh = body.refresh === true;
  const guestIdRaw = typeof body.guestId === 'string' ? body.guestId.trim() : '';
  const guestId = /^guest_[a-zA-Z0-9_-]{8,64}$/.test(guestIdRaw) ? guestIdRaw : '';
  const interests = sanitizeInterests(body.interests);
  const interestsHash = hashToken(JSON.stringify(interests));

  const isGuest = !accessToken && Boolean(guestId || (!interests.subscribedChannelIds.length && !interests.likedChannelIds.length));
  const profileKey = accessToken
    ? `u:${hashToken(accessToken)}`
    : guestId
      ? `g:${guestId}`
      : `s:${interestsHash}`;
  const cacheKey = `${profileKey}:rec:${category}:${filterMode}:${seed}:${pageToken || ''}:${interestsHash}`;

  if (!refresh && !pageToken) {
    const cached = getCache(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
  }

  try {
    // Non-"all" tabs keep exact category / subscriptions behavior
    if (category === 'subscriptions') {
      if (!accessToken) {
        res.status(401).json({ error: 'Connect Google to load your subscriptions feed.', reason: 'unauthorized' });
        return;
      }
      const feed = await fetchSubscriptionFeed(accessToken, filterMode, 14, seed);
      const payload = {
        items: feed.items,
        excludedCount: feed.excludedCount,
        source: feed.source,
        filterMode,
        minDurationSeconds,
      };
      setCache(cacheKey, payload);
      res.json(payload);
      return;
    }

    if (category !== 'all' && CATEGORY_TO_YOUTUBE_ID[category]) {
      const popular = await ytFetch<{ items?: RawYouTubeVideoItem[]; nextPageToken?: string }>(
        'videos',
        {
          part: 'snippet,contentDetails,statistics',
          chart: 'mostPopular',
          videoCategoryId: CATEGORY_TO_YOUTUBE_ID[category],
          maxResults: '50',
          pageToken,
        },
        accessToken,
        true
      );
      const rawItems = popular.items || [];
      const passing = rawItems.filter((item) => !isShortVideo(item, minDurationSeconds));
      const avatarMap = await fetchChannelAvatars(
        passing.map((v) => v.snippet?.channelId || ''),
        accessToken,
        true
      );
      const payload = {
        items: passing.map((item) => formatVideoItem(item, avatarMap)),
        excludedCount: rawItems.length - passing.length,
        nextPageToken: popular.nextPageToken,
        source: category,
        filterMode,
        minDurationSeconds,
      };
      setCache(cacheKey, payload, 3 * 60 * 1000);
      res.json(payload);
      return;
    }

    // Personalized "For You" Recommendation Engine
    const candidates: FormattedVideo[] = [];
    const basis: string[] = [];
    let excludedCount = 0;
    let firstFatalError: unknown = null;
    let succeededAnySource = false;

    const subscribedChannelIds = new Set<string>(interests.subscribedChannelIds);
    const likedChannelIds = new Set<string>(interests.likedChannelIds);
    const watchedChannelIds = new Set<string>(interests.channelIds);
    const derivedKeywords = [...interests.tags];
    let nextPageToken: string | undefined;

    if (interests.subscribedChannelIds.length > 0 && !basis.includes('subscriptions')) {
      basis.push('subscriptions');
    }
    if (interests.likedChannelIds.length > 0 && !basis.includes('liked videos')) {
      basis.push('liked videos');
    }

    // 1. Logged-in real YouTube signals: Subscriptions + Liked Videos
    if (!pageToken && accessToken) {
      const [subResult, likedResult] = await Promise.allSettled([
        fetchSubscriptionFeed(accessToken, filterMode, 10, seed),
        fetchLikedVideosSignals(accessToken, filterMode),
      ]);

      if (subResult.status === 'fulfilled') {
        succeededAnySource = true;
        excludedCount += subResult.value.excludedCount;
        for (const id of subResult.value.subscribedChannelIds) subscribedChannelIds.add(id);
        if (subResult.value.items.length > 0) {
          candidates.push(...subResult.value.items);
          if (!basis.includes('subscriptions')) basis.push('subscriptions');
        }
      } else {
        firstFatalError = firstFatalError ?? subResult.reason;
      }

      if (likedResult.status === 'fulfilled') {
        succeededAnySource = true;
        excludedCount += likedResult.value.excludedCount;
        for (const id of likedResult.value.channelIds) likedChannelIds.add(id);
        for (const kw of likedResult.value.keywords) derivedKeywords.push(kw);
        if (likedResult.value.items.length > 0 || likedResult.value.channelIds.length > 0) {
          if (!basis.includes('liked videos')) basis.push('liked videos');
        }
      } else {
        firstFatalError = firstFatalError ?? likedResult.reason;
      }
    }

    // 2. Watched / synced channel affinity (works across devices even before OAuth token refresh!)
    const affinityChannelList = Array.from(
      new Set([
        ...Array.from(likedChannelIds).slice(0, 4),
        ...Array.from(subscribedChannelIds).slice(0, 5),
        ...interests.channelIds.slice(0, 5),
      ])
    ).filter((id) => !(accessToken && subscribedChannelIds.has(id)));

    if (!pageToken && affinityChannelList.length > 0) {
      // Rotate channel subset by seed on refresh so new videos surface
      const rot = seed % affinityChannelList.length;
      const rotated = [
        ...affinityChannelList.slice(rot),
        ...affinityChannelList.slice(0, rot),
      ].slice(0, 5);

      try {
        const chFeed = await fetchUploadsForChannelIds(rotated, accessToken, filterMode, true, 5);
        succeededAnySource = true;
        excludedCount += chFeed.excludedCount;
        if (chFeed.items.length > 0) {
          candidates.push(...chFeed.items);
          if (interests.channelIds.length > 0 && !basis.includes('watch history')) {
            basis.push('watch history');
          }
        }
      } catch (err) {
        firstFatalError = firstFatalError ?? err;
      }
    }

    // 3. Topic/search-based real YouTube discovery from user/guest activity
    const searchCandidates = Array.from(
      new Set([
        ...interests.queries,
        ...derivedKeywords.slice(0, 6),
      ])
    ).filter((q) => q.trim().length >= 2);

    if (searchCandidates.length > 0 && !pageToken) {
      const pickedQueries: string[] = [];
      const primaryIdx = seed % searchCandidates.length;
      pickedQueries.push(searchCandidates[primaryIdx]);
      if (searchCandidates.length > 1) {
        const secondaryIdx = (seed + 1) % searchCandidates.length;
        if (secondaryIdx !== primaryIdx) pickedQueries.push(searchCandidates[secondaryIdx]);
      }

      const orders: Array<'relevance' | 'date' | 'viewCount'> = ['relevance', 'date', 'viewCount'];
      const chosenOrder = refresh ? orders[seed % orders.length] : 'relevance';
      const searchDuration = filterMode === 'long' ? 'long' : 'medium';

      const searchResults = await Promise.allSettled(
        pickedQueries.map((q) =>
          ytFetch<{ items?: Array<{ id?: { videoId?: string } }> }>(
            'search',
            {
              part: 'id',
              type: 'video',
              q,
              order: chosenOrder,
              videoDuration: searchDuration,
              maxResults: '20',
            },
            accessToken,
            true
          )
        )
      );

      const discoveredIds: string[] = [];
      for (const sr of searchResults) {
        if (sr.status === 'fulfilled') {
          succeededAnySource = true;
          for (const item of sr.value.items || []) {
            const vid = item.id?.videoId;
            if (vid && VIDEO_ID_REGEX.test(vid)) discoveredIds.push(vid);
          }
        } else {
          firstFatalError = firstFatalError ?? sr.reason;
        }
      }

      if (discoveredIds.length > 0) {
        try {
          const hydrated = await hydrateAndFilterVideos(discoveredIds, accessToken, filterMode, true);
          excludedCount += hydrated.excludedCount;
          candidates.push(...hydrated.items);
          if (interests.queries.length > 0 && !basis.includes('interests')) {
            basis.push('interests');
          } else if (!basis.includes('watch history')) {
            basis.push('interests');
          }
        } catch (err) {
          firstFatalError = firstFatalError ?? err;
        }
      }
    }

    // 4. Per-user seeded real YouTube exploration fallback (so every brand-new user/guest STILL gets a unique feed)
    const exploreIndex =
      Math.floor(deterministicScore(`${profileKey}:cat`) * EXPLORE_CATEGORY_IDS.length + seed) %
      EXPLORE_CATEGORY_IDS.length;
    const secondaryExploreIndex = (exploreIndex + 3) % EXPLORE_CATEGORY_IDS.length;
    const categoriesToFetch = pageToken
      ? [EXPLORE_CATEGORY_IDS[exploreIndex]]
      : candidates.length < 18
        ? [EXPLORE_CATEGORY_IDS[exploreIndex], EXPLORE_CATEGORY_IDS[secondaryExploreIndex]]
        : [EXPLORE_CATEGORY_IDS[exploreIndex]];

    const exploreResults = await Promise.allSettled(
      categoriesToFetch.map((videoCategoryId) =>
        ytFetch<{ items?: RawYouTubeVideoItem[]; nextPageToken?: string }>(
          'videos',
          {
            part: 'snippet,contentDetails,statistics',
            chart: 'mostPopular',
            videoCategoryId,
            maxResults: '40',
            pageToken,
          },
          accessToken,
          true
        )
      )
    );

    const rawExplorePassing: RawYouTubeVideoItem[] = [];
    for (const er of exploreResults) {
      if (er.status === 'fulfilled') {
        succeededAnySource = true;
        if (!nextPageToken && er.value.nextPageToken) {
          nextPageToken = er.value.nextPageToken;
        }
        for (const raw of er.value.items || []) {
          if (isShortVideo(raw, minDurationSeconds)) {
            excludedCount += 1;
          } else {
            rawExplorePassing.push(raw);
          }
        }
      } else {
        firstFatalError = firstFatalError ?? er.reason;
      }
    }

    if (rawExplorePassing.length > 0) {
      const avatarMap = await fetchChannelAvatars(
        rawExplorePassing.map((v) => v.snippet?.channelId || ''),
        accessToken,
        true
      );
      candidates.push(...rawExplorePassing.map((raw) => formatVideoItem(raw, avatarMap)));
    }

    if (!succeededAnySource && firstFatalError) {
      throw firstFatalError;
    }

    const ranked = diversifyAndRankVideos(candidates, {
      profileKey,
      seed,
      subscribedChannelIds,
      likedChannelIds,
      watchedChannelIds,
      interestTerms: Array.from(new Set([...interests.queries, ...derivedKeywords])).slice(0, 16),
      watchedIds: new Set(interests.watchedIds),
      excludeIds: new Set(interests.excludeIds),
      preferUnseen: refresh || seed > 0,
    });

    const uniqueBasis = Array.from(new Set(basis));
    const isPersonalized = uniqueBasis.length > 0;

    const payload = {
      items: ranked,
      excludedCount,
      nextPageToken,
      source: isPersonalized ? 'personalized' : isGuest ? 'guest_explore' : 'personalized_explore',
      filterMode,
      minDurationSeconds,
      personalization: {
        isPersonalized,
        isGuest,
        basis: uniqueBasis,
        seed,
      },
    };
    setCache(cacheKey, payload, 2 * 60 * 1000);
    res.json(payload);
  } catch (err) {
    handleApiError(err, res);
  }
});

app.get('/api/youtube/suggestions', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
  if (!query) {
    res.json({ query: '', suggestions: [] });
    return;
  }

  const hlRaw = typeof req.query.hl === 'string' ? req.query.hl.trim().toLowerCase() : 'en';
  const hl = /^[a-z]{2}$/.test(hlRaw) ? hlRaw : 'en';

  const glRaw = typeof req.query.gl === 'string' ? req.query.gl.trim().toUpperCase() : '';
  const gl = /^[A-Z]{2}$/.test(glRaw) ? glRaw : '';

  const cacheKey = `suggestions:${hl}:${gl}:${query.toLowerCase()}`;
  const cached = getCache(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }

  const url = new URL('https://suggestqueries.google.com/complete/search');
  url.searchParams.set('client', 'firefox');
  url.searchParams.set('ds', 'yt');
  url.searchParams.set('hl', hl);
  if (gl) {
    url.searchParams.set('gl', gl);
  }
  url.searchParams.set('q', query);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const upstream = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    if (!upstream.ok) {
      res.status(502).json({
        query,
        suggestions: [],
        error: 'Suggestions are temporarily unavailable.',
      });
      return;
    }

    const parsed = (await upstream.json()) as unknown;
    const rawList = Array.isArray(parsed) && Array.isArray(parsed[1]) ? parsed[1] : [];

    const seen = new Set<string>();
    const suggestions: string[] = [];
    for (const item of rawList) {
      if (typeof item !== 'string') continue;
      const cleaned = item.trim().slice(0, 120);
      if (!cleaned) continue;
      const lower = cleaned.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      suggestions.push(cleaned);
      if (suggestions.length >= 10) break;
    }

    const payload = { query, suggestions };
    setCache(cacheKey, payload, 5 * 60 * 1000);
    res.json(payload);
  } catch {
    res.status(502).json({
      query,
      suggestions: [],
      error: 'Suggestions are temporarily unavailable.',
    });
  } finally {
    clearTimeout(timeout);
  }
});

app.get('/api/youtube/search', optionalAuth, async (req, res) => {
  const accessToken = (res.locals.accessToken as string | null) || null;
  const tokenKey = accessToken ? hashToken(accessToken) : 'public';
  const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
  if (!query) {
    res.status(400).json({ error: 'Please enter a search term.', reason: 'bad_request' });
    return;
  }

  const orderRaw = typeof req.query.order === 'string' ? req.query.order : 'relevance';
  const order = orderRaw === 'date' || orderRaw === 'viewCount' ? orderRaw : 'relevance';

  const durationRaw = typeof req.query.duration === 'string' ? req.query.duration : 'any';
  const videoDuration = durationRaw === 'medium' || durationRaw === 'long' ? durationRaw : undefined;

  const filterMode = parseFilterMode(req.query.filterMode);
  const minDurationSeconds = FILTER_MIN_SECONDS[filterMode];
  const pageToken = sanitizePageToken(req.query.pageToken);

  const cacheKey = `${tokenKey}:search:${query}:${order}:${videoDuration || 'any'}:${filterMode}:${pageToken || ''}`;
  const cached = getCache(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }

  try {
    const searchData = await ytFetch<{
      items?: Array<{ id?: { videoId?: string } }>;
      nextPageToken?: string;
    }>(
      'search',
      {
        part: 'id',
        type: 'video',
        q: query,
        order,
        videoDuration,
        maxResults: '40',
        pageToken,
      },
      accessToken,
      true
    );

    const videoIds = (searchData.items || [])
      .map((item) => item.id?.videoId)
      .filter((id): id is string => Boolean(id && VIDEO_ID_REGEX.test(id)));

    const hydrated = await hydrateAndFilterVideos(videoIds, accessToken, filterMode, true);

    // Preserve search relevance order unless sorted otherwise
    const orderMap = new Map(videoIds.map((id, idx) => [id, idx]));
    hydrated.items.sort((a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0));

    const payload = {
      items: hydrated.items,
      excludedCount: hydrated.excludedCount,
      nextPageToken: searchData.nextPageToken,
      source: 'search',
      filterMode,
      minDurationSeconds,
    };
    setCache(cacheKey, payload);
    res.json(payload);
  } catch (err) {
    handleApiError(err, res);
  }
});

app.get('/api/youtube/channel/:channelId/videos', optionalAuth, async (req, res) => {
  const accessToken = (res.locals.accessToken as string | null) || null;
  const tokenKey = accessToken ? hashToken(accessToken) : 'public';
  const channelId = String(req.params.channelId || '').trim();
  if (!CHANNEL_ID_REGEX.test(channelId)) {
    res.status(400).json({ error: 'Invalid YouTube channel ID.', reason: 'bad_request' });
    return;
  }

  const filterMode = parseFilterMode(req.query.filterMode);
  const minDurationSeconds = FILTER_MIN_SECONDS[filterMode];
  const pageToken = sanitizePageToken(req.query.pageToken);

  const cacheKey = `${tokenKey}:channel:${channelId}:${filterMode}:${pageToken || ''}`;
  const cached = getCache(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }

  try {
    const channelResp = await ytFetch<{
      items?: Array<{
        id: string;
        snippet?: {
          title?: string;
          description?: string;
          customUrl?: string;
          publishedAt?: string;
          thumbnails?: RawYouTubeThumbnailSet;
        };
        statistics?: {
          subscriberCount?: string;
          videoCount?: string;
        };
        contentDetails?: {
          relatedPlaylists?: { uploads?: string };
        };
      }>;
    }>(
      'channels',
      {
        part: 'snippet,statistics,contentDetails',
        id: channelId,
      },
      accessToken,
      true
    );

    const rawChannel = channelResp.items?.[0];
    if (!rawChannel) {
      res.status(404).json({ error: 'Channel not found.', reason: 'not_found' });
      return;
    }

    const uploadsPlaylistId = rawChannel.contentDetails?.relatedPlaylists?.uploads;
    const channel: FormattedChannel = {
      id: rawChannel.id,
      title: rawChannel.snippet?.title || 'Untitled channel',
      description: rawChannel.snippet?.description || '',
      thumbnail: pickBestAvatar(rawChannel.snippet?.thumbnails),
      subscriberCount: rawChannel.statistics?.subscriberCount
        ? Number(rawChannel.statistics.subscriberCount)
        : undefined,
      videoCount: rawChannel.statistics?.videoCount
        ? Number(rawChannel.statistics.videoCount)
        : undefined,
      customUrl: rawChannel.snippet?.customUrl,
      publishedAt: rawChannel.snippet?.publishedAt,
      uploadsPlaylistId,
    };

    if (!uploadsPlaylistId) {
      res.json({
        channel,
        items: [],
        excludedCount: 0,
        filterMode,
        minDurationSeconds,
      });
      return;
    }

    const playlistResp = await ytFetch<{
      items?: Array<{ contentDetails?: { videoId?: string } }>;
      nextPageToken?: string;
    }>(
      'playlistItems',
      {
        part: 'contentDetails',
        playlistId: uploadsPlaylistId,
        maxResults: '40',
        pageToken,
      },
      accessToken,
      true
    );

    const videoIds = (playlistResp.items || [])
      .map((item) => item.contentDetails?.videoId)
      .filter((id): id is string => Boolean(id && VIDEO_ID_REGEX.test(id)));

    const hydrated = await hydrateAndFilterVideos(videoIds, accessToken, filterMode, true);
    const itemsWithAvatar = hydrated.items.map((v) => ({
      ...v,
      channelAvatar: v.channelAvatar || channel.thumbnail,
    }));

    const payload = {
      channel,
      items: itemsWithAvatar,
      excludedCount: hydrated.excludedCount,
      nextPageToken: playlistResp.nextPageToken,
      source: 'channel',
      filterMode,
      minDurationSeconds,
    };
    setCache(cacheKey, payload);
    res.json(payload);
  } catch (err) {
    handleApiError(err, res);
  }
});

app.get('/api/youtube/video/:videoId', optionalAuth, async (req, res) => {
  const accessToken = (res.locals.accessToken as string | null) || null;
  const videoId = String(req.params.videoId || '').trim();
  if (!VIDEO_ID_REGEX.test(videoId)) {
    res.status(400).json({ error: 'Invalid YouTube video ID.', reason: 'bad_request' });
    return;
  }

  const filterMode = parseFilterMode(req.query.filterMode);
  const minDurationSeconds = FILTER_MIN_SECONDS[filterMode];

  try {
    const data = await ytFetch<{ items?: RawYouTubeVideoItem[] }>(
      'videos',
      {
        part: 'snippet,contentDetails,statistics',
        id: videoId,
      },
      accessToken,
      true
    );

    const raw = data.items?.[0];
    if (!raw) {
      res.status(404).json({ error: 'Video not found or unavailable.', reason: 'not_found' });
      return;
    }

    if (isShortVideo(raw, minDurationSeconds)) {
      res.status(422).json({
        error: 'This video matches your Shorts exclusion rules and will not be played.',
        reason: 'short_excluded',
        isShort: true,
      });
      return;
    }

    const channelId = raw.snippet?.channelId || '';
    let channel: FormattedChannel | null = null;
    const avatarMap = new Map<string, string>();

    if (CHANNEL_ID_REGEX.test(channelId)) {
      try {
        const chData = await ytFetch<{
          items?: Array<{
            id: string;
            snippet?: { title?: string; description?: string; customUrl?: string; thumbnails?: RawYouTubeThumbnailSet };
            statistics?: { subscriberCount?: string; videoCount?: string };
            contentDetails?: { relatedPlaylists?: { uploads?: string } };
          }>;
        }>(
          'channels',
          {
            part: 'snippet,statistics,contentDetails',
            id: channelId,
          },
          accessToken,
          true
        );
        const ch = chData.items?.[0];
        if (ch) {
          const thumb = pickBestAvatar(ch.snippet?.thumbnails);
          if (thumb) avatarMap.set(ch.id, thumb);
          channel = {
            id: ch.id,
            title: ch.snippet?.title || raw.snippet?.channelTitle || 'Unknown channel',
            description: ch.snippet?.description || '',
            thumbnail: thumb,
            subscriberCount: ch.statistics?.subscriberCount ? Number(ch.statistics.subscriberCount) : undefined,
            videoCount: ch.statistics?.videoCount ? Number(ch.statistics.videoCount) : undefined,
            customUrl: ch.snippet?.customUrl,
            uploadsPlaylistId: ch.contentDetails?.relatedPlaylists?.uploads,
          };
        }
      } catch {
        // Channel metadata enrichment is optional
      }
    }

    res.json({
      video: formatVideoItem(raw, avatarMap),
      channel,
    });
  } catch (err) {
    handleApiError(err, res);
  }
});

app.get('/api/youtube/video/:videoId/related', optionalAuth, async (req, res) => {
  const accessToken = (res.locals.accessToken as string | null) || null;
  const videoId = String(req.params.videoId || '').trim();
  const channelId = typeof req.query.channelId === 'string' ? req.query.channelId.trim() : '';
  const uploadsPlaylistId = typeof req.query.uploadsPlaylistId === 'string' ? req.query.uploadsPlaylistId.trim() : '';
  const filterMode = parseFilterMode(req.query.filterMode);
  const minDurationSeconds = FILTER_MIN_SECONDS[filterMode];

  if (!VIDEO_ID_REGEX.test(videoId)) {
    res.status(400).json({ error: 'Invalid video ID.', reason: 'bad_request' });
    return;
  }

  try {
    let targetPlaylistId = /^[a-zA-Z0-9_-]{10,48}$/.test(uploadsPlaylistId) ? uploadsPlaylistId : '';

    if (!targetPlaylistId && CHANNEL_ID_REGEX.test(channelId)) {
      const chResp = await ytFetch<{
        items?: Array<{ contentDetails?: { relatedPlaylists?: { uploads?: string } } }>;
      }>(
        'channels',
        { part: 'contentDetails', id: channelId },
        accessToken,
        true
      );
      targetPlaylistId = chResp.items?.[0]?.contentDetails?.relatedPlaylists?.uploads || '';
    }

    if (targetPlaylistId) {
      const playlistResp = await ytFetch<{
        items?: Array<{ contentDetails?: { videoId?: string } }>;
      }>(
        'playlistItems',
        { part: 'contentDetails', playlistId: targetPlaylistId, maxResults: '25' },
        accessToken,
        true
      );

      const candidateIds = (playlistResp.items || [])
        .map((i) => i.contentDetails?.videoId)
        .filter((id): id is string => Boolean(id && id !== videoId && VIDEO_ID_REGEX.test(id)));

      const hydrated = await hydrateAndFilterVideos(candidateIds, accessToken, filterMode, true);
      res.json({
        items: hydrated.items.slice(0, 12),
        excludedCount: hydrated.excludedCount,
        source: 'channel_related',
        filterMode,
        minDurationSeconds,
      });
      return;
    }

    // Fallback to popular long-form videos (1 quota unit)
    const popular = await ytFetch<{ items?: RawYouTubeVideoItem[] }>(
      'videos',
      { part: 'snippet,contentDetails,statistics', chart: 'mostPopular', maxResults: '30' },
      accessToken,
      true
    );

    const rawItems = (popular.items || []).filter((i) => i.id !== videoId);
    const passing = rawItems.filter((i) => !isShortVideo(i, minDurationSeconds));
    const avatarMap = await fetchChannelAvatars(
      passing.map((v) => v.snippet?.channelId || ''),
      accessToken,
      true
    );

    res.json({
      items: passing.slice(0, 12).map((i) => formatVideoItem(i, avatarMap)),
      excludedCount: rawItems.length - passing.length,
      source: 'popular_related',
      filterMode,
      minDurationSeconds,
    });
  } catch (err) {
    handleApiError(err, res);
  }
});

// Unknown API routes return clean JSON 404
app.all('/api/*', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

async function startServer(): Promise<void> {
  const isProd = process.env.NODE_ENV === 'production';
  const distPath = path.resolve(__dirname, 'dist');
  const publicPath = path.resolve(__dirname, 'public');

  const serveRootAsset = (
    routePath: string,
    fileName: string,
    contentType: string,
    extraHeaders?: Record<string, string>
  ) => {
    app.get(routePath, (_req, res) => {
      const candidates = isProd
        ? [path.join(distPath, fileName), path.join(publicPath, fileName)]
        : [path.join(publicPath, fileName), path.join(distPath, fileName)];

      const resolved = candidates.find((candidate) => fs.existsSync(candidate));
      if (!resolved) {
        res.status(404).type('text/plain').send(`${fileName} not found.`);
        return;
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      if (extraHeaders) {
        for (const [header, value] of Object.entries(extraHeaders)) {
          res.setHeader(header, value);
        }
      }
      res.sendFile(resolved);
    });
  };

  // Serve PWA files explicitly BEFORE Vite middleware or SPA index.html fallback
  serveRootAsset('/pwabuilder-sw.js', 'pwabuilder-sw.js', 'application/javascript; charset=utf-8', {
    'Service-Worker-Allowed': '/',
  });
  serveRootAsset(
    '/manifest.webmanifest',
    'manifest.webmanifest',
    'application/manifest+json; charset=utf-8'
  );
  serveRootAsset('/offline.html', 'offline.html', 'text/html; charset=utf-8');
  serveRootAsset('/privacy', 'privacy.html', 'text/html; charset=utf-8');
  serveRootAsset('/privacy.html', 'privacy.html', 'text/html; charset=utf-8');
  serveRootAsset('/terms', 'terms.html', 'text/html; charset=utf-8');
  serveRootAsset('/terms.html', 'terms.html', 'text/html; charset=utf-8');

  if (!isProd) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });

    // Vite 8 still injects /@vite/client which attempts an HMR WebSocket connection
    // even when hmr and ws are set to false. Preserve all exports (updateStyle, etc.)
    // while removing the unconditional WebSocket connect call.
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result?.code) {
          next();
          return;
        }
        const patched = result.code
          .replace(
            'transport.connect(createHMRHandler(handleMessage));',
            '/* HMR WebSocket disabled */'
          )
          .replace(
            'else throw new SendBeforeConnectError("send was called before connect");',
            'else return;'
          )
          .replace(
            'else throw new SendBeforeConnectError("invoke was called before connect");',
            'else return;'
          );
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(patched);
      } catch (err) {
        next(err);
      }
    });

    app.use(vite.middlewares);
  } else if (fs.existsSync(distPath)) {
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      // Never serve index.html for missing JS/CSS/manifest/map files
      if (/\.(?:js|mjs|css|json|webmanifest|map)$/i.test(req.path)) {
        res.status(404).type('text/plain').send('Asset not found.');
        return;
      }
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Mine YouTube server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
