export interface ChartRow {
  title: string
  example: string
  /** Nanoseconds per call by library. */
  ns: Record<string, number>
}

const WIDTH = 32
// Bars longer than this many times the fastest one are cut, or the fast
// libraries would all shrink to nothing.
const MAX_RATIO = 8

function verdict(ns: Record<string, number>): string {
  const rival = Math.min(...Object.entries(ns).filter(([name]) => name !== 'memoza').map(([, value]) => value))
  const ratio = rival / ns.memoza!
  if (ratio > 1.1)
    return `memoza is ${ratio.toFixed(1)}x faster than the next one`
  if (ratio < 1 / 1.1)
    return `memoza is ${(1 / ratio).toFixed(1)}x slower than the fastest`
  return 'memoza ties with the fastest'
}

/** A text bar chart, which GitHub and npm both show as is. */
export function chart({ title, example, ns }: ChartRow): string {
  const sorted = Object.entries(ns).sort(([, a], [, b]) => a - b)
  const longest = Math.min(sorted.at(-1)![1], sorted[0]![1] * MAX_RATIO)
  const nameWidth = Math.max(...sorted.map(([name]) => name.length))

  const bars = sorted.map(([name, value]) => {
    const length = Math.max(1, Math.round(Math.min(value / longest, 1) * WIDTH))
    const bar = '█'.repeat(length) + (value > longest ? '…' : '')
    const label = value < 10 ? value.toFixed(1) : Math.round(value).toLocaleString('en-US')
    return `${name.padEnd(nameWidth)}  ${bar} ${label} ns`
  })
  return `**${title}** \`${example}\`: ${verdict(ns)}\n\n\`\`\`text\n${bars.join('\n')}\n\`\`\``
}
