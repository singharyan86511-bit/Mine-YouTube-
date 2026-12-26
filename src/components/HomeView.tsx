import { useEffect, useRef, useState } from 'react';
import { RefreshCw, Film } from 'lucide-react';
import {
  HOME_CATEGORIES,
  FILTER_MODE_META,
  type FilterMode,
  type LikedVideoSummary,
  type PersonalizationMeta,
  type SyncedInterests,
  type VideosResponse,
  type WatchHistoryEntry,
  type YouTubeChannel,
  type YouTubeVideo,
} from '../types/youtube.ts';
import { fetchHomeFeed, fetchPersonalizedHomeFeed } from '../lib/api.ts';
import {
  buildInterestSignals,
  loadSessionCache,
  saveSessionCache,
} from '../lib/format.ts';
import { VideoCard } from './VideoCard.tsx';
import { VideoGridSkeleton } from './VideoSkeleton.tsx';
import { ErrorBanner } from './ErrorBanner.tsx';

interface HomeViewProps {
  token: string | null;
  userId: string;
  history: WatchHistoryEntry[];
  syncedInterests?: SyncedInterests | null;
  likedVideos?: LikedVideoSummary[];
  subscriptions?: YouTubeChannel[];
  syncHydrated?: boolean;
  guestId?: string;
  isGuest?: boolean;
  publicApiEnabled: boolean;
  filterMode: FilterMode;
  onOpenVideo: (video: YouTubeVideo) => void;
  onOpenChannel: (channelId: string) => void;
  onReauth: () => void;
}

export function HomeView({
  token,
  userId,
  history,
  syncedInterests = null,
  likedVideos = [],
  subscriptions = [],
  syncHydrated = false,
  guestId,
  isGuest = false,
  publicApiEnabled,
  filterMode,
  onOpenVideo,
  onOpenChannel,
  onReauth,
}: HomeViewProps) {
  const [category, setCategory] = useState<string>('all');
  const [videos, setVideos] = useState<YouTubeVideo[]>([]);
  const [excludedCount, setExcludedCount] = useState(0);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);
  const [personalization, setPersonalization] = useState<PersonalizationMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [seed, setSeed] = useState(0);
  const [showingCached, setShowingCached] = useState(false);

  const isRefreshRef = useRef(false);
  const seenVideoIdsRef = useRef<string[]>([]);
  const prevUserIdRef = useRef<string>(userId);
  const historyRef = useRef<WatchHistoryEntry[]>(history);
  const syncedInterestsRef = useRef<SyncedInterests | null>(syncedInterests);
  const likedVideosRef = useRef<LikedVideoSummary[]>(likedVideos);
  const subscriptionsRef = useRef<YouTubeChannel[]>(subscriptions);
  historyRef.current = history;
  syncedInterestsRef.current = syncedInterests;
  likedVideosRef.current = likedVideos;
  subscriptionsRef.current = subscriptions;

  const canFetchCategory =
    category === 'subscriptions' ? Boolean(token) : Boolean(token || publicApiEnabled);

  const buildCurrentSignals = (excludeIds: string[]) =>
    buildInterestSignals(
      userId,
      historyRef.current,
      excludeIds,
      !isGuest
        ? {
            interests: syncedInterestsRef.current,
            liked: likedVideosRef.current,
            subscriptions: subscriptionsRef.current,
          }
        : undefined
    );

  // Trigger a fresh fetch once per signed-in session when cloud sync finishes initial hydration
  const syncedSignalKey = !isGuest && syncHydrated
    ? `${userId}:${history.length > 0 ? 1 : 0}:${(syncedInterests?.searches.length || 0) > 0 ? 1 : 0}:${likedVideos.length > 0 ? 1 : 0}:${subscriptions.length > 0 ? 1 : 0}`
    : 'local';

  useEffect(() => {
    if (prevUserIdRef.current !== userId) {
      prevUserIdRef.current = userId;
      seenVideoIdsRef.current = [];
    }
    const cacheKey = `home_${category}_${filterMode}`;
    const isRefresh = isRefreshRef.current;
    isRefreshRef.current = false;

    const cached = isRefresh ? null : loadSessionCache<VideosResponse>(userId, cacheKey);

    if (cached && cached.items.length > 0) {
      setVideos(cached.items);
      setExcludedCount(cached.excludedCount);
      setNextPageToken(cached.nextPageToken);
      setPersonalization(cached.personalization || null);
      setShowingCached(!canFetchCategory);
    } else if (!isRefresh) {
      setVideos([]);
      setExcludedCount(0);
      setNextPageToken(undefined);
      setPersonalization(null);
      setShowingCached(false);
    }

    setError(null);

    if (!canFetchCategory) {
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(!(cached && cached.items.length > 0) || isRefresh);

    const requestPromise =
      category === 'all'
        ? fetchPersonalizedHomeFeed(
            token,
            {
              category,
              filterMode,
              seed,
              refresh: isRefresh,
              guestId,
              interests: buildCurrentSignals(isRefresh ? seenVideoIdsRef.current : []),
            },
            controller.signal
          )
        : fetchHomeFeed(token, { category, filterMode }, controller.signal);

    requestPromise
      .then((res) => {
        setVideos(res.items);
        setExcludedCount(res.excludedCount);
        setNextPageToken(res.nextPageToken);
        setPersonalization(res.personalization || null);
        setShowingCached(false);
        const mergedSeen = Array.from(
          new Set([...res.items.map((v) => v.id), ...seenVideoIdsRef.current])
        ).slice(0, 40);
        seenVideoIdsRef.current = mergedSeen;
        saveSessionCache(userId, cacheKey, res);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        // Keep cached real videos visible if background refresh fails
        if (cached && cached.items.length > 0) {
          setShowingCached(true);
        } else {
          setError(err);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [token, userId, guestId, isGuest, canFetchCategory, category, filterMode, seed, syncedSignalKey]);

  const handleRefresh = () => {
    if (!canFetchCategory) {
      onReauth();
      return;
    }
    isRefreshRef.current = true;
    setSeed((s) => s + 1);
  };

  const handleLoadMore = async () => {
    if (!nextPageToken || loadingMore) return;
    if (!canFetchCategory) {
      onReauth();
      return;
    }
    setLoadingMore(true);
    try {
      const res =
        category === 'all'
          ? await fetchPersonalizedHomeFeed(token, {
              category,
              filterMode,
              pageToken: nextPageToken,
              seed,
              refresh: false,
              guestId,
              interests: buildCurrentSignals(seenVideoIdsRef.current),
            })
          : await fetchHomeFeed(token, {
              category,
              filterMode,
              pageToken: nextPageToken,
            });
      setVideos((prev) => {
        const seen = new Set(prev.map((v) => v.id));
        const added = res.items.filter((v) => !seen.has(v.id));
        seenVideoIdsRef.current = Array.from(
          new Set([...seenVideoIdsRef.current, ...added.map((v) => v.id)])
        ).slice(0, 40);
        return [...prev, ...added];
      });
      setExcludedCount((prev) => prev + res.excludedCount);
      setNextPageToken(res.nextPageToken);
    } catch (err) {
      setError(err);
    } finally {
      setLoadingMore(false);
    }
  };

  const personalizationLabel =
    category === 'all' && personalization
      ? personalization.isPersonalized
        ? personalization.isGuest
          ? `Guest feed · based on ${personalization.basis.join(', ')}`
          : `Synced feed · based on ${personalization.basis.join(', ')}`
        : personalization.isGuest || isGuest
          ? 'Guest explore feed'
          : 'Synced account explore'
      : null;

  return (
    <div className="space-y-6">
      {/* Category bar */}
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 overflow-x-auto pb-1 -mx-1 px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {HOME_CATEGORIES.map((cat) => {
            const active = category === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => setCategory(cat.id)}
                className={`px-3.5 py-1.5 rounded-lg text-sm font-medium whitespace-nowrap shrink-0 transition-colors min-h-[36px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#ff2e43] ${
                  active
                    ? 'bg-slate-900 text-white dark:bg-white dark:text-[#0b0c0e]'
                    : 'bg-slate-200/70 text-slate-700 hover:bg-slate-200 dark:bg-white/[0.06] dark:text-slate-300 dark:hover:bg-white/[0.11]'
                }`}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={handleRefresh}
          title={canFetchCategory ? 'Refresh feed' : 'Sync YouTube'}
          aria-label={canFetchCategory ? 'Refresh feed' : 'Sync YouTube'}
          className="inline-flex items-center justify-center w-9 h-9 rounded-lg text-slate-500 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-white/[0.07] hover:text-slate-900 dark:hover:text-white transition-colors shrink-0"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Quiet filter summary line (zero pills) */}
      {!loading && !error && videos.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
          <span>{FILTER_MODE_META[filterMode].label}</span>
          <span aria-hidden="true">·</span>
          <span>{videos.length} long-form videos</span>
          {personalizationLabel && (
            <>
              <span aria-hidden="true">·</span>
              <span>{personalizationLabel}</span>
            </>
          )}
          {excludedCount > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span>
                {excludedCount} {excludedCount === 1 ? 'Short' : 'Shorts'} excluded by server filter
              </span>
            </>
          )}
          {showingCached && (
            <>
              <span aria-hidden="true">·</span>
              <span>Saved feed</span>
            </>
          )}
        </div>
      )}

      {loading && <VideoGridSkeleton count={12} />}

      {!loading && error != null && (
        <ErrorBanner
          error={error}
          onRetry={handleRefresh}
          onReauth={onReauth}
        />
      )}

      {!loading && !error && videos.length === 0 && !canFetchCategory && (
        <div className="rounded-2xl border border-dashed border-slate-300 dark:border-white/[0.12] p-10 text-center space-y-3 max-w-xl mx-auto my-8">
          <Film className="w-8 h-8 text-slate-400 mx-auto" />
          <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
            {category === 'subscriptions'
              ? 'Sync YouTube for your subscriptions feed'
              : 'Sync YouTube to load fresh videos'}
          </h2>
          <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
            Your saved videos and Watch History stay available anytime. Tap below to refresh this
            category.
          </p>
          <button
            type="button"
            onClick={onReauth}
            className="mt-2 px-4 py-2 rounded-lg bg-[#ff2e43] hover:bg-[#e52036] text-white text-sm font-medium transition-colors"
          >
            Sync YouTube
          </button>
        </div>
      )}

      {!loading && !error && videos.length === 0 && canFetchCategory && (
        <div className="rounded-2xl border border-dashed border-slate-300 dark:border-white/[0.12] p-10 text-center space-y-3 max-w-xl mx-auto my-8">
          <Film className="w-8 h-8 text-slate-400 mx-auto" />
          <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
            No long-form videos found
          </h2>
          <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
            {category === 'subscriptions'
              ? 'None of your top subscribed channels had recent videos passing your current filter threshold.'
              : 'Try switching categories or choosing a wider duration filter.'}
          </p>
          {category === 'subscriptions' && (
            <button
              type="button"
              onClick={() => setCategory('all')}
              className="mt-2 px-4 py-2 rounded-lg bg-[#ff2e43] hover:bg-[#e52036] text-white text-sm font-medium transition-colors"
            >
              Browse For You
            </button>
          )}
        </div>
      )}

      {!loading && !error && videos.length > 0 && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-x-5 gap-y-8">
            {videos.map((video) => (
              <VideoCard
                key={video.id}
                video={video}
                onOpenVideo={onOpenVideo}
                onOpenChannel={onOpenChannel}
              />
            ))}
          </div>

          {nextPageToken && canFetchCategory && (
            <div className="pt-6 pb-2 flex justify-center">
              <button
                type="button"
                onClick={handleLoadMore}
                disabled={loadingMore}
                className="px-6 py-2.5 rounded-xl bg-slate-200/80 dark:bg-white/[0.07] hover:bg-slate-300/80 dark:hover:bg-white/[0.12] text-sm font-medium text-slate-900 dark:text-white transition-colors disabled:opacity-60 min-h-[44px]"
              >
                {loadingMore ? 'Loading more…' : 'Load more videos'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
