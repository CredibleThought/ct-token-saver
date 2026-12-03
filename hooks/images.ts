// Screenshot accounting: finds image blocks in tool output and estimates
// what each costs the model. Pure: no `$`.
//
// Claude charges for an image by its pixel area, about one token per 750
// pixels, after scaling anything larger than its limit down. The figures
// match BorderSnap's Copy for AI estimate.

const PIXELS_PER_TOKEN = 750
const MAX_LONG_EDGE = 2576
const MAX_TOKENS = 4784

export function imageTokens(w: number, h: number): number {
  if (w <= 0 || h <= 0) return 0
  let fw = w
  let fh = h
  const longest = Math.max(fw, fh)
  if (longest > MAX_LONG_EDGE) {
    const scale = MAX_LONG_EDGE / longest
    fw *= scale
    fh *= scale
  }
  return Math.min(Math.ceil((fw * fh) / PIXELS_PER_TOKEN), MAX_TOKENS)
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_INDEX = new Map<string, number>([...B64].map((c, i) => [c, i]))

// Decodes the first `maxBytes` bytes of a base64 string. The module has no
// atob or Buffer, and only an image's header is needed.
export function decodeHead(b64: string, maxBytes: number): Uint8Array {
  const chars = Math.min(b64.length, Math.ceil(maxBytes / 3) * 4)
  const out: number[] = []
  let bits = 0
  let acc = 0
  for (let i = 0; i < chars && out.length < maxBytes; i++) {
    const v = B64_INDEX.get(b64[i] as string)
    if (v === undefined) continue // padding, whitespace, URL-safe oddities
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out.push((acc >> bits) & 0xff)
    }
  }
  return Uint8Array.from(out)
}

const be16 = (b: Uint8Array, i: number) => ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0)
const le16 = (b: Uint8Array, i: number) => (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8)
const be32 = (b: Uint8Array, i: number) => be16(b, i) * 65536 + be16(b, i + 2)
const le24 = (b: Uint8Array, i: number) => le16(b, i) | ((b[i + 2] ?? 0) << 16)

export type Size = { width: number; height: number }

// Width and height from a PNG, JPEG, GIF or WebP header; undefined when the
// bytes are none of these or the header lies past what was decoded.
export function imageSize(b: Uint8Array): Size | undefined {
  // PNG: IHDR is the first chunk.
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b.length >= 24) {
    return { width: be32(b, 16), height: be32(b, 20) }
  }
  // GIF
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b.length >= 10) {
    return { width: le16(b, 6), height: le16(b, 8) }
  }
  // WebP
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45 && b.length >= 30) {
    const kind = String.fromCharCode(b[12] ?? 0, b[13] ?? 0, b[14] ?? 0, b[15] ?? 0)
    if (kind === 'VP8X') return { width: le24(b, 24) + 1, height: le24(b, 27) + 1 }
    if (kind === 'VP8 ') return { width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff }
    if (kind === 'VP8L') {
      const bits = (b[21] ?? 0) | ((b[22] ?? 0) << 8) | ((b[23] ?? 0) << 16) | ((b[24] ?? 0) << 24)
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
  }
  // JPEG: walk the markers to the first start-of-frame.
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return undefined
      const marker = b[i + 1] ?? 0
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: be16(b, i + 7), height: be16(b, i + 5) }
      }
      i += 2 + be16(b, i + 2)
    }
  }
  return undefined
}

// Enough of the file to reach a JPEG's frame header past typical EXIF data.
const HEAD_BYTES = 96 * 1024

export type Shot = Size & { tokens: number; data: string; mimeType: string }

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v)

// The base64 data of an image block, in MCP form ({ type: 'image', data })
// or Messages API form ({ type: 'image', source: { data } }), with its type.
function imageData(block: unknown): { data: string; mimeType: string } | undefined {
  if (!isRec(block) || block.type !== 'image') return undefined
  if (typeof block.data === 'string') {
    return { data: block.data, mimeType: typeof block.mimeType === 'string' ? block.mimeType : 'image/png' }
  }
  const src = block.source
  if (isRec(src) && typeof src.data === 'string') {
    return { data: src.data, mimeType: typeof src.media_type === 'string' ? src.media_type : 'image/png' }
  }
  return undefined
}

function blocksOf(result: unknown): readonly unknown[] {
  if (Array.isArray(result)) return result
  if (isRec(result) && Array.isArray(result.content)) return result.content
  return []
}

// Every image a tool result carries, with its estimated token cost.
export function findShots(result: unknown): Shot[] {
  const shots: Shot[] = []
  for (const block of blocksOf(result)) {
    const image = imageData(block)
    if (image === undefined) continue
    const size = imageSize(decodeHead(image.data, HEAD_BYTES))
    if (size === undefined || size.width <= 0 || size.height <= 0) continue
    shots.push({ ...size, ...image, tokens: imageTokens(size.width, size.height) })
  }
  return shots
}

// Added to the system prompt while Headroom is on: steers the model away
// from screenshots it does not need. Shrinking a screenshot after the tool
// returns it would break clicks, whose coordinates come from the image.
export const SCREENSHOT_PROMPT = [
  '# Screenshots (token saver)',
  'Each screenshot costs about width × height / 750 input tokens and stays in the conversation, re-read on every later request. When controlling a browser or desktop:',
  '- To read text, find an element or confirm that something changed, prefer the page-text, accessibility-tree or find tools over a screenshot.',
  '- When a screenshot tool offers a scale option, use about 0.5 for overview shots where only the layout matters. Use full scale, or zoom into a region, when you need small text or exact click positions.',
  '- Do not take a screenshot only to confirm an action whose tool result already says it succeeded.',
].join('\n')
