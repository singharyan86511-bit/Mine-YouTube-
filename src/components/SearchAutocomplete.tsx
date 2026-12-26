import { useEffect, useId, useRef, useState } from 'react';
import { Loader2, Search, X } from 'lucide-react';
import { fetchSearchSuggestions } from '../lib/api.ts';

interface SearchAutocompleteProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (query: string) => void;
  onClear?: () => void;
  placeholder: string;
  ariaLabel: string;
  variant: 'header' | 'page';
  showClearButton?: boolean;
  className?: string;
}

const DEBOUNCE_MS = 220;
const MAX_LOCAL_CACHE = 80;
const suggestionsCache = new Map<string, string[]>();

function getLocalCache(key: string): string[] | undefined {
  return suggestionsCache.get(key);
}

function setLocalCache(key: string, items: string[]): void {
  if (suggestionsCache.size >= MAX_LOCAL_CACHE) {
    const oldestKey = suggestionsCache.keys().next().value;
    if (oldestKey) suggestionsCache.delete(oldestKey);
  }
  suggestionsCache.set(key, items);
}

function renderHighlightedSuggestion(suggestion: string, typedQuery: string) {
  const query = typedQuery.trim();
  if (!query) return <span className="font-medium">{suggestion}</span>;

  const lowerSuggestion = suggestion.toLowerCase();
  const lowerQuery = query.toLowerCase();

  if (lowerSuggestion.startsWith(lowerQuery)) {
    const match = suggestion.slice(0, query.length);
    const rest = suggestion.slice(query.length);
    return (
      <>
        <span className="font-normal text-slate-600 dark:text-slate-300">{match}</span>
        <span className="font-semibold text-slate-900 dark:text-white">{rest}</span>
      </>
    );
  }

  return <span className="font-medium text-slate-900 dark:text-white">{suggestion}</span>;
}

export function SearchAutocomplete({
  value,
  onChange,
  onSubmit,
  onClear,
  placeholder,
  ariaLabel,
  variant,
  showClearButton = false,
  className = '',
}: SearchAutocompleteProps) {
  const listboxId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Track the raw text typed by the user separately so ArrowUp/ArrowDown previews restore cleanly on Escape
  const rawTypedRef = useRef(value);
  const skipNextFetchRef = useRef(false);

  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);

  // Close dropdown on outside click/touch
  useEffect(() => {
    const handleOutside = (event: MouseEvent | TouchEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
        setIsFocused(false);
        setActiveIndex(-1);
      }
    };

    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
    };
  }, []);

  // Debounced live autocomplete fetch (triggers on even 1 character)
  useEffect(() => {
    if (skipNextFetchRef.current) {
      skipNextFetchRef.current = false;
      return;
    }

    const trimmed = value.trim();
    rawTypedRef.current = value;

    if (!trimmed) {
      setSuggestions([]);
      setLoading(false);
      setErrorMsg(null);
      setActiveIndex(-1);
      setIsOpen(false);
      return;
    }

    if (!isFocused) {
      return;
    }

    const cacheKey = trimmed.toLowerCase();
    const cached = getLocalCache(cacheKey);
    if (cached) {
      setSuggestions(cached);
      setLoading(false);
      setErrorMsg(null);
      setActiveIndex(-1);
      setIsOpen(true);
      return;
    }

    setLoading(true);
    setErrorMsg(null);
    setIsOpen(true);

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      fetchSearchSuggestions(trimmed, controller.signal)
        .then((items) => {
          if (controller.signal.aborted) return;
          setLocalCache(cacheKey, items);
          setSuggestions(items);
          setActiveIndex(-1);
          setErrorMsg(null);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setSuggestions([]);
          setActiveIndex(-1);
          setErrorMsg('Suggestions unavailable right now.');
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [value, isFocused]);

  const selectSuggestion = (term: string) => {
    skipNextFetchRef.current = true;
    rawTypedRef.current = term;
    onChange(term);
    setIsOpen(false);
    setActiveIndex(-1);
    setErrorMsg(null);
    inputRef.current?.blur();
    onSubmit(term);
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextValue = e.target.value;
    rawTypedRef.current = nextValue;
    setActiveIndex(-1);
    onChange(nextValue);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        if (activeIndex >= 0) {
          skipNextFetchRef.current = true;
          onChange(rawTypedRef.current);
        }
        setIsOpen(false);
        setActiveIndex(-1);
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      if (!isOpen && suggestions.length > 0) {
        e.preventDefault();
        setIsOpen(true);
        setActiveIndex(0);
        skipNextFetchRef.current = true;
        onChange(suggestions[0]);
        return;
      }
      if (suggestions.length === 0) return;
      e.preventDefault();
      const nextIndex = activeIndex < suggestions.length - 1 ? activeIndex + 1 : -1;
      setActiveIndex(nextIndex);
      skipNextFetchRef.current = true;
      onChange(nextIndex === -1 ? rawTypedRef.current : suggestions[nextIndex]);
      return;
    }

    if (e.key === 'ArrowUp') {
      if (suggestions.length === 0) return;
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        const lastIndex = suggestions.length - 1;
        setActiveIndex(lastIndex);
        skipNextFetchRef.current = true;
        onChange(suggestions[lastIndex]);
        return;
      }
      const nextIndex = activeIndex <= -1 ? suggestions.length - 1 : activeIndex - 1;
      setActiveIndex(nextIndex);
      skipNextFetchRef.current = true;
      onChange(nextIndex === -1 ? rawTypedRef.current : suggestions[nextIndex]);
      return;
    }

    if (e.key === 'Enter') {
      const chosen =
        isOpen && activeIndex >= 0 && suggestions[activeIndex]
          ? suggestions[activeIndex]
          : value;
      setIsOpen(false);
      setActiveIndex(-1);
      if (chosen.trim()) {
        skipNextFetchRef.current = true;
        rawTypedRef.current = chosen;
        onChange(chosen);
      }
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const chosen =
      isOpen && activeIndex >= 0 && suggestions[activeIndex]
        ? suggestions[activeIndex]
        : value;
    setIsOpen(false);
    setActiveIndex(-1);
    inputRef.current?.blur();
    onSubmit(chosen);
  };

  const showDropdown =
    isOpen && isFocused && value.trim().length > 0 && (loading || suggestions.length > 0 || errorMsg !== null);

  const inputClasses =
    variant === 'header'
      ? `w-full h-10 pl-10 ${showClearButton && value ? 'pr-16' : loading ? 'pr-10' : 'pr-4'} rounded-full bg-white dark:bg-[#14161b] border border-slate-300/90 dark:border-white/[0.1] text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-[#ff2e43] focus:border-transparent`
      : `w-full h-11 pl-10 ${loading ? 'pr-16' : 'pr-9'} rounded-xl bg-white dark:bg-[#14161b] border border-slate-300 dark:border-white/[0.1] text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-[#ff2e43] focus:border-transparent`;

  return (
    <div ref={containerRef} className={`relative w-full ${className}`}>
      <form
        onSubmit={handleFormSubmit}
        className={variant === 'page' ? 'flex gap-2.5 w-full' : 'w-full'}
        role="search"
      >
        <div className="relative flex-1 flex items-center">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 pointer-events-none" />
          <input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={showDropdown}
            aria-controls={listboxId}
            aria-activedescendant={
              showDropdown && activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined
            }
            aria-label={ariaLabel}
            autoComplete="off"
            value={value}
            onChange={handleInputChange}
            onKeyDown={handleKeyDown}
            onFocus={() => {
              setIsFocused(true);
              if (value.trim().length > 0 && (suggestions.length > 0 || errorMsg)) {
                setIsOpen(true);
              }
            }}
            placeholder={placeholder}
            className={`${inputClasses} [&::-webkit-search-cancel-button]:hidden`}
          />

          {loading && (
            <Loader2
              aria-label="Loading suggestions"
              className={`w-4 h-4 text-slate-400 animate-spin absolute ${
                showClearButton && value ? 'right-9' : 'right-3.5'
              } pointer-events-none`}
            />
          )}

          {showClearButton && value && onClear && (
            <button
              type="button"
              onClick={() => {
                rawTypedRef.current = '';
                setSuggestions([]);
                setErrorMsg(null);
                setIsOpen(false);
                setActiveIndex(-1);
                onClear();
                inputRef.current?.focus();
              }}
              aria-label="Clear search"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-900 dark:hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {variant === 'page' && (
          <button
            type="submit"
            className="px-5 h-11 rounded-xl bg-[#ff2e43] hover:bg-[#e52036] text-white text-sm font-medium transition-colors whitespace-nowrap shrink-0"
          >
            Search
          </button>
        )}
      </form>

      {showDropdown && (
        <div
          id={listboxId}
          role="listbox"
          aria-label="Search suggestions"
          className={`absolute left-0 ${
            variant === 'page' ? 'right-0 sm:right-[92px]' : 'right-0'
          } top-full mt-1.5 z-50 rounded-2xl bg-white dark:bg-[#16191f] border border-slate-200 dark:border-white/[0.1] shadow-2xl overflow-hidden py-1.5`}
        >
          {loading && suggestions.length === 0 && !errorMsg && (
            <div className="flex items-center gap-2.5 px-4 py-3 text-sm text-slate-500 dark:text-slate-400">
              <Loader2 className="w-4 h-4 animate-spin text-[#ff2e43] shrink-0" />
              <span>Finding suggestions…</span>
            </div>
          )}

          {suggestions.length > 0 && (
            <ul className="max-h-80 overflow-y-auto">
              {suggestions.map((suggestion, index) => {
                const isActive = index === activeIndex;
                return (
                  <li key={`${suggestion}-${index}`} role="presentation">
                    <button
                      id={`${listboxId}-opt-${index}`}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => selectSuggestion(suggestion)}
                      className={`w-full flex items-center gap-3 px-4 py-2.5 min-h-[42px] text-left text-sm transition-colors ${
                        isActive
                          ? 'bg-slate-100 dark:bg-white/[0.1]'
                          : 'hover:bg-slate-100/80 dark:hover:bg-white/[0.06]'
                      }`}
                    >
                      <Search className="w-4 h-4 text-slate-400 shrink-0" />
                      <span className="truncate flex-1">
                        {renderHighlightedSuggestion(suggestion, rawTypedRef.current)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {errorMsg && suggestions.length === 0 && !loading && (
            <div className="px-4 py-3 text-xs text-slate-500 dark:text-slate-400">
              {errorMsg} Press Enter to search anyway.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
