/**
 * A value kept in the instance's memory for `ttlMs` (the pattern of
 * shared/app_version.ts and shared/area_cache.ts, as a helper). Off under
 * the Firestore emulator by default, so tests always see their own data.
 */
export interface TtlCache<T> {
  /** The cached value while fresh, else a new `load()` (stored when enabled). */
  get(nowMs?: number): Promise<T>;
  /** The cached value while fresh, else undefined (no load). */
  peek(nowMs?: number): T | undefined;
  /** Stores a value just read some other way (e.g. a forced fresh load). */
  set(value: T, nowMs?: number): void;
  clear(): void;
}

export function ttlCache<T>(
  ttlMs: number,
  load: () => Promise<T>,
  enabled: () => boolean = () => !process.env.FIRESTORE_EMULATOR_HOST,
): TtlCache<T> {
  let entry: { at: number; value: T } | null = null;
  return {
    async get(nowMs = Date.now()) {
      if (enabled() && entry && nowMs - entry.at < ttlMs) return entry.value;
      const value = await load();
      if (enabled()) entry = { at: nowMs, value };
      return value;
    },
    peek(nowMs = Date.now()) {
      return enabled() && entry && nowMs - entry.at < ttlMs ? entry.value : undefined;
    },
    set(value, nowMs = Date.now()) {
      if (enabled()) entry = { at: nowMs, value };
    },
    clear() {
      entry = null;
    },
  };
}
