import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Menu,
  Search,
  SlidersHorizontal,
  Moon,
  Sun,
  LogOut,
  Check,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import {
  FILTER_MODE_META,
  type FilterMode,
  type LikedVideoSummary,
  type NavSection,
  type SyncedInterests,
  type WatchHistoryEntry,
  type YouTubeChannel,
  type YouTubeVideo,
} from './types/youtube.ts';
import { googleSignIn, initAuth, logout } from './lib/auth.ts';
import { fetchLikedVideos, fetchServerCapabilities, fetchSubscriptions } from './lib/api.ts';
import {
  clearUserSessionCaches,
  clearWatchHistory,
  extractRealKeywords,
  getOrCreateGuestSessionId,
  loadFilterMode,
  loadSessionCache,
  loadTheme,
  loadWatchHistory,
  recordChannelInterest,
  recordSearchInterest,
  recordVideoInterest,
  removeWatchHistoryEntry,
  saveFilterMode,
  saveSessionCache,
  saveTheme,
  saveWatchHistoryEntry,
} from './lib/format.ts';
import {
  clearSyncedWatchHistory,
  ensureUserProfile,
  removeSyncedWatchHistoryEntry,
  resetEnsuredProfileCache,
  subscribeInterests,
  subscribeLikedVideos,
  subscribeSubscriptions,
  subscribeUserProfile,
  subscribeWatchHistory,
  syncInterestEntry,
  syncLikedVideos,
  syncSubscriptionsList,
  syncUserFilterMode,
  syncWatchHistoryEntry,
} from './lib/firestoreSync.ts';
import { BrandMark } from './components/BrandMark.tsx';
import { SignedOutLanding } from './components/SignedOutLanding.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { MobileBottomNav } from './components/MobileBottomNav.tsx';
import { HomeView } from './components/HomeView.tsx';
import { SearchView } from './components/SearchView.tsx';
import { SubscriptionsView } from './components/SubscriptionsView.tsx';
import { HistoryView } from './components/HistoryView.tsx';
import { WatchView } from './components/WatchView.tsx';
import { Avatar } from './components/Avatar.tsx';
import { PWAInstallButton } from './components/PWAInstallButton.tsx';
import { OfflineBanner } from './components/OfflineBanner.tsx';
import { SearchAutocomplete } from './components/SearchAutocomplete.tsx';

const FILTER_ORDER: FilterMode[] = ['strict', 'standard', 'medium', 'long'];

export default function App() {
  // Auth state
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [needsAuth, setNeedsAuth] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [publicApiEnabled, setPublicApiEnabled] = useState(false);

  // UI preferences
  const [theme, setTheme] = useState<'dark' | 'light'>(() => loadTheme());
  const [filterMode, setFilterMode] = useState<FilterMode>(() => loadFilterMode());
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);

  // Navigation state
  const [activeSection, setActiveSection] = useState<NavSection>('home');
  const [searchQuery, setSearchQuery] = useState('');
  const [headerSearchInput, setHeaderSearchInput] = useState('');
  const [activeChannelId, setActiveChannelId] = useState<string | null>(null);
  const [activeVideo, setActiveVideo] = useState<{ id: string; initial?: YouTubeVideo | null } | null>(null);

  // Shared Subscriptions state
  const [subscriptions, setSubscriptions] = useState<YouTubeChannel[]>([]);
  const [subsLoading, setSubsLoading] = useState(false);
  const [subsError, setSubsError] = useState<unknown>(null);
  const [subsNextPageToken, setSubsNextPageToken] = useState<string | undefined>(undefined);
  const [loadingMoreSubs, setLoadingMoreSubs] = useState(false);

  // Unique isolated session ID for guest browsing personalization & history
  const [guestSessionId] = useState<string>(() => getOrCreateGuestSessionId());
  const effectiveUserId = user?.uid || guestSessionId;

  // Local Watch History state (scoped strictly per Google UID or unique guest session)
  const [history, setHistory] = useState<WatchHistoryEntry[]>([]);
  // Cross-device Firestore sync state (strictly for signed-in Google accounts; never used by guests)
  const [syncedInterests, setSyncedInterests] = useState<SyncedInterests | null>(null);
  const [likedVideos, setLikedVideos] = useState<LikedVideoSummary[]>([]);
  const [syncHydrated, setSyncHydrated] = useState(false);

  const hasLiveTokenRef = useRef(false);
  hasLiveTokenRef.current = Boolean(token);
  const filterModeRef = useRef<FilterMode>(filterMode);
  filterModeRef.current = filterMode;
  const likedSyncTokenRef = useRef<string | null>(null);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  const profileMenuRef = useRef<HTMLDivElement>(null);

  // Apply theme class to document root
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('dark', theme === 'dark');
    saveTheme(theme);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', theme === 'dark' ? '#0b0c0e' : '#f8f9fa');
    }
  }, [theme]);

  // Persist filter preference
  useEffect(() => {
    saveFilterMode(filterMode);
  }, [filterMode]);

  // Close menus on outside click / Escape
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (filterMenuRef.current && !filterMenuRef.current.contains(e.target as Node)) {
        setFilterMenuOpen(false);
      }
      if (profileMenuRef.current && !profileMenuRef.current.contains(e.target as Node)) {
        setProfileMenuOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setFilterMenuOpen(false);
        setProfileMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', handleClick);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('mousedown', handleClick);
      window.removeEventListener('keydown', handleKey);
    };
  }, []);

  // Initialize auth listener
  useEffect(() => {
    const unsubscribe = initAuth(
      (signedInUser, accessToken) => {
        setUser(signedInUser);
        setToken(accessToken);
        setNeedsAuth(false);
        setIsCheckingAuth(false);
      },
      (signedInUser) => {
        // Keep the user recognized inside Mine YouTube so Watch History stays available
        // and reconnecting YouTube only takes one quick tap.
        setUser(signedInUser);
        setToken(null);
        setNeedsAuth(false);
        setIsCheckingAuth(false);
      },
      () => {
        setUser(null);
        setToken(null);
        setNeedsAuth(true);
        setIsCheckingAuth(false);
      }
    );
    return unsubscribe;
  }, []);

  // Check whether the server has a public YouTube Data API key configured
  useEffect(() => {
    const controller = new AbortController();
    void fetchServerCapabilities(controller.signal).then((caps) => {
      if (!controller.signal.aborted) {
        setPublicApiEnabled(caps.publicApiEnabled);
      }
    });
    return () => controller.abort();
  }, []);

  // Load isolated watch history (per UID or guest session) and cached subscriptions (UID only)
  useEffect(() => {
    setHistory(loadWatchHistory(effectiveUserId));
    if (user?.uid) {
      const cachedSubs = loadSessionCache<YouTubeChannel[]>(user.uid, 'subscriptions');
      setSubscriptions(cachedSubs && cachedSubs.length > 0 ? cachedSubs : []);
    } else {
      setSubscriptions([]);
      setSyncedInterests(null);
      setLikedVideos([]);
      setSyncHydrated(false);
      likedSyncTokenRef.current = null;
    }
  }, [effectiveUserId, user?.uid]);

  // Real-time cross-device Firestore sync for signed-in Google accounts ONLY (never guests)
  useEffect(() => {
    const uid = user?.uid;
    if (!uid || !user?.emailVerified) {
      setSyncedInterests(null);
      setLikedVideos([]);
      setSyncHydrated(false);
      return;
    }

    let cancelled = false;
    setSyncHydrated(false);
    const unsubs: Array<() => void> = [];
    const hydratedFlags = { history: false, interests: false, liked: false, subs: false };
    const markHydrated = (key: keyof typeof hydratedFlags) => {
      hydratedFlags[key] = true;
      if (!cancelled && hydratedFlags.history && hydratedFlags.interests && hydratedFlags.liked && hydratedFlags.subs) {
        setSyncHydrated(true);
      }
    };

    void ensureUserProfile(uid, filterModeRef.current)
      .then(() => {
        if (cancelled) return;

        unsubs.push(
          subscribeUserProfile(uid, (remoteFilterMode) => {
            if (!cancelled) {
              setFilterMode(remoteFilterMode);
            }
          })
        );

        unsubs.push(
          subscribeWatchHistory(
            uid,
            (entries) => {
              if (cancelled) return;
              setHistory(entries);
              saveSessionCache(uid, 'synced_history_count', entries.length);
              markHydrated('history');
            },
            () => markHydrated('history')
          )
        );

        unsubs.push(
          subscribeInterests(
            uid,
            (interests) => {
              if (cancelled) return;
              setSyncedInterests(interests);
              markHydrated('interests');
            },
            () => markHydrated('interests')
          )
        );

        unsubs.push(
          subscribeLikedVideos(
            uid,
            (liked) => {
              if (cancelled) return;
              setLikedVideos(liked);
              markHydrated('liked');
            },
            () => markHydrated('liked')
          )
        );

        unsubs.push(
          subscribeSubscriptions(
            uid,
            (channels) => {
              if (cancelled) return;
              // Hydrate subscriptions from Firestore on another device before live OAuth list arrives
              if (channels.length > 0 && !hasLiveTokenRef.current) {
                setSubscriptions(channels);
                saveSessionCache(uid, 'subscriptions', channels);
              } else if (channels.length > 0) {
                setSubscriptions((prev) => (prev.length === 0 ? channels : prev));
              }
              markHydrated('subs');
            },
            () => markHydrated('subs')
          )
        );
      })
      .catch(() => {
        if (!cancelled) setSyncHydrated(true);
      });

    return () => {
      cancelled = true;
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {
          // Ignore teardown error
        }
      }
    };
  }, [user?.uid, user?.emailVerified]);

  // Fetch user's YouTube subscriptions once a fresh token is available & sync to Firestore
  const loadSubscriptions = useCallback(
    async (accessToken: string, uid?: string, signal?: AbortSignal) => {
      setSubsLoading(true);
      setSubsError(null);
      try {
        const res = await fetchSubscriptions(accessToken, undefined, signal);
        setSubscriptions(res.items);
        setSubsNextPageToken(res.nextPageToken);
        if (uid) {
          saveSessionCache(uid, 'subscriptions', res.items);
          void syncSubscriptionsList(uid, res.items).catch(() => {});
        }
      } catch (err) {
        if (signal?.aborted) return;
        setSubsError(err);
      } finally {
        if (!signal?.aborted) setSubsLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    if (!token || needsAuth) return;
    const controller = new AbortController();
    void loadSubscriptions(token, user?.uid, controller.signal);
    return () => controller.abort();
  }, [token, needsAuth, user?.uid, loadSubscriptions]);

  // Sync user's liked long-form YouTube videos to Firestore once per OAuth token
  useEffect(() => {
    const uid = user?.uid;
    if (!token || !uid || needsAuth || likedSyncTokenRef.current === `${uid}:${token}`) return;
    likedSyncTokenRef.current = `${uid}:${token}`;
    const controller = new AbortController();
    void fetchLikedVideos(token, filterModeRef.current, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || res.items.length === 0) return;
        void syncLikedVideos(uid, res.items).catch(() => {});
      })
      .catch(() => {
        // Non-blocking: recommendations still work without liked-video cache
      });
    return () => controller.abort();
  }, [token, user?.uid, needsAuth]);

  const handleLoadMoreSubs = async () => {
    if (!token || !subsNextPageToken || loadingMoreSubs) return;
    setLoadingMoreSubs(true);
    try {
      const res = await fetchSubscriptions(token, subsNextPageToken);
      setSubscriptions((prev) => {
        const seen = new Set(prev.map((c) => c.id));
        const merged = [...prev, ...res.items.filter((c) => !seen.has(c.id))];
        if (user?.uid) {
          saveSessionCache(user.uid, 'subscriptions', merged);
          void syncSubscriptionsList(user.uid, res.items).catch(() => {});
        }
        return merged;
      });
      setSubsNextPageToken(res.nextPageToken);
    } catch (err) {
      setSubsError(err);
    } finally {
      setLoadingMoreSubs(false);
    }
  };

  const handleLogin = async (options?: { forceAccountPicker?: boolean }) => {
    setIsLoggingIn(true);
    setAuthNotice(null);
    try {
      const result = await googleSignIn({
        loginHint: options?.forceAccountPicker ? undefined : user?.email || undefined,
        forceAccountPicker: options?.forceAccountPicker,
      });
      setUser(result.user);
      setToken(result.accessToken);
      setNeedsAuth(false);
    } catch (err) {
      const msg =
        err instanceof Error && err.message.includes('popup')
          ? 'Sign-in pop-up was blocked or closed. Please allow pop-ups and try again.'
          : 'Sign-in was cancelled or could not complete. Please try again.';
      setAuthNotice(msg);
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleSignOut = async () => {
    setProfileMenuOpen(false);
    if (user?.uid) {
      clearUserSessionCaches(user.uid);
    }
    resetEnsuredProfileCache();
    likedSyncTokenRef.current = null;
    await logout();
    setSubscriptions([]);
    setSubsNextPageToken(undefined);
    setSyncedInterests(null);
    setLikedVideos([]);
    setSyncHydrated(false);
    setHistory(loadWatchHistory(guestSessionId));
    setActiveVideo(null);
    setActiveChannelId(null);
    setActiveSection('home');
    setToken(null);
    setUser(null);
    setNeedsAuth(true);
  };

  const handleSelectSection = (section: NavSection) => {
    setActiveVideo(null);
    if (section !== 'subscriptions') {
      setActiveChannelId(null);
    } else if (activeSection === 'subscriptions') {
      setActiveChannelId(null);
    }
    setActiveSection(section);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenChannel = (channelId: string) => {
    if (user?.uid) {
      void syncInterestEntry(user.uid, 'channel', channelId, '', 1).catch(() => {});
    } else {
      recordChannelInterest(effectiveUserId, channelId);
    }
    setActiveVideo(null);
    setActiveChannelId(channelId);
    setActiveSection('subscriptions');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenVideo = (video: YouTubeVideo) => {
    setActiveVideo({ id: video.id, initial: video });
  };

  const handleVideoLoaded = useCallback(
    (verifiedVideo: YouTubeVideo) => {
      if (user?.uid) {
        setHistory((prev) => {
          const rest = prev.filter((e) => e.video.id !== verifiedVideo.id);
          return [{ video: verifiedVideo, watchedAt: new Date().toISOString() }, ...rest].slice(0, 60);
        });
        void syncWatchHistoryEntry(user.uid, verifiedVideo).catch(() => {});
        if (verifiedVideo.channelId) {
          void syncInterestEntry(user.uid, 'channel', verifiedVideo.channelId, verifiedVideo.channelTitle, 2).catch(() => {});
        }
        for (const kw of extractRealKeywords(verifiedVideo.title || '', verifiedVideo.tags || []).slice(0, 3)) {
          void syncInterestEntry(user.uid, 'topic', kw, kw, 1).catch(() => {});
        }
      } else {
        const updated = saveWatchHistoryEntry(effectiveUserId, verifiedVideo);
        recordVideoInterest(effectiveUserId, verifiedVideo);
        setHistory(updated);
      }
    },
    [effectiveUserId, user?.uid]
  );

  const handleRemoveHistory = (videoId: string) => {
    if (user?.uid) {
      setHistory((prev) => prev.filter((e) => e.video.id !== videoId));
      void removeSyncedWatchHistoryEntry(user.uid, videoId).catch(() => {});
    } else {
      setHistory(removeWatchHistoryEntry(effectiveUserId, videoId));
    }
  };

  const handleClearHistory = () => {
    if (user?.uid) {
      setHistory([]);
      void clearSyncedWatchHistory(user.uid).catch(() => {});
    } else {
      clearWatchHistory(effectiveUserId);
      setHistory([]);
    }
  };

  const persistSearchInterest = useCallback(
    (rawQuery: string) => {
      const trimmed = rawQuery.trim();
      if (trimmed.length < 2) return;
      if (user?.uid) {
        void syncInterestEntry(user.uid, 'search', trimmed, trimmed, 1).catch(() => {});
      } else {
        recordSearchInterest(effectiveUserId, trimmed);
      }
    },
    [effectiveUserId, user?.uid]
  );

  const handleHeaderSearchSubmit = (rawQuery: string) => {
    const trimmed = rawQuery.trim();
    if (!trimmed) {
      handleSelectSection('search');
      return;
    }
    persistSearchInterest(trimmed);
    setHeaderSearchInput(trimmed);
    setSearchQuery(trimmed);
    setActiveVideo(null);
    setActiveSection('search');
  };

  if (isCheckingAuth) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#f8f9fa] dark:bg-[#0b0c0e] text-slate-600 dark:text-slate-300">
        <div className="flex items-center gap-3 text-sm">
          <Loader2 className="w-4 h-4 animate-spin text-[#ff2e43]" />
          <span>Checking Google session…</span>
        </div>
      </div>
    );
  }

  if (needsAuth || !user) {
    if (!publicApiEnabled) {
      return (
        <SignedOutLanding
          onSignIn={() => void handleLogin({ forceAccountPicker: true })}
          isSigningIn={isLoggingIn}
          notice={authNotice}
        />
      );
    }
  }

  const showSyncButton = !token;

  return (
    <div className="min-h-screen flex flex-col bg-[#f8f9fa] dark:bg-[#0b0c0e] text-slate-900 dark:text-[#f2f4f7]">
      {/* Sticky Top Header */}
      <header className="sticky top-0 z-30 h-14 md:h-16 border-b border-slate-200/80 dark:border-white/[0.06] bg-[#f8f9fa]/95 dark:bg-[#0b0c0e]/95 backdrop-blur-md">
        <div className="h-full px-3.5 sm:px-5 flex items-center justify-between gap-4">
          {/* Zone 1: Menu + Single-line Brand */}
          <div className="flex items-center gap-2.5 sm:gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setSidebarCollapsed((c) => !c)}
              aria-label="Toggle navigation sidebar"
              className="hidden md:inline-flex items-center justify-center w-9 h-9 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-white/[0.07] transition-colors"
            >
              <Menu className="w-5 h-5" />
            </button>
            <button
              type="button"
              onClick={() => handleSelectSection('home')}
              className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#ff2e43] rounded-lg"
            >
              <span className="hidden sm:inline-flex">
                <BrandMark />
              </span>
              <span className="inline-flex sm:hidden">
                <BrandMark compact />
              </span>
            </button>
          </div>

          {/* Zone 2: Centered Search Bar with live autocomplete (tablet/desktop) */}
          <div className="hidden sm:flex flex-1 max-w-xl mx-auto">
            <SearchAutocomplete
              variant="header"
              value={headerSearchInput}
              onChange={setHeaderSearchInput}
              onSubmit={handleHeaderSearchSubmit}
              onClear={() => setHeaderSearchInput('')}
              showClearButton
              placeholder="Search regular videos…"
              ariaLabel="Search YouTube videos without Shorts"
            />
          </div>

          {/* Zone 3: Sync + Install + Filter Selector + Account Menu */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {showSyncButton && (
              <button
                type="button"
                disabled={isLoggingIn}
                onClick={() => void handleLogin()}
                title="Refresh live YouTube feed"
                className="inline-flex items-center gap-1.5 h-9 px-2.5 sm:px-3 rounded-lg bg-[#ff2e43] hover:bg-[#e52036] text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoggingIn ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">{isLoggingIn ? 'Syncing…' : 'Sync'}</span>
              </button>
            )}
            <div className="hidden sm:flex">
              <PWAInstallButton variant="header" />
            </div>
            <button
              type="button"
              onClick={() => handleSelectSection('search')}
              aria-label="Search"
              className="sm:hidden inline-flex items-center justify-center w-10 h-10 rounded-full text-slate-700 dark:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-white/[0.08]"
            >
              <Search className="w-5 h-5" />
            </button>

            {/* Shorts Filter Mode Menu */}
            <div className="relative" ref={filterMenuRef}>
              <button
                type="button"
                onClick={() => {
                  setFilterMenuOpen((o) => !o);
                  setProfileMenuOpen(false);
                }}
                aria-expanded={filterMenuOpen}
                aria-label="Shorts filter mode"
                className="inline-flex items-center gap-1.5 h-9 px-2.5 sm:px-3 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-white/[0.08] transition-colors whitespace-nowrap shrink-0 min-h-[40px] sm:min-h-[36px]"
              >
                <SlidersHorizontal className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                <span className="font-mono tabular-nums">{FILTER_MODE_META[filterMode].shortLabel}</span>
              </button>

              {filterMenuOpen && (
                <div className="absolute right-0 mt-2 w-72 rounded-2xl bg-white dark:bg-[#16191f] border border-slate-200 dark:border-white/[0.09] shadow-2xl p-2 z-50">
                  <div className="px-3 py-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                    Server-side Shorts filter
                  </div>
                  <div className="space-y-0.5">
                    {FILTER_ORDER.map((mode) => {
                      const meta = FILTER_MODE_META[mode];
                      const selected = filterMode === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => {
                            setFilterMode(mode);
                            setFilterMenuOpen(false);
                            if (user?.uid) {
                              void syncUserFilterMode(user.uid, mode).catch(() => {});
                            }
                          }}
                          className={`w-full text-left px-3 py-2.5 rounded-xl transition-colors flex items-start justify-between gap-2 ${
                            selected
                              ? 'bg-slate-100 dark:bg-white/[0.08]'
                              : 'hover:bg-slate-100/70 dark:hover:bg-white/[0.04]'
                          }`}
                        >
                          <div className="space-y-0.5">
                            <div className="text-sm font-medium text-slate-900 dark:text-white">
                              {meta.label}
                            </div>
                            <p className="text-xs text-slate-500 dark:text-slate-400 leading-snug">
                              {meta.description}
                            </p>
                          </div>
                          {selected && <Check className="w-4 h-4 text-[#ff2e43] shrink-0 mt-0.5" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Profile & Theme Menu */}
            <div className="relative" ref={profileMenuRef}>
              <button
                type="button"
                onClick={() => {
                  setProfileMenuOpen((o) => !o);
                  setFilterMenuOpen(false);
                }}
                aria-expanded={profileMenuOpen}
                aria-label="Account menu"
                className="rounded-full p-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#ff2e43] min-h-[40px] min-w-[40px] flex items-center justify-center"
              >
                <Avatar
                  src={user?.photoURL || undefined}
                  name={user?.displayName || user?.email || 'Guest'}
                  size="sm"
                />
              </button>

              {profileMenuOpen && (
                <div className="absolute right-0 mt-2 w-64 rounded-2xl bg-white dark:bg-[#16191f] border border-slate-200 dark:border-white/[0.09] shadow-2xl p-2 z-50">
                  <div className="flex items-center gap-3 px-3 py-2.5 border-b border-slate-200 dark:border-white/[0.07] mb-1.5">
                    <Avatar
                      src={user?.photoURL || undefined}
                      name={user?.displayName || user?.email || 'Guest'}
                      size="md"
                    />
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                        {user?.displayName || (user ? 'Google Account' : 'Guest')}
                      </div>
                      {user?.email && (
                        <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                          {user.email}
                        </div>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
                    className="w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-sm text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-white/[0.06] transition-colors"
                  >
                    <span className="flex items-center gap-2.5">
                      {theme === 'dark' ? (
                        <Sun className="w-4 h-4 text-slate-400" />
                      ) : (
                        <Moon className="w-4 h-4 text-slate-500" />
                      )}
                      <span>Appearance</span>
                    </span>
                    <span className="text-xs text-slate-500 dark:text-slate-400">
                      {theme === 'dark' ? 'Dark' : 'Light'}
                    </span>
                  </button>

                  <PWAInstallButton
                    variant="menu"
                    onAction={() => setProfileMenuOpen(false)}
                  />

                  {user ? (
                    <button
                      type="button"
                      onClick={() => void handleSignOut()}
                      className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-sm text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 transition-colors"
                    >
                      <LogOut className="w-4 h-4" />
                      <span>Sign out</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setProfileMenuOpen(false);
                        void handleLogin({ forceAccountPicker: true });
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-sm text-[#ff2e43] hover:bg-rose-500/10 transition-colors"
                    >
                      <RefreshCw className="w-4 h-4" />
                      <span>Connect YouTube</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* Main Responsive Shell */}
      <div className="flex-1 flex min-w-0">
        <Sidebar
          activeSection={activeSection}
          onSelectSection={handleSelectSection}
          subscriptions={subscriptions}
          activeChannelId={activeChannelId}
          onSelectChannel={handleOpenChannel}
          collapsed={sidebarCollapsed}
        />

        <main className="flex-1 min-w-0 px-4 sm:px-6 lg:px-8 py-5 sm:py-6 pb-24 md:pb-12">
          <div className="max-w-[1600px] mx-auto">
            {activeSection === 'history' && !activeVideo ? (
              <HistoryView
                entries={history}
                onOpenVideo={handleOpenVideo}
                onOpenChannel={handleOpenChannel}
                onRemoveEntry={handleRemoveHistory}
                onClearAll={handleClearHistory}
              />
            ) : activeVideo ? (
              <WatchView
                videoId={activeVideo.id}
                initialVideo={activeVideo.initial}
                token={token}
                publicApiEnabled={publicApiEnabled}
                filterMode={filterMode}
                onBack={() => setActiveVideo(null)}
                onOpenVideo={handleOpenVideo}
                onOpenChannel={handleOpenChannel}
                onVideoLoaded={handleVideoLoaded}
                onReauth={() => void handleLogin()}
              />
            ) : activeSection === 'home' ? (
              <HomeView
                token={token}
                userId={effectiveUserId}
                history={history}
                syncedInterests={user ? syncedInterests : null}
                likedVideos={user ? likedVideos : []}
                subscriptions={user ? subscriptions : []}
                syncHydrated={Boolean(user && syncHydrated)}
                guestId={!user ? guestSessionId : undefined}
                isGuest={!user}
                publicApiEnabled={publicApiEnabled}
                filterMode={filterMode}
                onOpenVideo={handleOpenVideo}
                onOpenChannel={handleOpenChannel}
                onReauth={() => void handleLogin()}
              />
            ) : activeSection === 'search' ? (
              <SearchView
                token={token}
                publicApiEnabled={publicApiEnabled}
                filterMode={filterMode}
                query={searchQuery}
                onQueryChange={(q) => {
                  persistSearchInterest(q);
                  setSearchQuery(q);
                  setHeaderSearchInput(q);
                }}
                onOpenVideo={handleOpenVideo}
                onOpenChannel={handleOpenChannel}
                onReauth={() => void handleLogin()}
              />
            ) : (
              <SubscriptionsView
                token={token}
                userId={effectiveUserId}
                publicApiEnabled={publicApiEnabled}
                filterMode={filterMode}
                subscriptions={subscriptions}
                subsLoading={subsLoading}
                subsError={subsError}
                subsNextPageToken={subsNextPageToken}
                loadingMoreSubs={loadingMoreSubs}
                onLoadMoreSubs={() => void handleLoadMoreSubs()}
                onRetrySubs={() => {
                  if (token) {
                    void loadSubscriptions(token, user?.uid);
                  } else {
                    void handleLogin();
                  }
                }}
                activeChannelId={activeChannelId}
                onSelectChannel={setActiveChannelId}
                onOpenVideo={handleOpenVideo}
                onReauth={() => void handleLogin()}
              />
            )}
          </div>
        </main>
      </div>

      <MobileBottomNav activeSection={activeSection} onSelectSection={handleSelectSection} />
      <OfflineBanner />
    </div>
  );
}
