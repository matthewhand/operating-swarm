/**
 * A PNG reader, from `node:zlib` and nothing else.
 *
 * Reading painted pixels needs a decoded image and this repository has no image
 * decoder dependency. Adding one to read a few numbers would be the wrong trade,
 * so the decoding is four chunk reads and five scanline filters over
 * `inflateSync`. Chromium writes 8-bit non-interlaced RGB(A), which is exactly
 * what {@link decodePng} accepts, and it refuses anything else rather than
 * returning a plausible wrong answer.
 *
 * ## Why this is a shared module
 *
 * `measure-badge-working-ring-2110.mjs` grew this first, for a badge whose ring
 * had to be read out of its own pixels rather than trusted from a resolved
 * colour. The #2118 badge/cluster question needs the same thing for the opposite
 * reason: the shipped assertion read two rects, and the fix has to be shown with
 * the pixels it actually changes. Two copies of an image decoder are two things
 * that can disagree about what Chromium painted, so there is one.
 *
 * ## Honesty of the reader
 *
 * Every claim downstream is only as good as this function, so callers that
 * measure something visible are expected to point it at a colour the browser is
 * known to have painted and refuse to report if the two disagree
 * (`measure-badge-working-ring-2110.mjs` does exactly that with its
 * `assertDecoderIsHonest`). The decoder itself cannot know the browser's intent;
 * it can only refuse malformed input, which is what it does.
 */
import { inflateSync } from 'node:zlib'

/** Read an 8-bit non-interlaced RGB or RGBA PNG into raw channel bytes. */
export function decodePng(buffer) {
  if (buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('not a PNG')
  let off = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat = []
  while (off + 8 <= buffer.length) {
    const len = buffer.readUInt32BE(off)
    const type = buffer.toString('ascii', off + 4, off + 8)
    const data = buffer.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    off += 12 + len
  }
  if (bitDepth !== 8) throw new Error(`unsupported PNG bit depth ${bitDepth}`)
  if (interlace !== 0) throw new Error('interlaced PNG is not produced by Chromium and is not supported')
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0
  if (!channels) throw new Error(`unsupported PNG colour type ${colorType}`)
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  if (raw.length < height * (stride + 1)) {
    throw new Error(`short PNG payload: ${raw.length} for ${height} rows of ${stride}`)
  }
  const out = Buffer.alloc(height * stride)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride)
    const cur = out.subarray(y * stride, (y + 1) * stride)
    for (let i = 0; i < stride; i += 1) {
      const a = i >= channels ? cur[i - channels] : 0
      const b = prev[i]
      const c = i >= channels ? prev[i - channels] : 0
      const x = line[i]
      let v
      if (filter === 0) v = x
      else if (filter === 1) v = x + a
      else if (filter === 2) v = x + b
      else if (filter === 3) v = x + ((a + b) >> 1)
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)
      } else throw new Error(`unknown PNG scanline filter ${filter}`)
      cur[i] = v & 0xff
    }
    prev = cur
  }
  return { width, height, channels, data: out }
}

/** One pixel as `{ r, g, b }`, or `null` outside the image. */
export const pixelAt = (png, x, y) => {
  if (x < 0 || y < 0 || x >= png.width || y >= png.height) return null
  const i = (y * png.width + x) * png.channels
  return { r: png.data[i], g: png.data[i + 1], b: png.data[i + 2] }
}

/**
 * The share of pixels inside `region` whose largest absolute per-channel
 * difference between two decodes of the SAME clip exceeds `threshold`, plus the
 * count it was taken over.
 *
 * `region` is in the clip's own coordinates, which is what makes the number
 * honest: the caller passes the box it actually cares about (the cluster's rect,
 * the badge's rect) rather than a share of a whole screenshot, so a badge that
 * covers nothing is reported as `0 of N` and a badge that covers part of a
 * control is reported as a share of that control's own pixels.
 *
 * The threshold is the same sub-pixel rule the #2110 ring gate uses: a glyph edge
 * is blended with its surface, so the interesting question is which pixels
 * CHANGED, not which are exactly equal.
 */
export function diffShare(a, b, region, threshold = 8) {
  const x0 = Math.max(0, Math.round(region.left))
  const y0 = Math.max(0, Math.round(region.top))
  const x1 = Math.min(a.width, Math.round(region.right))
  const y1 = Math.min(a.height, Math.round(region.bottom))
  let changed = 0
  let total = 0
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const pa = pixelAt(a, x, y)
      const pb = pixelAt(b, x, y)
      total += 1
      if (!pa || !pb) continue
      if (Math.max(Math.abs(pa.r - pb.r), Math.abs(pa.g - pb.g), Math.abs(pa.b - pb.b)) > threshold) {
        changed += 1
      }
    }
  }
  return { changed, total, share: total ? +(changed / total).toFixed(4) : 0 }
}