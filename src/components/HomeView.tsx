import { useEffect, useState } from 'react';
import { RefreshCw, Film } from 'lucide-react';
import {
  HOME_CATEGORIES,
  FILTER_MODE_META,
  type FilterMode,
  type VideosResponse,
  type YouTubeVideo,
} from '../types/youtube.ts';
import { fetchHomeFeed } from '../lib/api.ts';
import { loadSessionCache, saveSessionCache } from '../lib/format.ts';
import { VideoCard } from './VideoCard.tsx';
import { VideoGridSkeleton } from './VideoSkeleton.tsx';
import { ErrorBanner } from './ErrorBanner.tsx';

interface HomeViewProps {
  token: string | null;
  userId: string;
  publicApiEnabled: boolean;
  filterMode: FilterMode;
  onOpenVideo: (video: YouTubeVideo) => void;
  onOpenChannel: (channelId: string) => void;
  onReauth: () => void;
}

export function HomeView({
  token,
  userId,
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
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [showingCached, setShowingCached] = useState(false);

  const canFetchCategory =
    category === 'subscriptions' ? Boolean(token) : Boolean(token || publicApiEnabled);

  useEffect(() => {
    const cacheKey = `home_${category}_${filterMode}`;
    const cached = loadSessionCache<VideosResponse>(userId, cacheKey);

    if (cached && cached.items.length > 0) {
      setVideos(cached.items);
      setExcludedCount(cached.excludedCount);
      setNextPageToken(cached.nextPageToken);
      setShowingCached(!canFetchCategory);
    } else {
      setVideos([]);
      setExcludedCount(0);
      setNextPageToken(undefined);
      setShowingCached(false);
    }

    setError(null);

    if (!canFetchCategory) {
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(!(cached && cached.items.length > 0) || refreshKey > 0);

    fetchHomeFeed(token, { category, filterMode }, controller.signal)
      .then((res) => {
        setVideos(res.items);
        setExcludedCount(res.excludedCount);
        setNextPageToken(res.nextPageToken);
        setShowingCached(false);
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
  }, [token, userId, canFetchCategory, category, filterMode, refreshKey]);

  const handleLoadMore = async () => {
    if (!nextPageToken || loadingMore) return;
    if (!canFetchCategory) {
      onReauth();
      return;
    }
    setLoadingMore(true);
    try {
      const res = await fetchHomeFeed(token, {
        category,
        filterMode,
        pageToken: nextPageToken,
      });
      setVideos((prev) => {
        const seen = new Set(prev.map((v) => v.id));
        return [...prev, ...res.items.filter((v) => !seen.has(v.id))];
      });
      setExcludedCount((prev) => prev + res.excludedCount);
      setNextPageToken(res.nextPageToken);
    } catch (err) {
      setError(err);
    } finally {
      setLoadingMore(false);
    }
  };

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
          onClick={() => {
            if (!canFetchCategory) {
              onReauth();
              return;
            }
            setRefreshKey((k) => k + 1);
          }}
          title={canFetchCategory ? 'Refresh feed' : 'Sync YouTube'}
          aria-label={canFetchCategory ? 'Refresh feed' : 'Sync YouTube'}
          className="hidden sm:inline-flex items-center justify-center w-9 h-9 rounded-lg text-slate-500 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-white/[0.07] hover:text-slate-900 dark:hover:text-white transition-colors shrink-0"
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
          onRetry={() => setRefreshKey((k) => k + 1)}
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
