import assert from 'node:assert/strict'
import test from 'node:test'
import { HttpError } from './http'
import { checkMintArt, type GateDeps, gateCopy, sniffFormat, totalBytes } from './mintGate'
import { SafeFetchError } from './safeFetch'

// public IP literals skip DNS, so these tests never touch the network
const IMG = 'https://93.184.215.14/meme.png'
const TWIN = 'https://93.184.215.14/twin.png'

function png(width: number, height: number, size = 24): Buffer {
  const buf = Buffer.alloc(Math.max(size, 24))
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'latin1')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

const webp = (): Buffer => Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')

type Served = { body: Buffer; total?: number }

function deps(
  files: Record<string, Served>,
  verdict: boolean | Error = true,
): GateDeps & { calls: string[]; warns: string[] } {
  const calls: string[] = []
  const warns: string[] = []
  return {
    calls,
    warns,
    fetch: async (url, head) => {
      calls.push(`${head ? 'head' : 'full'}:${url}`)
      const f = files[url]
      if (!f) throw new SafeFetchError('upstream returned 404')
      const total = f.total ?? f.body.length
      const body = head ? f.body.subarray(0, 64 * 1024) : f.body
      const headers = new Headers(
        head ? { 'content-range': `bytes 0-${body.length - 1}/${total}` } : {},
      )
      return { body, status: head ? 206 : 200, headers }
    },
    classify: async () => {
      calls.push('classify')
      if (verdict instanceof Error) throw verdict
      return verdict
    },
    warn: (msg) => {
      warns.push(msg)
    },
  }
}

async function rejects(p: Promise<unknown>, status: number, message: string) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof HttpError)
    assert.equal(err.statusCode, status)
    assert.equal(err.message, message)
    return true
  })
}

const art = (imageUrl: string, extra: Partial<{ ogImageUrl: string; videoUrl: string }> = {}) => ({
  imageUrl,
  ogImageUrl: extra.ogImageUrl ?? null,
  videoUrl: extra.videoUrl ?? null,
})

test('sniffFormat knows the four containers and nothing else', () => {
  assert.equal(sniffFormat(png(1, 1)), 'png')
  assert.equal(sniffFormat(Buffer.from('GIF89a\0\0', 'latin1')), 'gif')
  assert.equal(sniffFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg')
  assert.equal(sniffFormat(webp()), 'webp')
  assert.equal(sniffFormat(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">')), null)
  assert.equal(sniffFormat(Buffer.from('hello')), null)
})

test('totalBytes reads content-range, else a whole 200 body', () => {
  assert.equal(totalBytes(206, new Headers({ 'content-range': 'bytes 0-9/12345' }), 10), 12345)
  assert.equal(totalBytes(200, new Headers(), 77), 77)
  assert.equal(totalBytes(206, new Headers({ 'content-range': 'bytes 0-9/*' }), 10), null)
})

test('the 2026-11-24 probe URLs are refused before any fetch', async () => {
  for (const url of [
    'http://169.254.169.254/latest/meta-data/',
    'https://169.254.170.2/v2/credentials',
    'https://127.0.0.1:9001/2018-06-01/runtime/invocation/next',
    'https://localhost/x.png',
    'file:///etc/passwd',
    'http://93.184.215.14/meme.png', // plain http
    'not a url',
  ]) {
    const d = deps({})
    await rejects(checkMintArt(art(url), d), 400, gateCopy.badUrl)
    assert.deepEqual(d.calls, [], url)
  }
})

test('a private videoUrl or ogImageUrl is refused too', async () => {
  const d = deps({ [IMG]: { body: png(500, 500, 100_000) } })
  await rejects(
    checkMintArt(art(IMG, { videoUrl: 'https://10.0.0.1/v.mp4' }), d),
    400,
    gateCopy.badUrl,
  )
  await rejects(
    checkMintArt(art(IMG, { ogImageUrl: 'https://192.168.1.2/t.png' }), d),
    400,
    gateCopy.badUrl,
  )
})

test('an unreachable image is refused', async () => {
  await rejects(checkMintArt(art(IMG), deps({})), 400, gateCopy.unreachable)
})

test('text or svg saved under .png is not an image', async () => {
  const d = deps({ [IMG]: { body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') } })
  await rejects(checkMintArt(art(IMG), d), 400, gateCopy.notImage)
})

test('a png with no readable header is not an image', async () => {
  const d = deps({ [IMG]: { body: png(1, 1).subarray(0, 12) } })
  await rejects(checkMintArt(art(IMG), d), 400, gateCopy.notImage)
})

test('a tiny still is refused without asking the model', async () => {
  const d = deps({ [IMG]: { body: png(1, 1) } })
  await rejects(checkMintArt(art(IMG), d), 400, gateCopy.tooSmall)
  assert.ok(!d.calls.includes('classify'))
})

test('a large image skips the classifier and returns dims', async () => {
  const d = deps({ [IMG]: { body: png(800, 600, 64 * 1024), total: 400_000 } })
  assert.deepEqual(await checkMintArt(art(IMG), d), { width: 800, height: 600 })
  assert.deepEqual(d.calls, [`head:${IMG}`])
})

test('a small file goes to the classifier; "no" rejects with 422', async () => {
  const d = deps({ [IMG]: { body: png(500, 500, 3000) } }, false)
  await rejects(checkMintArt(art(IMG), d), 422, gateCopy.notMeme)
  assert.deepEqual(d.calls, [`head:${IMG}`, 'classify'])
})

test('a small file the classifier likes is minted', async () => {
  const d = deps({ [IMG]: { body: png(500, 500, 3000) } }, true)
  assert.deepEqual(await checkMintArt(art(IMG), d), { width: 500, height: 500 })
})

test('small dimensions but a big file fetch the whole file for the classifier', async () => {
  const d = deps({ [IMG]: { body: png(200, 150, 70 * 1024) } }, true)
  await checkMintArt(art(IMG), d)
  assert.deepEqual(d.calls, [`head:${IMG}`, `full:${IMG}`, 'classify'])
})

test('a classifier error fails open and warns', async () => {
  const d = deps({ [IMG]: { body: png(500, 500, 3000) } }, new Error('throttled'))
  assert.deepEqual(await checkMintArt(art(IMG), d), { width: 500, height: 500 })
  assert.equal(d.warns.length, 1)
})

test('webp measures and classifies its png twin', async () => {
  const d = deps({ [IMG]: { body: webp() }, [TWIN]: { body: png(640, 480, 200_000) } })
  assert.deepEqual(await checkMintArt(art(IMG, { ogImageUrl: TWIN }), d), {
    width: 640,
    height: 480,
  })
})

test('webp without a twin, or with a non-image twin, is refused', async () => {
  await rejects(checkMintArt(art(IMG), deps({ [IMG]: { body: webp() } })), 400, gateCopy.notImage)
  const d = deps({ [IMG]: { body: webp() }, [TWIN]: { body: Buffer.from('nope') } })
  await rejects(checkMintArt(art(IMG, { ogImageUrl: TWIN }), d), 400, gateCopy.notImage)
})
