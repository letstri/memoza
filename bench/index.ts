/* eslint-disable no-console */
import type { AnyFunction } from '../src/utils'
import { readFileSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import process from 'node:process'
import emotionMemoize from '@emotion/memoize'
import { memoize as fastMemoize } from '@formatjs/fast-memoize'
import lodashMemoize from 'lodash.memoize'
import memoizePkg from 'memoize'
import memoizee from 'memoizee'
import { memoize as memoza } from '../src/memoize'
import { chart } from './chart'

// Usage:
//   bun bench/index.ts            print the tables
//   bun bench/index.ts --write    also put them into README.md

const RUNS = 5
const TRIALS = 7
const WARMUP_ROUNDS = 10_000
const KEYS = 256
const HIT_ROUNDS = 2_500
const MISS_COUNT = 20_000

// --- libraries -------------------------------------------------------------

type Create = (fn: AnyFunction) => AnyFunction
type Library = 'memoza' | 'memoize' | 'memoizee' | 'lodash.memoize' | '@formatjs/fast-memoize' | '@emotion/memoize'

interface Setup {
  create: Create
  /** The library needs a hand-written key function for this workload. */
  custom?: boolean
}

type Setups = Partial<Record<Library, Setup>>

const jsonStringify = JSON.stringify as (value: unknown) => string

const asIs: Setups = {
  'memoza': { create: fn => memoza(fn) },
  'memoize': { create: fn => memoizePkg(fn) },
  'memoizee': { create: fn => memoizee(fn) },
  'lodash.memoize': { create: fn => lodashMemoize(fn) },
  '@formatjs/fast-memoize': { create: fn => fastMemoize(fn) },
}

const stringOnly: Setups = { ...asIs, '@emotion/memoize': { create: fn => emotionMemoize(fn) } }

const manyPrimitives: Setups = {
  ...asIs,
  'memoize': { custom: true, create: fn => memoizePkg(fn, { cacheKey: jsonStringify }) },
  'lodash.memoize': { custom: true, create: fn => lodashMemoize(fn, (...args: unknown[]) => JSON.stringify(args)) },
}

const manyByValue: Setups = {
  ...manyPrimitives,
  memoizee: { custom: true, create: fn => memoizee(fn, { normalizer: jsonStringify }) },
}

const oneByValue: Setups = {
  ...manyByValue,
  'lodash.memoize': { custom: true, create: fn => lodashMemoize(fn, jsonStringify) },
}

// Every library derives its key from the only argument with `key`.
function keyedBy(key: (arg: never) => string, memozaSetup: Setup): Setups {
  const keyOf = key as (arg: unknown) => string
  return {
    'memoza': memozaSetup,
    'memoize': { custom: true, create: fn => memoizePkg(fn, { cacheKey: ([arg]) => keyOf(arg) }) },
    'memoizee': { custom: true, create: fn => memoizee(fn, { normalizer: args => keyOf(args[0]) }) },
    'lodash.memoize': { custom: true, create: fn => lodashMemoize(fn, keyOf) },
    '@formatjs/fast-memoize': { custom: true, create: fn => fastMemoize(fn, { serializer: keyOf as never }) },
  }
}

// --- data ------------------------------------------------------------------

class User {
  constructor(public id: string, public name: string) {}
}

function range<T>(length: number, make: (i: number) => T): T[] {
  return Array.from({ length }, (_, i) => make(i))
}

const tags = range(11, i => `group-${i}`)
const strings = range(KEYS, i => `key-${i % 61}-${i}`)
const missStrings = range(MISS_COUNT, i => `miss-${i}-${i * 17}`)
const users = range(KEYS, i => new User(`id-${i}`, `user-${i}`))

const smallObject = (i: number) => ({ id: i, tag: tags[i % 11]!, nested: { even: i % 2 === 0, score: i % 17 } })

function largeObject(i: number) {
  return {
    page: i,
    limit: 50,
    sort: { field: 'createdAt', direction: 'desc' },
    filters: range(8, j => ({ field: tags[j]!, operator: 'eq', value: i + j, enabled: j % 2 === 0 })),
    select: ['id', 'name', 'email', 'createdAt', 'updatedAt'],
  }
}

// --- suites ----------------------------------------------------------------

interface Suite {
  title: string
  example: string
  libraries: Setups
  /** The function being memoized. */
  fn: AnyFunction
  /** Makes the `i`-th call. */
  call: (memoized: AnyFunction, i: number) => number
  misses?: boolean
}

let zeroCalls = 0

const GROUPS: Record<string, Record<string, Suite>> = {
  'Cached calls with simple arguments': {
    'string': {
      title: 'String',
      example: 'fn(\'a\')',
      libraries: stringOnly,
      fn: (s: string) => s.length,
      call: (memoized, i) => memoized(strings[i]!),
    },
    'number': {
      title: 'Number',
      example: 'fn(1)',
      libraries: asIs,
      fn: (n: number) => n * 31,
      call: (memoized, i) => memoized(i),
    },
    'no-args': {
      title: 'No arguments',
      example: 'fn()',
      libraries: asIs,
      fn: () => ++zeroCalls,
      call: memoized => memoized(),
    },
    'two-args': {
      title: 'Two numbers',
      example: 'fn(1, 2)',
      libraries: manyPrimitives,
      fn: (a: number, b: number) => (a * 31) ^ (b * 17),
      call: (memoized, i) => memoized(i % 97, (i * 7) % 101),
    },
    'three-args': {
      title: 'Number, string, boolean',
      example: 'fn(1, \'a\', true)',
      libraries: manyPrimitives,
      fn: (a: number, b: string, c: boolean) => a * 31 + b.length * 7 + (c ? 1 : 0),
      call: (memoized, i) => memoized(i % 97, tags[i % 11]!, i % 2 === 0),
    },
    'instance': {
      title: 'Same class instance',
      example: 'fn(user)',
      libraries: asIs,
      fn: (user: User) => user.name.length,
      call: (memoized, i) => memoized(users[i]!),
    },
  },

  'Cached calls with a new but equal object each time': {
    'small-object': {
      title: 'Small object',
      example: 'fn({ id: 1, … })',
      libraries: oneByValue,
      fn: (value: ReturnType<typeof smallObject>) => value.id + value.nested.score,
      call: (memoized, i) => memoized(smallObject(i)),
    },
    'large-object': {
      title: 'Large nested object',
      example: 'fn({ filters: […], … })',
      libraries: oneByValue,
      fn: (value: ReturnType<typeof largeObject>) => value.page + value.filters.length,
      call: (memoized, i) => memoized(largeObject(i)),
    },
    'mixed-args': {
      title: 'Number and options object',
      example: 'fn(1, { depth: 2 })',
      libraries: manyByValue,
      fn: (id: number, options: { verbose: boolean, depth: number }) => id * 31 + options.depth,
      call: (memoized, i) => memoized(i % 79, { verbose: i % 2 === 0, depth: i % 5 }),
    },
    'array': {
      title: 'Array of 20 numbers',
      example: 'fn([1, 2, …])',
      libraries: oneByValue,
      fn: (values: number[]) => values.length + values[0]!,
      call: (memoized, i) => memoized(range(20, j => i + j)),
    },
    'date': {
      title: 'Date',
      example: 'fn(new Date(0))',
      libraries: oneByValue,
      fn: (date: Date) => date.getTime() % 1000,
      call: (memoized, i) => memoized(new Date(i * 86_400_001)),
    },
    'map': {
      title: 'Map',
      example: 'fn(new Map([[\'a\', 1]]))',
      // A bare JSON.stringify turns every Map into `{}`.
      libraries: keyedBy((map: Map<string, number>) => JSON.stringify([...map]), asIs.memoza!),
      fn: (map: Map<string, number>) => map.get('a')! + map.size,
      call: (memoized, i) => memoized(new Map([['a', i], ['b', i + 1], ['c', i + 2]])),
    },
  },

  'Cached calls with options': {
    'max-age': {
      title: 'String with `maxAge`',
      example: '{ maxAge: 3_600_000 }',
      libraries: {
        memoza: { create: fn => memoza(fn, { maxAge: 3_600_000 }) },
        memoize: { create: fn => memoizePkg(fn, { maxAge: 3_600_000 }) },
        memoizee: { create: fn => memoizee(fn, { maxAge: 3_600_000 }) },
      },
      fn: (s: string) => s.length,
      call: (memoized, i) => memoized(strings[i]!),
    },
    'custom-key': {
      title: 'Custom key',
      example: '{ cacheKey: user => user.id }',
      libraries: keyedBy((user: User) => user.id, { custom: true, create: fn => memoza(fn, { cacheKey: user => user.id }) }),
      fn: (user: User) => user.name.length,
      call: (memoized, i) => memoized(users[i]!),
    },
  },

  'First calls (nothing cached yet)': {
    'string-miss': {
      title: 'String',
      example: 'fn(\'a\')',
      libraries: stringOnly,
      fn: (s: string) => s.length,
      call: (memoized, i) => memoized(missStrings[i]!),
      misses: true,
    },
    'two-args-miss': {
      title: 'Two numbers',
      example: 'fn(1, 2)',
      libraries: manyPrimitives,
      fn: (a: number, b: number) => a ^ b,
      call: (memoized, i) => memoized(i % 250, i),
      misses: true,
    },
    'object-miss': {
      title: 'Small object',
      example: 'fn({ id: 1, … })',
      libraries: oneByValue,
      fn: (value: ReturnType<typeof smallObject>) => value.id + value.nested.score,
      call: (memoized, i) => memoized(smallObject(i)),
      misses: true,
    },
  },
}

// The suites drawn as charts; the rest only appear in the full tables.
const CHARTS = ['string', 'two-args', 'instance', 'small-object', 'large-object']

function median(values: number[]) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
}

// --- child: one library, one suite, one process ----------------------------

let sink = 0

/** Nanoseconds per call. */
function trial({ fn, call, misses }: Suite, create: Create): number {
  const memoized = create(fn)
  const count = misses ? MISS_COUNT : KEYS
  const rounds = misses ? 1 : HIT_ROUNDS

  if (!misses) {
    for (let i = 0; i < WARMUP_ROUNDS; i++)
      sink ^= call(memoized, i % count)
  }

  const start = performance.now()
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < count; i++)
      sink ^= call(memoized, i)
  }
  return (performance.now() - start) * 1e6 / (rounds * count)
}

// A wrong key function is fast but useless, so check the answers first. Runs
// in the parent: extra calls in the timed process would skew its JIT.
function verify(suite: Suite, create: Create) {
  const memoized = create(suite.fn)
  if (suite.fn.length === 0)
    return

  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < KEYS; i++) {
      if (suite.call(memoized, i) !== suite.call(suite.fn, i))
        throw new Error(`wrong cached result for call ${i}`)
    }
  }
}

const suites = Object.assign({}, ...Object.values(GROUPS)) as Record<string, Suite>
const [suiteId, library] = process.argv.slice(2)

if (suiteId !== undefined && library !== undefined) {
  const suite = suites[suiteId]
  const setup = suite?.libraries[library as Library]
  if (!suite || !setup) {
    console.error(`unknown suite/library: ${suiteId} ${library}`)
    process.exit(1)
  }

  // The best trial, since other programs can only ever slow one down.
  console.log(JSON.stringify({ ns: Math.min(...range(TRIALS, () => trial(suite, setup.create))), sink }))
  process.exit(0)
}

// --- parent: spawn one process per library ---------------------------------

function runChild(suite: string, lib: string): number {
  const child = Bun.spawnSync([process.execPath, import.meta.path, suite, lib], { stdout: 'pipe', stderr: 'pipe' })
  if (child.exitCode !== 0)
    throw new Error(`${suite}/${lib} failed:\n${child.stderr.toString()}`)
  return JSON.parse(child.stdout.toString()).ns
}

const libraries = Object.keys(stringOnly) as Library[]
const tables: string[] = []
const charts: string[] = []

for (const [group, groupSuites] of Object.entries(GROUPS)) {
  const columns = libraries.filter(lib => Object.values(groupSuites).some(suite => suite.libraries[lib]))
  const rows = [
    ['Arguments', 'Example', ...columns],
    ['---', '---', ...columns.map(() => '--:')],
  ]

  for (const [id, suite] of Object.entries(groupSuites)) {
    const used = columns.filter(lib => suite.libraries[lib])
    for (const lib of used)
      verify(suite, suite.libraries[lib]!.create)

    // Libraries take turns, so a busy moment does not hit just one of them.
    const runs = range(RUNS, () => used.map(lib => runChild(id, lib)))
    const ns = new Map(used.map((lib, i) => [lib, median(runs.map(run => run[i]!))]))
    const fastest = Math.min(...ns.values())
    if (CHARTS.includes(id))
      charts.push(chart({ title: suite.title, example: suite.example, ns: Object.fromEntries(ns) }))

    rows.push([suite.title, `\`${suite.example}\``, ...columns.map((lib) => {
      const value = ns.get(lib)
      if (value === undefined)
        return '–'
      const text = value < 10 ? value.toFixed(1) : Math.round(value).toLocaleString('en-US')
      const cell = value <= fastest * 1.1 ? `**${text}**` : text
      return suite.libraries[lib]!.custom ? `${cell} ¹` : cell
    })])
  }

  const widths = rows[0]!.map((_, column) => Math.max(...rows.map(row => row[column]!.length)))
  const lines = rows.map(row => `| ${row.map((cell, column) => cell.padEnd(widths[column]!)).join(' | ')} |`)
  tables.push(`### ${group}\n\n${lines.join('\n')}`)
  console.log(`\n${tables.at(-1)}`)
}

const versions = libraries.map((lib) => {
  const path = lib === 'memoza' ? 'package.json' : `node_modules/${lib}/package.json`
  return `${lib} ${JSON.parse(readFileSync(path, 'utf8')).version}`
})
const environment = `Bun ${Bun.version}, ${cpus()[0]!.model}. ${versions.join(', ')}.`
console.log(`\n${environment}`)

console.log(`\n${charts.join('\n\n')}`)

if (process.argv.includes('--write')) {
  const readme = readFileSync('README.md', 'utf8')
  const replaceBlock = (text: string, name: string, content: string) => {
    const start = `<!-- ${name}:start -->`
    const from = text.indexOf(start)
    const to = text.indexOf(`<!-- ${name}:end -->`)
    if (from === -1 || to === -1)
      throw new Error(`README.md has no ${name} markers`)
    return `${text.slice(0, from + start.length)}\n\n${content}\n\n${text.slice(to)}`
  }

  const withCharts = replaceBlock(readme, 'charts', charts.join('\n\n'))
  writeFileSync('README.md', replaceBlock(withCharts, 'bench', `${tables.join('\n\n')}\n\n${environment}`))
}
