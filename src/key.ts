import { stringify } from 'devalue'

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

// Builds a key for anything `JSON.stringify` would conflate. Lengths are
// part of the key so that concatenated parts stay unambiguous; `undefined`
// means the value can only be compared by reference.
function walk(value: unknown, parents: object[]): string | undefined {
  switch (typeof value) {
    case 'undefined':
      return 'u'
    case 'boolean':
    case 'bigint':
      return `${typeof value}${value}`
    case 'string':
      return `s${value.length}:${value}`
    case 'number':
      return Object.is(value, -0) ? 'n-0' : `n${value}`
    case 'object':
      break
    default:
      return undefined
  }

  return value === null ? 'l' : walkObject(value, parents)
}

function walkObject(value: object, parents: object[]): string | undefined {
  const cycleIndex = parents.indexOf(value)
  if (cycleIndex !== -1)
    return `r${cycleIndex}`

  // Each branch loops by itself: collecting the parts into one array first
  // makes this up to twice as slow.
  let key: string
  parents.push(value)
  if (Array.isArray(value)) {
    key = '[|'
    for (let index = 0; index < value.length; index++) {
      const item = walk(value[index], parents)
      if (item === undefined)
        return undefined
      key += `${item},`
    }
  }
  else if (isPlainObject(value)) {
    // `Object.keys` skips symbol keys, and those only compare by identity.
    if (Object.getOwnPropertySymbols(value).length > 0)
      return undefined
    key = 'o'
    for (const name of Object.keys(value)) {
      const item = walk(value[name], parents)
      if (item === undefined)
        return undefined
      key += `${name.length}:${name}=${item},`
    }
  }
  else if (value instanceof Map) {
    key = 'm'
    for (const [entryKey, entryValue] of value) {
      const name = walk(entryKey, parents)
      const item = name && walk(entryValue, parents)
      if (item === undefined)
        return undefined
      key += `${name}=${item},`
    }
  }
  else if (value instanceof Set) {
    key = 't'
    for (const entry of value) {
      const item = walk(entry, parents)
      if (item === undefined)
        return undefined
      key += `${item},`
    }
  }
  else {
    parents.pop()
    return leafKey(value)
  }

  parents.pop()
  // Closes the container, so that its items cannot pass for its parent's.
  return `${key};`
}

function leafKey(value: object): string | undefined {
  if (value instanceof Date)
    return `d${value.getTime()}`
  if (value instanceof RegExp)
    return `x${value.source.length}:${value.source}${value.flags}`

  // Class instances: devalue rejects them anyway, and a throw per call is
  // slow. A null grandparent prototype means a plain object from another
  // realm, which devalue can still handle.
  if (Object.prototype.toString.call(value) === '[object Object]'
    && Object.getPrototypeOf(Object.getPrototypeOf(value)) !== null) {
    return undefined
  }

  try {
    return `v${stringify(value)}`
  }
  catch {
    return undefined
  }
}

// True when `JSON.stringify` keys the value exactly: plain objects and
// arrays of strings, booleans, null and finite numbers other than -0.
// Native stringify is much faster than building the key by hand. Deep
// nesting (or a cycle) bails out to the structural walk.
function isJsonSafe(value: unknown, depth: number): boolean {
  if (typeof value === 'string' || typeof value === 'boolean' || value === null)
    return true
  if (typeof value === 'number')
    return Number.isFinite(value) && (value !== 0 || 1 / value > 0)
  if (typeof value !== 'object' || depth > 32)
    return false

  if (Array.isArray(value)) {
    // Holes read as undefined, so they bail out too.
    for (let index = 0; index < value.length; index++) {
      if (!isJsonSafe(value[index], depth + 1))
        return false
    }
    return true
  }

  if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length > 0)
    return false

  for (const propertyKey in value) {
    if (!isJsonSafe(value[propertyKey], depth + 1))
      return false
  }
  return true
}

/** The by-value key of an object, or `undefined` if it has none. */
export function getCacheKey(value: object): string | undefined {
  // JSON starts with `{`, `["`, `[1`…, never with one of the tags in `walk`.
  return isJsonSafe(value, 0) ? JSON.stringify(value) : walk(value, [])
}
