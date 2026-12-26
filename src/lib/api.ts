import type {
  ChannelVideosResponse,
  FilterMode,
  InterestSignals,
  SearchDurationParam,
  SearchOrder,
  SubscriptionsResponse,
  VideoDetailResponse,
  VideosResponse,
} from '../types/youtube.ts';

export class ApiError extends Error {
  status: number;
  reason: string;

  constructor(message: string, status: number, reason = 'api_error') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.reason = reason;
  }
}

export interface ServerCapabilities {
  publicApiEnabled: boolean;
}

export async function fetchServerCapabilities(signal?: AbortSignal): Promise<ServerCapabilities> {
  try {
    const res = await fetch('/api/auth/capabilities', { signal });
    if (!res.ok) return { publicApiEnabled: false };
    return (await res.json()) as ServerCapabilities;
  } catch {
    return { publicApiEnabled: false };
  }
}

async function apiGet<T>(
  path: string,
  accessToken: string | null,
  params?: Record<string, string | undefined>,
  signal?: AbortSignal
): Promise<T> {
  const url = new URL(path, window.location.origin);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') {
        url.searchParams.set(k, v);
      }
    }
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  const res = await fetch(url.toString(), {
    method: 'GET',
    headers,
    signal,
  });

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    let reason = 'api_error';
    try {
      const data = (await res.json()) as { error?: string; reason?: string };
      if (data?.error) message = data.error;
      if (data?.reason) reason = data.reason;
    } catch {
      // Ignore parse error
    }
    throw new ApiError(message, res.status, reason);
  }

  return (await res.json()) as T;
}

export function fetchHomeFeed(
  token: string | null,
  options: { category: string; filterMode: FilterMode; pageToken?: string },
  signal?: AbortSignal
): Promise<VideosResponse> {
  return apiGet<VideosResponse>(
    '/api/youtube/home',
    token,
    {
      category: options.category,
      filterMode: options.filterMode,
      pageToken: options.pageToken,
    },
    signal
  );
}

export async function fetchPersonalizedHomeFeed(
  token: string | null,
  options: {
    category: string;
    filterMode: FilterMode;
    pageToken?: string;
    seed?: number;
    refresh?: boolean;
    guestId?: string;
    interests?: InterestSignals;
  },
  signal?: AbortSignal
): Promise<VideosResponse> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch('/api/youtube/home', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      category: options.category,
      filterMode: options.filterMode,
      pageToken: options.pageToken,
      seed: options.seed ?? 0,
      refresh: Boolean(options.refresh),
      guestId: options.guestId,
      interests: options.interests,
    }),
    signal,
  });

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    let reason = 'api_error';
    try {
      const data = (await res.json()) as { error?: string; reason?: string };
      if (data?.error) message = data.error;
      if (data?.reason) reason = data.reason;
    } catch {
      // Ignore parse error
    }
    throw new ApiError(message, res.status, reason);
  }

  return (await res.json()) as VideosResponse;
}

export function fetchSubscriptions(
  token: string,
  pageToken?: string,
  signal?: AbortSignal
): Promise<SubscriptionsResponse> {
  return apiGet<SubscriptionsResponse>(
    '/api/youtube/subscriptions',
    token,
    { pageToken },
    signal
  );
}

export function fetchSubscriptionsFeed(
  token: string,
  filterMode: FilterMode,
  signal?: AbortSignal
): Promise<VideosResponse> {
  return apiGet<VideosResponse>(
    '/api/youtube/subscriptions/feed',
    token,
    { filterMode },
    signal
  );
}

export function fetchLikedVideos(
  token: string,
  filterMode: FilterMode,
  signal?: AbortSignal
): Promise<VideosResponse> {
  return apiGet<VideosResponse>(
    '/api/youtube/liked',
    token,
    { filterMode },
    signal
  );
}

export function fetchChannelVideos(
  token: string | null,
  channelId: string,
  filterMode: FilterMode,
  pageToken?: string,
  signal?: AbortSignal
): Promise<ChannelVideosResponse> {
  return apiGet<ChannelVideosResponse>(
    `/api/youtube/channel/${encodeURIComponent(channelId)}/videos`,
    token,
    { filterMode, pageToken },
    signal
  );
}

export function searchVideos(
  token: string | null,
  options: {
    q: string;
    order: SearchOrder;
    duration: SearchDurationParam;
    filterMode: FilterMode;
    pageToken?: string;
  },
  signal?: AbortSignal
): Promise<VideosResponse> {
  return apiGet<VideosResponse>(
    '/api/youtube/search',
    token,
    {
      q: options.q,
      order: options.order,
      duration: options.duration,
      filterMode: options.filterMode,
      pageToken: options.pageToken,
    },
    signal
  );
}

function getBrowserLocaleParams(): { hl: string; gl?: string } {
  try {
    const lang = (navigator.language || 'en').trim();
    const [hlPart, glPart] = lang.split(/[-_]/);
    const hl = hlPart && /^[a-z]{2}$/i.test(hlPart) ? hlPart.toLowerCase() : 'en';
    const gl = glPart && /^[a-z]{2}$/i.test(glPart) ? glPart.toUpperCase() : undefined;
    return { hl, gl };
  } catch {
    return { hl: 'en' };
  }
}

export async function fetchSearchSuggestions(
  query: string,
  signal?: AbortSignal
): Promise<string[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const { hl, gl } = getBrowserLocaleParams();
  const data = await apiGet<{ query: string; suggestions: string[] }>(
    '/api/youtube/suggestions',
    null,
    { q: trimmed, hl, gl },
    signal
  );
  return Array.isArray(data?.suggestions) ? data.suggestions : [];
}

export function fetchVideoDetail(
  token: string | null,
  videoId: string,
  filterMode: FilterMode,
  signal?: AbortSignal
): Promise<VideoDetailResponse> {
  return apiGet<VideoDetailResponse>(
    `/api/youtube/video/${encodeURIComponent(videoId)}`,
    token,
    { filterMode },
    signal
  );
}

export function fetchRelatedVideos(
  token: string | null,
  options: {
    videoId: string;
    channelId?: string;
    uploadsPlaylistId?: string;
    filterMode: FilterMode;
  },
  signal?: AbortSignal
): Promise<VideosResponse> {
  return apiGet<VideosResponse>(
    `/api/youtube/video/${encodeURIComponent(options.videoId)}/related`,
    token,
    {
      channelId: options.channelId,
      uploadsPlaylistId: options.uploadsPlaylistId,
      filterMode: options.filterMode,
    },
    signal
  );
}
