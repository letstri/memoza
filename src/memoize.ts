import type { AnyFunction } from './utils'
import { getCacheKey } from './key'

export interface MemoizeOptions<F extends AnyFunction> {
  /**
   * Maximum time in milliseconds a cached entry remains valid. After this,
   * the next call with the same key recomputes the result.
   * @default Number.POSITIVE_INFINITY
   */
  maxAge?: number
  /**
   * Custom function to derive the cache key from the arguments, e.g. to
   * ignore some of them.
   *
   * @example
   * ```ts
   * const fn = memoize((a: number, b: number) => a + b, {
   *   cacheKey: (a, b) => `${a}-${b > 2}`,
   * })
   *
   * fn(1, 2) // Stored
   * fn(1, 2) // From cache
   * fn(1, 5) // Stored
   * fn(1, 7) // From cache
   * ```
   *
   * A static string can also be provided to always resolve to the same key.
   */
  cacheKey?: ((...args: Parameters<F>) => unknown) | string
  /**
   * Once an entry is older than `maxAge`, return the stale value right away
   * and refresh it in the background instead of blocking. If the refresh
   * fails, the old value stays cached and keeps being served (see
   * `onError`). Pass a number to limit how long past expiry a stale value
   * may still be used (in ms), or `true` for no limit — beyond it the cache
   * behaves as if the entry wasn't there: calls block and errors propagate.
   * @default false
   */
  stale?: boolean | number
  /**
   * Called when `stale` swallows an error — the only way to find out that
   * a background refresh failed.
   * @default undefined
   */
  onError?: (error: unknown) => void
}

export interface MemoizedCacheEntry<F extends AnyFunction> {
  value?: ReturnType<F>
  storedAt?: number
  pending?: ReturnType<F>
}

/**
 * What the Map-backed stores hold. Without `maxAge` or `stale` there is no
 * per-entry bookkeeping, so results are stored raw; with either option each
 * slot is a `MemoizedCacheEntry`.
 */
export type MemoizedCacheValue<F extends AnyFunction> = MemoizedCacheEntry<F> | ReturnType<F>

const CACHE_SYMBOL = Symbol('memoize-cache')
// Stand-ins for keys a Map cannot tell apart by itself.
const NO_ARGS = Symbol('memoize-no-args')
const NEGATIVE_ZERO = Symbol('memoize-negative-zero')

// Objects and functions go in WeakMaps, so a cached call never keeps its
// arguments alive.
function isWeakKey(value: unknown): value is object {
  return typeof value === 'function' || (typeof value === 'object' && value !== null)
}

function isPlainPrimitive(value: unknown): boolean {
  const t = typeof value
  return t === 'string' || t === 'boolean' || t === 'bigint' || t === 'undefined'
    // -0 must not collapse into 0; NaN is fine under SameValueZero.
    || (t === 'number' && (value !== 0 || 1 / (value as number) > 0))
    || value === null
}

function toMapKey(value: unknown): unknown {
  return typeof value !== 'number' || value !== 0 || 1 / value > 0 ? value : NEGATIVE_ZERO
}

// `handleMap` only calls get/has/set/delete, which a WeakMap has too, so
// weak stores are passed in under this type.
type Slots<V> = Map<unknown, V>

export interface CacheStore<F extends AnyFunction> {
  cache: Map<string, MemoizedCacheValue<F>>
  /** Primitives and symbols, by value. */
  primitiveCache: Map<unknown, MemoizedCacheValue<F>>
  /** Objects and functions that can only be keyed by reference. */
  refCache: WeakMap<object, MemoizedCacheValue<F>>
  /**
   * Arg lists, one trie per arity. Negative roots hold array keys that can
   * only be compared by reference, so `fn([a, b])` never hits `fn(a, b)`.
   */
  argsTries: Map<number, ArgsTrieNode<F>>
}

export interface ArgsTrieNode<F extends AnyFunction> {
  children: Map<unknown, ArgsTrieNode<F>> | null
  entries: Map<unknown, MemoizedCacheValue<F>> | null
  weakChildren: WeakMap<object, ArgsTrieNode<F>> | null
  weakEntries: WeakMap<object, MemoizedCacheValue<F>> | null
}

function trieNode<F extends AnyFunction>(): ArgsTrieNode<F> {
  return { children: null, entries: null, weakChildren: null, weakEntries: null }
}

export type MemoizedFn<F extends AnyFunction> = F & {
  [CACHE_SYMBOL]: () => CacheStore<F>
}

export function memoize<F extends AnyFunction>(
  func: F,
  options?: MemoizeOptions<F>,
): F {
  const {
    cacheKey,
    maxAge = Number.POSITIVE_INFINITY,
    stale = false,
    onError,
  } = options || {}
  const store: CacheStore<F> = {
    cache: new Map(),
    primitiveCache: new Map(),
    // Read through `store`: clearing swaps in a new one.
    refCache: new WeakMap(),
    argsTries: new Map(),
  }
  const { cache, primitiveCache, argsTries } = store
  // Without expiry there is nothing to track per entry (and nothing ever
  // goes stale), so the maps hold results directly.
  const direct = maxAge === Number.POSITIVE_INFINITY
  // `true` puts no bound on how stale a served value may be; `false` means an
  // expired entry is treated as absent, which is a window that nothing fits.
  const staleFor = stale === true
    ? Number.POSITIVE_INFINITY
    : stale === false ? Number.NEGATIVE_INFINITY : stale

  const canServeStale = ({ storedAt }: MemoizedCacheEntry<F>): boolean =>
    storedAt !== undefined && Date.now() - storedAt - maxAge <= staleFor

  const evict = (map: Slots<MemoizedCacheValue<F>>, key: unknown, cached: unknown): void => {
    if (map.get(key) === cached)
      map.delete(key)
  }

  const compute = (
    map: Slots<MemoizedCacheValue<F>>,
    key: unknown,
    entry: MemoizedCacheEntry<F>,
    self: unknown,
    params: Parameters<F>,
    background: boolean,
  ): ReturnType<F> => {
    const recover = (error: unknown, rethrow: boolean): ReturnType<F> => {
      const servesStale = canServeStale(entry)
      if (!servesStale)
        evict(map, key, entry)
      if (servesStale || background)
        onError?.(error)
      if (!servesStale && rethrow)
        throw error
      return entry.value as ReturnType<F>
    }

    let result
    try {
      result = func.apply(self, params)
    }
    catch (error) {
      // In the background the caller already has the stale value.
      return recover(error, !background)
    }

    if (!(result instanceof Promise)) {
      entry.value = result
      entry.storedAt = Date.now()
      entry.pending = undefined
      return result
    }

    const pending = result.then(
      (resolved: unknown) => {
        entry.value = result as ReturnType<F>
        entry.storedAt = Date.now()
        if (entry.pending === pending)
          entry.pending = undefined
        return resolved
      },
      (error: unknown) => {
        if (entry.pending === pending)
          entry.pending = undefined
        return recover(error, true)
      },
    ) as ReturnType<F>
    entry.pending = pending

    // A failed background refresh has no awaiter; without this handler it
    // would surface as an unhandled rejection.
    if (background)
      (pending as Promise<unknown>).catch(() => {})

    return pending
  }

  // Map and key are passed down rather than wrapped in closures, so a hit
  // allocates nothing.
  const handleMap: (
    map: Slots<MemoizedCacheValue<F>>,
    key: unknown,
    self: unknown,
    params: Parameters<F>,
  ) => ReturnType<F> = direct
    ? (map, key, self, params) => {
        const cached = map.get(key)
        // A stored `undefined` and a miss look the same; `has` tells them apart.
        if (cached !== undefined || map.has(key))
          return cached as ReturnType<F>

        const result = func.apply(self, params)
        map.set(key, result)
        if (result instanceof Promise)
          result.catch(() => evict(map, key, result))

        return result
      }
    : (map, key, self, params) => {
        let entry = map.get(key) as MemoizedCacheEntry<F> | undefined
        if (entry === undefined) {
          // All fields up front, so every entry shares one shape.
          entry = { value: undefined, storedAt: undefined, pending: undefined }
          map.set(key, entry)
        }
        else if (entry.storedAt !== undefined) {
          // Capture before the refresh: a synchronous refresh would replace
          // `entry.value` in the same tick.
          const value = entry.value as ReturnType<F>
          if (Date.now() - entry.storedAt <= maxAge)
            return value

          if (canServeStale(entry)) {
            if (entry.pending === undefined)
              compute(map, key, entry, self, params, true)

            return value
          }
        }

        return entry.pending ?? compute(map, key, entry, self, params, false)
      }

  // Walks (and grows) the trie rooted at `root` down to the leaf map that
  // holds the last key.
  const handleArgs = (
    root: number,
    keys: unknown[],
    self: unknown,
    params: Parameters<F>,
  ): ReturnType<F> => {
    let node = argsTries.get(root)
    if (node === undefined)
      argsTries.set(root, node = trieNode())

    const last = keys.length - 1
    for (let index = 0; index < last; index++) {
      const key = toMapKey(keys[index])
      const children = (isWeakKey(key)
        ? node.weakChildren ??= new WeakMap()
        : node.children ??= new Map()) as Slots<ArgsTrieNode<F>>
      let next = children.get(key)
      if (next === undefined)
        children.set(key, next = trieNode())
      node = next
    }

    const key = toMapKey(keys[last])
    const entries = (isWeakKey(key)
      ? node.weakEntries ??= new WeakMap()
      : node.entries ??= new Map()) as Slots<MemoizedCacheValue<F>>
    return handleMap(entries, key, self, params)
  }

  const handleValue = (value: unknown, self: unknown, params: Parameters<F>): ReturnType<F> => {
    if (!isWeakKey(value))
      return handleMap(primitiveCache, toMapKey(value), self, params)

    // Already keyed by reference (class instances, functions, …): skip the
    // structural walk, which would only end at the same answer.
    const refCache = store.refCache as Slots<MemoizedCacheValue<F>>
    if (!refCache.has(value)) {
      const key = getCacheKey(value)
      // The prefix keeps `fn([a, b])` apart from `fn(a, b)`.
      if (key !== undefined)
        return handleMap(cache, Array.isArray(value) ? `a${key}` : key, self, params)

      // Arrays are compared item by item, so a fresh `[fn, 1]` still hits.
      if (Array.isArray(value))
        return handleArgs(~value.length, value, self, params)
    }
    return handleMap(refCache, value, self, params)
  }

  // Hit checks are inlined here: each extra call costs 10-30% of a hit.
  const fn = function (this: unknown, ...params: Parameters<F>) {
    if (cacheKey !== undefined)
      return handleValue(typeof cacheKey === 'string' ? cacheKey : cacheKey.apply(this, params), this, params)

    if (params.length === 1) {
      const arg = params[0]
      if (typeof arg === 'string' || typeof arg === 'boolean' || typeof arg === 'bigint' || arg == null
        || (typeof arg === 'number' && (arg !== 0 || 1 / arg > 0))) {
        if (direct) {
          const cached = primitiveCache.get(arg)
          if (cached !== undefined)
            return cached
          if (primitiveCache.has(arg))
            return undefined

          const result = func.apply(this, params)
          primitiveCache.set(arg, result)
          if (result instanceof Promise)
            result.catch(() => evict(primitiveCache, arg, result))

          return result
        }

        return handleMap(primitiveCache, arg, this, params)
      }
      if (direct) {
        const cached = store.refCache.get(arg as object)
        if (cached !== undefined)
          return cached
      }
      return handleValue(arg, this, params)
    }

    if (params.length === 0)
      return handleMap(primitiveCache, NO_ARGS, this, params)

    let allPrimitive = true
    for (let index = 0; index < params.length; index++) {
      if (!isPlainPrimitive(params[index])) {
        allPrimitive = false
        break
      }
    }
    if (allPrimitive) {
      let node = argsTries.get(params.length)
      if (node === undefined)
        argsTries.set(params.length, node = trieNode())

      const last = params.length - 1
      for (let index = 0; index < last; index++) {
        const children: Map<unknown, ArgsTrieNode<F>> = node.children ??= new Map()
        let next = children.get(params[index])
        if (next === undefined)
          children.set(params[index], next = trieNode())
        node = next
      }

      return handleMap(node.entries ??= new Map(), params[last], this, params)
    }

    const key = getCacheKey(params)
    return key === undefined
      ? handleArgs(params.length, params, this, params)
      : handleMap(cache, key, this, params)
  } as MemoizedFn<F>

  fn[CACHE_SYMBOL] = () => store

  return fn
}

export function isMemoized<F extends (...args: Parameters<F>) => ReturnType<F>>(
  fn: F,
): fn is MemoizedFn<F> {
  return CACHE_SYMBOL in fn
}

export function getCacheStore<F extends AnyFunction>(fn: F): CacheStore<F> | null {
  return isMemoized(fn) ? fn[CACHE_SYMBOL]() : null
}

export function clearMemoizeCache<F extends (...args: Parameters<F>) => ReturnType<F>>(
  fn: F,
): void {
  const store = getCacheStore(fn)
  if (!store)
    return

  store.cache.clear()
  store.primitiveCache.clear()
  store.argsTries.clear()
  store.refCache = new WeakMap()
}
