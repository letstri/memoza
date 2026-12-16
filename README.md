# memoza

A memoization library with smart cache-key derivation. Works out of the box for primitives, plain objects, arrays, Maps, Sets — and falls back to reference identity for class instances and functions.

## Install

```sh
npm install memoza
```

## Usage

```ts
import { memoize } from 'memoza'

const add = memoize((a: number, b: number) => a + b)

add(1, 2) // computed
add(1, 2) // from cache
```

Failed promises are evicted, so the next call retries.

`this` is passed through to the wrapped function but is not part of the cache key. Objects and functions that are keyed by reference are held weakly, so the cache never keeps them alive.

## Options

```ts
memoize(fetchUser, {
  // Milliseconds before an entry expires. Default: Infinity.
  maxAge: 60_000,
  // Serve an expired entry while it refreshes in the background, keeping the
  // last good value if the refresh fails. Pass a number to cap how long past
  // expiry (ms) a stale value may be used, or `true` for no cap; beyond it,
  // calls block and errors propagate. Default: false.
  stale: true,
  // Called with every error `stale` swallows — the only way to see them.
  onError: console.error,
  // Derive the cache key from the arguments. A string is a constant key.
  cacheKey: user => user.id,
})
```

Sync functions work with `stale` too: a stale hit returns the previous value while recomputing in the same tick.

## Cache utilities

```ts
import { clearMemoizeCache, getCacheStore, isMemoized } from 'memoza'

isMemoized(fn) // true if fn was created with memoize()
getCacheStore(fn) // { cache, primitiveCache, refCache, argsTries } or null
clearMemoizeCache(fn) // clears everything, including retained stale values
```

## Benchmark

How long one call takes when its result is already cached. **A shorter bar is faster.** A bar ending in … is cut to fit.

<!-- charts:start -->

**String** `fn('a')`: memoza is 1.3x slower than the fastest

```text
@emotion/memoize        ████ 5.8 ns
memoza                  █████ 7.8 ns
lodash.memoize          ████████ 12 ns
memoize                 ████████████████████ 29 ns
@formatjs/fast-memoize  ████████████████████████████████… 225 ns
memoizee                ████████████████████████████████… 579 ns
```

**Two numbers** `fn(1, 2)`: memoza is 4.6x faster than the next one

```text
memoza                  ████ 16 ns
memoizee                ██████████████████ 73 ns
memoize                 ████████████████████ 80 ns
lodash.memoize          █████████████████████████ 100 ns
@formatjs/fast-memoize  ████████████████████████████████… 286 ns
```

**Same class instance** `fn(user)`: memoza is 1.2x faster than the next one

```text
memoza                  ████ 8.6 ns
lodash.memoize          █████ 10 ns
memoize                 █████████████ 29 ns
memoizee                ██████████████████████████ 56 ns
@formatjs/fast-memoize  ████████████████████████████████… 340 ns
```

**Small object** `fn({ id: 1, … })`: memoza is 1.1x slower than the fastest

```text
memoize                 ██████████ 152 ns
lodash.memoize          ███████████ 158 ns
memoza                  ████████████ 170 ns
memoizee                ████████████████████████████████ 467 ns
@formatjs/fast-memoize  ████████████████████████████████ 470 ns
```

**Large nested object** `fn({ filters: […], … })`: memoza is 1.5x slower than the fastest

```text
memoize                 ██████████ 676 ns
lodash.memoize          ██████████ 703 ns
memoza                  ███████████████ 1,030 ns
@formatjs/fast-memoize  ████████████████████████████████ 2,185 ns
memoizee                ████████████████████████████████ 2,208 ns
```

<!-- charts:end -->

In short: memoza is at or near the top for plain arguments and needs no setup. For large objects passed by value, a bare `JSON.stringify` key is faster but [less safe](#why-by-value-keys-cost-more).

<details>
<summary>All results and how they were measured</summary>

Nanoseconds per call, lower is better. Bold marks the fastest library, along with any within 10% of it. Workloads a library does not support are marked –.

¹ The library needs a hand-written key function for this workload. Without ¹, it works as is.

<!-- bench:start -->

### Cached calls with simple arguments

| Arguments               | Example            | memoza  | memoize | memoizee | lodash.memoize | @formatjs/fast-memoize | @emotion/memoize |
| ---                     | ---                | --:     | --:     | --:      | --:            | --:                    | --:              |
| String                  | `fn('a')`          | 7.8     | 29      | 579      | 12             | 225                    | **5.8**          |
| Number                  | `fn(1)`            | **5.2** | 28      | 61       | 6.7            | 6.1                    | –                |
| No arguments            | `fn()`             | **7.1** | 28      | 9.2      | 9.7            | 219                    | –                |
| Two numbers             | `fn(1, 2)`         | **16**  | 80 ¹    | 73       | 100 ¹          | 286                    | –                |
| Number, string, boolean | `fn(1, 'a', true)` | **29**  | 99 ¹    | 113      | 134 ¹          | 364                    | –                |
| Same class instance     | `fn(user)`         | **8.6** | 29      | 56       | 10             | 340                    | –                |

### Cached calls with a new but equal object each time

| Arguments                 | Example                   | memoza  | memoize   | memoizee  | lodash.memoize | @formatjs/fast-memoize |
| ---                       | ---                       | --:     | --:       | --:       | --:            | --:                    |
| Small object              | `fn({ id: 1, … })`        | 170     | **152** ¹ | 467 ¹     | **158** ¹      | 470                    |
| Large nested object       | `fn({ filters: […], … })` | 1,030   | **676** ¹ | 2,208 ¹   | **703** ¹      | 2,185                  |
| Number and options object | `fn(1, { depth: 2 })`     | 136     | **109** ¹ | 373 ¹     | 126 ¹          | 412                    |
| Array of 20 numbers       | `fn([1, 2, …])`           | 324     | **282** ¹ | 729 ¹     | 316 ¹          | 729                    |
| Date                      | `fn(new Date(0))`         | **102** | 428 ¹     | 475 ¹     | 407 ¹          | 476                    |
| Map                       | `fn(new Map([['a', 1]]))` | 329     | **252** ¹ | **274** ¹ | 287 ¹          | **276** ¹              |

### Cached calls with options

| Arguments            | Example                         | memoza | memoize | memoizee | lodash.memoize | @formatjs/fast-memoize |
| ---                  | ---                             | --:    | --:     | --:      | --:            | --:                    |
| String with `maxAge` | `{ maxAge: 3_600_000 }`         | 34     | **30**  | 577      | –              | –                      |
| Custom key           | `{ cacheKey: user => user.id }` | 19 ¹   | 30 ¹    | 21 ¹     | 14 ¹           | **8.9** ¹              |

### First calls (nothing cached yet)

| Arguments    | Example            | memoza  | memoize   | memoizee | lodash.memoize | @formatjs/fast-memoize | @emotion/memoize |
| ---          | ---                | --:     | --:       | --:      | --:            | --:                    | --:              |
| String       | `fn('a')`          | **31**  | **34**    | 78,836   | 63             | 264                    | 75               |
| Two numbers  | `fn(1, 2)`         | **103** | **110** ¹ | 239      | 156 ¹          | 364                    | –                |
| Small object | `fn({ id: 1, … })` | 259     | 269 ¹     | 649 ¹    | **203** ¹      | 619                    | –                |

Bun 1.4.5, Apple M2 Pro. memoza 1.5.0, memoize 11.0.0, memoizee 0.4.17, lodash.memoize 4.1.2, @formatjs/fast-memoize 3.1.5, @emotion/memoize 0.9.0.

<!-- bench:end -->

Each number includes making the argument, so building a large object counts for every library alike. Every library runs in 5 separate processes; the table shows the median of their best trials. Differences of a few nanoseconds vary from run to run. Run it yourself with `bun bench/index.ts`.

</details>

### Why by-value keys cost more

memoza can trail a bare `JSON.stringify`, mostly on larger objects, and that is on purpose: `JSON.stringify` drops `undefined`, conflates `NaN`, `Infinity` and `null`, `-0` and `0`, and turns every `Map` and `Set` into `{}`, so different arguments can return each other's results. memoza checks for those first, uses `JSON.stringify` when it is safe, and keys the rest correctly, along with `Date`, `RegExp`, `BigInt`, cyclic objects and class instances.

## License

MIT
