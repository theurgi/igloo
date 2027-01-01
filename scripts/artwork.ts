#!/usr/bin/env bun
// Draw igloo's artwork as pixel art and write it to docs/assets/ as SVG:
//
//   bun scripts/artwork.ts
//
//   igloo.svg     A cyborg penguin walks into an igloo as snow falls, animated in CSS steps.
//                 With reduced motion, or where CSS animation doesn't run, the penguin stands
//                 outside.
//   mark.svg      The igloo in snow, 16 pixels square, for a favicon or an avatar.
//   wordmark.svg  "igloo" in square ice bricks.
//
// Each figure is a grid of palette keys, "." for transparent, written as one rect per run of a
// colour along a row. The artwork is under the repository's license, as the code is.

import { mkdirSync, writeFileSync } from 'node:fs'
import * as path from 'node:path'

type Grid = Array<Array<string>>

const palette: Record<string, string> = {
  K: '#111a28', // outline
  B: '#2c3a52', // penguin's back
  w: '#f4f7fb', // belly
  O: '#f5a524', // beak, feet
  o: '#c97a10', // beak's shade
  M: '#9aabc2', // metal
  m: '#5f7190', // metal's shade
  C: '#2ee6ff', // cyborg eye
  I: '#e6f2fc', // ice
  J: '#d2e6f7', // deep ice
  i: '#a8c8e3', // mortar
  j: '#7fa6c9', // ice's shade
  h: '#ffffff', // glint
  D: '#1d2b44', // doorway
  '*': '#9cccf0', // snow
  r: '#dcebf8', // rim, which keeps a figure apart from a dark background
}

const colour = (key: string): string => {
  const hex = palette[key]
  if (hex === undefined) throw new Error(`no colour for ${JSON.stringify(key)}`)
  return hex
}

const blank = (w: number, h: number): Grid =>
  Array.from({ length: h }, () => Array.from({ length: w }, () => '.'))
const widthOf = (g: Grid) => g[0]?.length ?? 0
const at = (g: Grid, x: number, y: number) => g[y]?.[x] ?? '.'
const put = (g: Grid, x: number, y: number, key: string) => {
  const row = g[y]
  if (row !== undefined && x >= 0 && x < row.length) row[x] = key
}

const sprite = (rows: Array<string>): Grid => {
  const w = rows[0]?.length ?? 0
  for (const [n, row] of rows.entries()) {
    if (row.length !== w) throw new Error(`sprite row ${n} is ${row.length} wide, not ${w}`)
  }
  return rows.map(row => row.split(''))
}

const stamp = (
  g: Grid,
  s: Grid,
  ox: number,
  oy: number,
  keep: (x: number, y: number) => boolean = () => true,
) => {
  for (const [dy, row] of s.entries()) {
    for (const [dx, key] of row.entries()) {
      if (key !== '.' && keep(ox + dx, oy + dy)) put(g, ox + dx, oy + dy, key)
    }
  }
}

const sides = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const
const corners = [
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
] as const

// Colours every empty pixel beside a filled one. Counting diagonal neighbours too squares the
// outline's corners.
const outline = (g: Grid, key: string, diagonal: boolean) => {
  const around = diagonal ? [...sides, ...corners] : sides
  const add: Array<[number, number]> = []
  for (const [y, row] of g.entries()) {
    for (const [x, here] of row.entries()) {
      if (here === '.' && around.some(([dx, dy]) => at(g, x + dx, y + dy) !== '.')) add.push([x, y])
    }
  }
  for (const [x, y] of add) put(g, x, y, key)
}

const only = (g: Grid, keep: (key: string) => boolean): Grid =>
  g.map(row => row.map(key => (keep(key) ? key : '.')))

const withRim = (s: Grid): Grid => {
  const g = blank(widthOf(s) + 2, s.length + 2)
  stamp(g, s, 1, 1)
  outline(g, 'r', true)
  return g
}

// An outlined dome of radius r in ice bricks, standing on a ground line, with an arched doorway
// dx from its middle. `inDoor` says whether a pixel, in the dome's own coordinates, is doorway.
function igloo(r: number, door: { dx: number; w: number; h: number }) {
  const course = 3
  const w = 2 * r + 2
  const h = r + 2
  const base = h - 1
  const cx = r + 1
  const g = blank(w, h)
  const dome = (x: number, y: number) =>
    y < base && (x + 0.5 - cx) ** 2 + (base - (y + 0.5)) ** 2 <= r * r
  const dcx = cx + door.dx
  const half = door.w / 2
  const archFrom = base - door.h + half
  const inDoor = (x: number, y: number) => {
    if (y >= base || y < base - door.h) return false
    const ex = x + 0.5 - dcx
    return y + 0.5 >= archFrom
      ? Math.abs(ex) <= half
      : ex * ex + (archFrom - (y + 0.5)) ** 2 <= half * half
  }
  for (let y = 0; y < base; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!dome(x, y)) continue
      const fromBase = base - 1 - y
      const mortar =
        fromBase % course === course - 1 || (x + (Math.floor(fromBase / course) % 2) * 3) % 6 === 0
      const shaded = x + 0.5 - cx > r * 0.5
      put(g, x, y, inDoor(x, y) ? 'D' : mortar ? 'i' : shaded ? 'j' : 'I')
    }
  }
  outline(g, 'K', false)
  for (let x = 0; x < w; x += 1) put(g, x, base, 'K')
  return { g, inDoor, w, h }
}

// Facing right, mid-stride; the second frame brings the feet together.
const penguinRows = [
  '......KKKK.....',
  '....KKBBBBKK...',
  '...KBBBBBBBBK..',
  '...KBBBBBmmmmK.',
  '..KBBBBBmMCCMK.',
  '..KBBBBBmMMMMKK',
  '..KBBBBBBwwOOOK',
  '..KBBBBBwwwKooK',
  '.KmBBBBwwwwwKK.',
  '.KMmBBBwwwwwK..',
  'KMMmBBwwwwwwK..',
  'KMMKBBwwwwwwK..',
  '.KK.KBwwwwwwK..',
  '....KBBwwwwBK..',
  '.....KBBBBBK...',
  '.....KOOK.KOOK.',
  '....KOOOK.KOOOK',
]
const penguin = sprite(penguinRows)
const penguinStep = sprite([...penguinRows.slice(0, 15), '......KOOKOOK..', '.....KOOOKOOOK.'])

const flake = sprite(['*.*', '.*.', '*.*'])
const plus = sprite(['.*.', '***', '.*.'])
const dot = sprite(['*'])
const crystal = sprite(['..*..', '*.*.*', '.***.', '*.*.*', '..*..'])

const rects = (g: Grid, ox = 0, oy = 0) => {
  let out = ''
  for (const [y, row] of g.entries()) {
    for (let x = 0; x < row.length;) {
      const key = row[x] ?? '.'
      let run = 1
      while (row[x + run] === key) run += 1
      if (key !== '.') {
        out += `<rect x="${x + ox}" y="${y + oy}" width="${run}" height="1" fill="${colour(key)}"/>`
      }
      x += run
    }
  }
  return out
}

const svg = (w: number, h: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w * 8}" height="${h * 8}" shape-rendering="crispEdges">` +
  `<!-- igloo's artwork, under the repository's license. Generated by scripts/artwork.ts. -->` +
  `${body}</svg>\n`

function scene(): string {
  const W = 72
  const H = 36
  const sky: Array<[Grid, number, number]> = [
    [crystal, 4, 3],
    [plus, 21, 1],
    [dot, 31, 6],
    [flake, 42, 2],
    [dot, 12, 11],
    [plus, 53, 8],
    [dot, 62, 3],
    [crystal, 29, 9],
    [dot, 3, 16],
    [dot, 47, 13],
    [flake, 66, 12],
    [dot, 25, 19],
    [plus, 6, 23],
  ]
  const snow = blank(W, H)
  for (const [s, x, y] of sky) stamp(snow, s, x, y)

  const dome = igloo(22, { dx: -8, w: 13, h: 19 })
  const ix = W - dome.w - 2
  const iy = H - dome.h
  const iglooLayer = blank(W, H)
  stamp(iglooLayer, dome.g, ix, iy)
  outline(iglooLayer, 'r', true)
  let doorLeft = W
  for (let x = 0; x < dome.w; x += 1) {
    if (dome.inDoor(x, dome.h - 2)) doorLeft = Math.min(doorLeft, ix + x)
  }

  // Inside the doorway the penguin fades into the dark: each of the first columns lays the door's
  // colour over it more opaquely than the last, and past them the igloo covers it outright. The
  // rim keeps the penguin apart from the sky, so it stops at the doorway rather than fading.
  const fade = [0.15, 0.3, 0.45, 0.6, 0.75, 0.9]
  const fadeFrom = doorLeft + 1
  const covered = fadeFrom + fade.length
  const front = iglooLayer.map((row, y) =>
    row.map((key, x) =>
      x >= covered || (x >= fadeFrom && !dome.inDoor(x - ix, y - iy)) ? key : '.',
    ),
  )
  let shade = ''
  for (const [n, alpha] of fade.entries()) {
    for (let y = iy; y < H; y += 1) {
      if (dome.inDoor(fadeFrom + n - ix, y - iy)) {
        shade += `<rect x="${fadeFrom + n}" y="${y}" width="1" height="1" fill="${colour('D')}" fill-opacity="${alpha}"/>`
      }
    }
  }

  // The penguin stands at x = 10 until animated: it walks in from beyond the left edge, a pixel a
  // step, until it is wholly covered, and the igloo stands empty for the rest of the loop.
  const frames = [withRim(penguin), withRim(penguinStep)]
  const stands = 10
  const py = H - 2 - penguin.length
  const from = -widthOf(frames[0] ?? [])
  const to = covered + 1
  const steps = to - from
  const walkSeconds = 6.8
  const period = walkSeconds + 2.2
  const stride = ((walkSeconds / steps) * 2).toFixed(3)
  const walkEnd = `${((walkSeconds / period) * 100).toFixed(1)}%`
  const css =
    `.walk{animation:walk ${period}s infinite}` +
    `@keyframes walk{0%{transform:translateX(${from - stands}px);animation-timing-function:steps(${steps},end)}${walkEnd},100%{transform:translateX(${to - stands}px)}}` +
    `.f2{opacity:0}` +
    `.f1{animation:f1 ${stride}s steps(1,end) infinite}` +
    `.f2{animation:f2 ${stride}s steps(1,end) infinite}` +
    `@keyframes f1{0%{opacity:1}50%{opacity:0}}` +
    `@keyframes f2{0%{opacity:0}50%{opacity:1}}` +
    `.snow{animation:snow ${(H * 0.22).toFixed(2)}s steps(${H},end) infinite}` +
    `@keyframes snow{to{transform:translateY(${H}px)}}` +
    `@media (prefers-reduced-motion:reduce){.walk,.snow,.f1,.f2{animation:none}.f2{opacity:0}}`
  const walker = (keep: (key: string) => boolean) =>
    `<g transform="translate(${stands} 0)"><g class="walk">` +
    frames.map((f, n) => `<g class="f${n + 1}">${rects(only(f, keep), -1, py)}</g>`).join('') +
    `</g></g>`

  return svg(
    W,
    H,
    `<style>${css}</style>` +
      `<g class="snow">${rects(snow)}${rects(snow, 0, -H)}</g>` +
      rects(iglooLayer) +
      `<clipPath id="lit"><rect x="0" y="0" width="${fadeFrom}" height="${H}"/></clipPath>` +
      `<g clip-path="url(#lit)">${walker(key => key === 'r')}</g>` +
      walker(key => key !== 'r') +
      shade +
      rects(front),
  )
}

function mark(): string {
  const g = blank(16, 16)
  const dome = igloo(7, { dx: 0, w: 5, h: 5 })
  stamp(g, dome.g, 0, 16 - dome.h)
  const flakes: Array<[Grid, number, number]> = [
    [crystal, 1, 0],
    [plus, 10, 1],
    [dot, 7, 3],
    [dot, 14, 6],
  ]
  for (const [s, x, y] of flakes) stamp(g, s, x, y, (px, py) => at(g, px, py) === '.')
  return svg(16, 16, rects(g))
}

// The wordmark's ice: staggered bricks four pixels high and eight long, a glint at each one's upper
// left, and deeper ice from the x-height's lower half down.
const wordmarkIce = (x: number, y: number) => {
  const bx = (x + (Math.floor(y / 4) % 2) * 4) % 8
  const by = y % 4
  if (by === 3 || bx === 7) return 'i'
  if ((by === 0 && bx <= 1) || (by === 1 && bx === 0)) return 'h'
  return y >= 20 ? 'J' : 'I'
}

function wordmark(): string {
  // Lower-case letters on a grid of blocks four pixels square, with the x-height from row 2 to 6
  // and the g's tail below.
  const glyphs: Record<string, Array<string>> = {
    i: ['#', '.', '#', '#', '#', '#', '#', '.', '.'],
    l: ['#', '#', '#', '#', '#', '#', '#', '.', '.'],
    g: ['....', '....', '####', '#..#', '#..#', '#..#', '####', '...#', '####'],
    o: ['....', '....', '####', '#..#', '#..#', '#..#', '####', '....', '....'],
  }
  const block = 4
  const gap = 6
  const rows = 9
  const letters = 'igloo'.split('').map(letter => {
    const glyph = glyphs[letter]
    if (glyph === undefined) throw new Error(`no glyph for ${letter}`)
    return glyph
  })
  const w = letters.reduce((sum, glyph) => sum + (glyph[0]?.length ?? 0) * block, 0)
  const g = blank(w + gap * (letters.length - 1), rows * block)
  let left = 0
  for (const glyph of letters) {
    for (const [uy, line] of glyph.entries()) {
      for (const [ux, cell] of line.split('').entries()) {
        if (cell !== '#') continue
        for (let dy = 0; dy < block; dy += 1) {
          for (let dx = 0; dx < block; dx += 1) {
            const x = left + ux * block + dx
            const y = uy * block + dy
            put(g, x, y, wordmarkIce(x, y))
          }
        }
      }
    }
    left += (glyph[0]?.length ?? 0) * block + gap
  }
  const rightEdge: Array<[number, number]> = []
  for (const [y, row] of g.entries()) {
    for (const [x, key] of row.entries()) {
      if (key !== '.' && key !== 'i' && at(g, x + 1, y) === '.') rightEdge.push([x, y])
    }
  }
  for (const [x, y] of rightEdge) put(g, x, y, 'j')

  const framed = blank(widthOf(g) + 4, g.length + 4)
  stamp(framed, g, 2, 2)
  outline(framed, 'K', true)
  outline(framed, 'r', true)
  return svg(widthOf(framed), framed.length, rects(framed))
}

const out = path.resolve(new URL('../docs/assets', import.meta.url).pathname)
mkdirSync(out, { recursive: true })
for (const [name, content] of [
  ['igloo.svg', scene()],
  ['mark.svg', mark()],
  ['wordmark.svg', wordmark()],
] as const) {
  writeFileSync(path.join(out, name), content)
}
