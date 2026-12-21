/**
 * Mint gate: what POST /api/memes checks before a meme reaches the public feed.
 *
 * 1. Every URL is a public https link (`assertPublicUrl`, so no private IPs, no
 *    `file:`, no `localhost`).
 * 2. The still actually is an image: magic bytes say png / gif / jpeg / webp, and
 *    its header gives real dimensions of at least MIN_SIDE px.
 * 3. Small or tiny-dimension files, where junk tends to land, get one cheap
 *    vision MEME/JUNK verdict on Bedrock Nova Lite. A model error
 *    fails open, since a meme should not be rejected because Bedrock hiccupped.
 *
 * The 2026-11-24 junk batch (internal-address image URLs, 70–150 byte "png" uploads
 * that were really text or svg) fails steps 1 and 2. Step 3 is for real images that
 * aren't memes: blank squares, logos, test pixels.
 */
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime'
import { HttpError } from './http'
import { type ImageSize, imageSizeFromBuffer } from './imageSize'
import { assertPublicUrl, SafeFetchError, safeFetch } from './safeFetch'

export type ImageFormat = 'png' | 'gif' | 'jpeg' | 'webp'

/** Smallest side, in px, a minted still may have. */
export const MIN_SIDE = 32
/** Files under this many bytes go through the classifier. */
export const SMALL_BYTES = 64 * 1024
/** Stills whose longer side is under this go through the classifier. */
export const SMALL_SIDE = 256

const HEAD_BYTES = 64 * 1024
const FULL_MAX_BYTES = 5 * 1024 * 1024
const CLASSIFIER_MODEL = 'amazon.nova-lite-v1:0'
// one-word MEME/JUNK beat a yes/no question in testing: yes/no let a bare logo through
const CLASSIFIER_PROMPT =
  'You moderate a meme site. Reply with exactly one word: MEME if this image is content ' +
  'people would share (a meme, reaction image, joke, cartoon, photo or artwork), or JUNK if ' +
  'it is blank, a solid colour, a test image, a company logo by itself, or a placeholder.'

export const gateCopy = {
  badUrl: 'image must be a public https link',
  unreachable: 'could not fetch that image — check the link is public',
  notImage: 'that file is not a png, gif, jpeg or webp image',
  tooSmall: `image is too small — at least ${MIN_SIDE}px on each side`,
  notMeme: "that doesn't look like a meme — try a different image",
}

/** Container from magic bytes; null for anything else (text, svg, html...). */
export function sniffFormat(buf: Buffer): ImageFormat | null {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a)
    return 'png'
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) return 'gif'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg'
  if (
    buf.length >= 12 &&
    buf.toString('latin1', 0, 4) === 'RIFF' &&
    buf.toString('latin1', 8, 12) === 'WEBP'
  )
    return 'webp'
  return null
}

/** Total object size from a ranged (206) or whole (200) response; null when unknown. */
export function totalBytes(status: number, headers: Headers, got: number): number | null {
  const range = headers.get('content-range')
  const m = range && /\/(\d+)\s*$/.exec(range)
  if (m) return Number(m[1])
  if (status === 200) return got
  return null
}

export interface Fetched {
  body: Buffer
  status: number
  headers: Headers
}

export interface GateDeps {
  /** Fetch `url`; with `head`, only the first HEAD_BYTES are needed. */
  fetch: (url: string, head: boolean) => Promise<Fetched>
  /** true = looks like a meme. Throwing means "no verdict" (the gate fails open). */
  classify: (image: Buffer, format: ImageFormat) => Promise<boolean>
  warn: (msg: string, data: Record<string, unknown>) => void
}

const bedrock = new BedrockRuntimeClient({})

export const liveDeps: GateDeps = {
  fetch: async (url, head) => {
    const res = await safeFetch(url, {
      headers: head
        ? { accept: 'image/*', range: `bytes=0-${HEAD_BYTES - 1}` }
        : { accept: 'image/*' },
      maxBytes: head ? 512 * 1024 : FULL_MAX_BYTES,
      timeoutMs: 6000,
    })
    return { body: res.body, status: res.status, headers: res.headers }
  },
  classify: async (image, format) => {
    const res = await bedrock.send(
      new ConverseCommand({
        modelId: CLASSIFIER_MODEL,
        messages: [
          {
            role: 'user',
            content: [{ image: { format, source: { bytes: image } } }, { text: CLASSIFIER_PROMPT }],
          },
        ],
        inferenceConfig: { maxTokens: 3, temperature: 0 },
      }),
    )
    const text = res.output?.message?.content?.[0]?.text?.trim().toLowerCase() ?? ''
    if (text.startsWith('meme')) return true
    if (text.startsWith('junk')) return false
    throw new Error(`unparseable verdict: ${JSON.stringify(text)}`)
  },
  warn: (msg, data) => console.warn(JSON.stringify({ level: 'WARN', msg, ...data })),
}

async function requirePublicHttps(raw: string): Promise<void> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new HttpError(400, gateCopy.badUrl)
  }
  if (url.protocol !== 'https:') throw new HttpError(400, gateCopy.badUrl)
  try {
    await assertPublicUrl(url)
  } catch (err) {
    if (err instanceof SafeFetchError) throw new HttpError(400, gateCopy.badUrl)
    throw err
  }
}

async function fetchOrReject(deps: GateDeps, url: string, head: boolean): Promise<Fetched> {
  try {
    return await deps.fetch(url, head)
  } catch (err) {
    if (err instanceof SafeFetchError) throw new HttpError(400, gateCopy.unreachable)
    throw err
  }
}

export interface MintArt {
  imageUrl: string
  /** png twin of a webp meme (the still the og card and dims use). */
  ogImageUrl: string | null
  videoUrl: string | null
}

/**
 * Throws HttpError(400/422) when the art should not be minted; otherwise returns
 * the still's intrinsic dimensions.
 */
export async function checkMintArt(art: MintArt, deps: GateDeps = liveDeps): Promise<ImageSize> {
  await requirePublicHttps(art.imageUrl)
  if (art.ogImageUrl) await requirePublicHttps(art.ogImageUrl)
  if (art.videoUrl) await requirePublicHttps(art.videoUrl)

  const main = await fetchOrReject(deps, art.imageUrl, true)
  const mainFormat = sniffFormat(main.body)
  if (!mainFormat) throw new HttpError(400, gateCopy.notImage)

  // webp has no header parser here: its png twin stands in for dims and the classifier
  let still = main
  let stillUrl = art.imageUrl
  let format: ImageFormat = mainFormat
  if (mainFormat === 'webp') {
    if (!art.ogImageUrl) throw new HttpError(400, gateCopy.notImage)
    still = await fetchOrReject(deps, art.ogImageUrl, true)
    stillUrl = art.ogImageUrl
    const twin = sniffFormat(still.body)
    if (!twin || twin === 'webp') throw new HttpError(400, gateCopy.notImage)
    format = twin
  }

  const dims = imageSizeFromBuffer(still.body)
  if (!dims) throw new HttpError(400, gateCopy.notImage)
  if (Math.min(dims.width, dims.height) < MIN_SIDE) throw new HttpError(400, gateCopy.tooSmall)

  const bytes = totalBytes(still.status, still.headers, still.body.length)
  const small =
    (bytes !== null && bytes < SMALL_BYTES) || Math.max(dims.width, dims.height) < SMALL_SIDE
  if (!small) return dims

  // the classifier needs the whole file; a ranged head may only be part of it
  let image = still.body
  if (bytes === null || bytes > image.length) {
    image = (await fetchOrReject(deps, stillUrl, false)).body
  }
  let verdict: boolean
  try {
    verdict = await deps.classify(image, format)
  } catch (err) {
    deps.warn('mint classifier gave no verdict; allowing', {
      url: stillUrl,
      error: err instanceof Error ? err.message : String(err),
    })
    return dims
  }
  if (!verdict) {
    deps.warn('mint rejected by classifier', { url: stillUrl, bytes, ...dims })
    throw new HttpError(422, gateCopy.notMeme)
  }
  return dims
}
