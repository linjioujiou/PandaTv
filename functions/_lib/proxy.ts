import {
  decodeBase64Url,
  headersForTarget,
  issueProxyToken,
  resolveSigningSecret,
  sanitizeHeaders,
  validatePublicUrl,
  verifyProxyToken,
} from './security'

export interface PagesEnv {
  PANDA_PROXY_SECRET?: string
}

export interface PandaRuntimeOptions {
  version: string
  brotliDecompress?: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array
  cache?: Cache
}

const DEFAULT_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
const MAX_FETCH_BODY_BYTES = 2 * 1024 * 1024
const MAX_FETCH_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_PUBLIC_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_IMAGE_RESPONSE_BYTES = 10 * 1024 * 1024
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024
const MAX_REDIRECTS = 5
const MAX_MEMORY_PLAYLISTS = 64

const memoryPlaylists = new Map<string, string>()

function corsHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers(extra)
  headers.set('Access-Control-Allow-Origin', '*')
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS')
  headers.set('Access-Control-Allow-Headers', 'Content-Type, X-Panda-Token, Range')
  headers.set(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges, X-Upstream-Status, X-Upstream-Url, X-Upstream-Headers',
  )
  return headers
}

async function defaultBrotliDecompress(bytes: Uint8Array): Promise<Uint8Array> {
  try {
    const getBuiltin = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process?.getBuiltinModule
    const zlib = getBuiltin?.('zlib') as { brotliDecompressSync?: (input: Uint8Array) => Uint8Array } | undefined
    if (typeof zlib?.brotliDecompressSync === 'function') {
      return new Uint8Array(zlib.brotliDecompressSync(bytes))
    }
  } catch {
    /* Try Web DecompressionStream fallback or preserve input bytes. */
  }
  try {
    if (typeof DecompressionStream === 'function') {
      const stream = new DecompressionStream('br' as CompressionFormat)
      const writer = stream.writable.getWriter()
      await writer.write(bytes as BufferSource)
      await writer.close()
      const buf = await new Response(stream.readable).arrayBuffer()
      return new Uint8Array(buf)
    }
  } catch {
    /* Ignore unsupported 'br' format or non-brotli payloads. */
  }
  return bytes
}

async function readLimitedBytes(res: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? NaN)
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel()
    throw new Error('Upstream response too large')
  }
  if (!res.body) return new Uint8Array(0)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || !value.byteLength) continue
      total += value.byteLength
      if (total > limit) throw new Error('Upstream response too large')
      chunks.push(value)
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

function serializeHeaders(headers: Headers): string {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return JSON.stringify(out)
}

async function fetchWithPublicRedirects(
  initialUrl: URL,
  init: {
    method: string
    headers: Record<string, string>
    body?: string
    followRedirects: boolean
    signal: AbortSignal
  },
): Promise<{ response: Response; finalUrl: URL }> {
  let currentUrl = initialUrl
  let method = init.method
  let headers = { ...init.headers }
  let body = init.body

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(currentUrl.href, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : body,
      redirect: 'manual',
      signal: init.signal,
    })

    const isRedirect = [301, 302, 303, 307, 308].includes(response.status)
    const location = response.headers.get('location')
    if (!init.followRedirects || !isRedirect || !location) {
      return { response, finalUrl: currentUrl }
    }

    await response.body?.cancel()
    const nextUrl = validatePublicUrl(location, currentUrl.href)
    headers = headersForTarget(currentUrl, nextUrl, headers)
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET'
      body = undefined
    }
    currentUrl = nextUrl
  }

  throw new Error('Too many redirects')
}

async function handleConfig(request: Request, secret: string, version: string): Promise<Response> {
  const secFetchSite = request.headers.get('sec-fetch-site')?.toLowerCase()
  if (secFetchSite === 'cross-site') {
    return new Response('Forbidden', { status: 403, headers: { 'Cache-Control': 'no-store' } })
  }
  const token = await issueProxyToken(secret)
  const payload = JSON.stringify({
    token,
    platform: 'web',
    version,
    arch: 'wasm',
    origin: '',
  })
  return new Response(payload, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  })
}

async function handleFetch(request: Request, secret: string, options: PandaRuntimeOptions): Promise<Response> {
  if (!await verifyProxyToken(request.headers.get('x-panda-token'), secret)) {
    return new Response('Unauthorized', { status: 401 })
  }
  const contentLength = Number(request.headers.get('content-length') ?? 0)
  if (Number.isFinite(contentLength) && contentLength > MAX_FETCH_BODY_BYTES) {
    return new Response('Payload Too Large', { status: 413 })
  }

  let parsed: Record<string, unknown>
  try {
    const raw = await request.text()
    if (raw.length > MAX_FETCH_BODY_BYTES) return new Response('Payload Too Large', { status: 413 })
    parsed = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return new Response('Invalid JSON', { status: 400 })
  }

  const rawUrl = typeof parsed.url === 'string' ? parsed.url : ''
  let targetUrl: URL
  try {
    targetUrl = validatePublicUrl(rawUrl)
  } catch {
    return new Response('Invalid URL', { status: 400 })
  }

  const method = (typeof parsed.method === 'string' ? parsed.method : 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'POST') {
    return new Response('Method Not Allowed', { status: 400 })
  }
  const publicOnly = parsed.publicOnly === true
  const body = typeof parsed.body === 'string' && parsed.body.length > 0 ? parsed.body : undefined
  if (body && body.length > MAX_FETCH_BODY_BYTES) {
    return new Response('Payload Too Large', { status: 400 })
  }

  const headers = sanitizeHeaders(parsed.headers)
  if (publicOnly && !headers['sec-fetch-mode']) {
    headers['sec-fetch-mode'] = 'cors'
  }
  if (!headers['user-agent']) {
    headers['user-agent'] = DEFAULT_UA
  }

  const followRedirects = parsed.followRedirects !== false
  const decompress = typeof parsed.decompress === 'string' ? parsed.decompress : 'auto'
  const rawTimeout = Number(parsed.timeoutMs ?? 8500)
  const timeoutMs = Math.min(25_000, Math.max(1000, Number.isFinite(rawTimeout) ? rawTimeout : 8500))

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const abortFromCaller = () => controller.abort()
  request.signal.addEventListener('abort', abortFromCaller, { once: true })

  try {
    const { response, finalUrl } = await fetchWithPublicRedirects(targetUrl, {
      method,
      headers,
      body,
      followRedirects,
      signal: controller.signal,
    })
    let bytes = await readLimitedBytes(response, publicOnly ? MAX_PUBLIC_RESPONSE_BYTES : MAX_FETCH_RESPONSE_BYTES)
    if (decompress === 'br' && bytes.byteLength > 0) {
      const decodeBr = options.brotliDecompress ?? defaultBrotliDecompress
      try {
        const decoded = await decodeBr(bytes)
        if (decoded.byteLength > 0) bytes = decoded
      } catch {
        /* Preserve bytes if upstream already decompressed or payload is not raw brotli. */
      }
    }
    const responseBody = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    return new Response(responseBody, {
      status: 200,
      headers: corsHeaders({
        'Content-Type': 'application/octet-stream',
        'X-Upstream-Status': String(response.status),
        'X-Upstream-Url': finalUrl.href,
        'X-Upstream-Headers': serializeHeaders(response.headers),
        'Cache-Control': 'no-store',
      }),
    })
  } catch (error) {
    const message = error instanceof Error && error.name === 'AbortError'
      ? 'Request timed out'
      : 'Upstream request failed'
    return new Response(message, {
      status: 200,
      headers: corsHeaders({
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Upstream-Status': '0',
        'X-Upstream-Url': targetUrl.href,
        'Cache-Control': 'no-store',
      }),
    })
  } finally {
    clearTimeout(timer)
    request.signal.removeEventListener('abort', abortFromCaller)
  }
}

async function handleImageProxy(request: Request, url: URL, token: string, secret: string): Promise<Response> {
  if (!await verifyProxyToken(token, secret)) {
    return new Response('Unauthorized', { status: 401 })
  }
  const rawTarget = decodeBase64Url(url.searchParams.get('u') ?? '')
  let targetUrl: URL
  try {
    if (!rawTarget) throw new Error('Missing URL')
    targetUrl = validatePublicUrl(rawTarget)
  } catch {
    return new Response('Invalid image URL', { status: 400 })
  }

  const referer = /(?:^|\.)douban(?:io)?\.com$/i.test(targetUrl.hostname)
    ? 'https://movie.douban.com/'
    : `${targetUrl.origin}/`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  try {
    const { response } = await fetchWithPublicRedirects(targetUrl, {
      method: 'GET',
      headers: {
        Referer: referer,
        'User-Agent': DEFAULT_UA,
        Accept: 'image/webp,image/apng,image/*,*/*;q=0.8',
      },
      followRedirects: true,
      signal: controller.signal,
    })
    const bytes = await readLimitedBytes(response, MAX_IMAGE_RESPONSE_BYTES)
    const headers = corsHeaders({
      'Content-Type': response.headers.get('content-type') || 'image/jpeg',
      'Cache-Control': 'public, max-age=86400',
    })
    const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    return new Response(body, { status: response.status, headers })
  } catch {
    return new Response('Bad Gateway', { status: 502, headers: corsHeaders() })
  } finally {
    clearTimeout(timer)
  }
}

async function handleSegmentProxy(request: Request, url: URL, token: string, secret: string): Promise<Response> {
  if (!await verifyProxyToken(token, secret)) {
    return new Response('Unauthorized', { status: 401 })
  }
  const rawTarget = decodeBase64Url(url.searchParams.get('u') ?? '')
  let targetUrl: URL
  try {
    if (!rawTarget) throw new Error('Missing URL')
    targetUrl = validatePublicUrl(rawTarget)
  } catch {
    return new Response('Invalid segment URL', { status: 400 })
  }

  const headers: Record<string, string> = {
    'user-agent': DEFAULT_UA,
  }
  const refererParam = url.searchParams.get('r')
  if (refererParam) {
    const referer = decodeBase64Url(refererParam)
    if (referer) headers.referer = referer
  }
  const rangeHeader = request.headers.get('range')
  if (rangeHeader) headers.range = rangeHeader

  const hParam = url.searchParams.get('h')
  if (hParam) {
    const decodedHeaders = decodeBase64Url(hParam)
    if (decodedHeaders) {
      try {
        Object.assign(headers, sanitizeHeaders(JSON.parse(decodedHeaders)))
        if (rangeHeader) headers.range = rangeHeader
      } catch {
        /* Ignore malformed encoded headers. */
      }
    }
  }

  const publicOnly = url.searchParams.get('public') === '1'
  if (publicOnly) {
    const aParam = url.searchParams.get('a')
    const agent = aParam ? decodeBase64Url(aParam) : null
    if (agent && agent.length <= 1024 && /^[\x20-\x7E]+$/.test(agent)) {
      headers['user-agent'] = agent
    }
    const acceptParam = url.searchParams.get('accept')
    const accept = acceptParam ? decodeBase64Url(acceptParam) : null
    if (accept && accept.length <= 1024 && /^[\x20-\x7E]+$/.test(accept)) {
      headers.accept = accept
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30_000)
  const abortFromCaller = () => controller.abort()
  request.signal.addEventListener('abort', abortFromCaller, { once: true })

  try {
    const { response } = await fetchWithPublicRedirects(targetUrl, {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      followRedirects: true,
      signal: controller.signal,
    })
    clearTimeout(timer)

    const upstreamType = response.headers.get('content-type') || 'application/octet-stream'
    if (publicOnly && (upstreamType.toLowerCase().includes('mpegurl') || (response.status >= 300 && response.status < 400))) {
      await response.body?.cancel()
      return new Response('Upstream segment error', { status: 502, headers: corsHeaders() })
    }

    const mime = upstreamType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
    const isGeneric = mime === 'application/octet-stream' || mime === 'binary/octet-stream'
    const isMp4 = url.searchParams.get('format') === 'mp4'
    const success = response.status === 200 || response.status === 206
    const outHeaders = corsHeaders({
      'Content-Type': success && isGeneric && isMp4 ? 'video/mp4' : upstreamType,
      'Cache-Control': 'no-store',
    })
    for (const name of ['content-range', 'accept-ranges', 'content-length']) {
      const value = response.headers.get(name)
      if (value) outHeaders.set(name, value)
    }
    if (!outHeaders.has('accept-ranges')) outHeaders.set('accept-ranges', 'bytes')

    return new Response(request.method === 'HEAD' ? null : response.body, {
      status: response.status,
      headers: outHeaders,
    })
  } catch {
    clearTimeout(timer)
    return new Response(request.method === 'HEAD' ? null : 'Upstream segment error', {
      status: 502,
      headers: corsHeaders(),
    })
  } finally {
    request.signal.removeEventListener('abort', abortFromCaller)
  }
}

function playlistCacheKey(id: string): string {
  return `https://panda-playlist.internal/${encodeURIComponent(id)}.m3u8`
}

async function handleRegisterPlaylist(request: Request, secret: string, options: PandaRuntimeOptions): Promise<Response> {
  if (!await verifyProxyToken(request.headers.get('x-panda-token'), secret)) {
    return new Response('Unauthorized', { status: 401 })
  }
  const text = await request.text()
  if (!text || text.length > MAX_PLAYLIST_BYTES || !text.trimStart().startsWith('#EXTM3U')) {
    return new Response('Invalid playlist', { status: 400 })
  }
  const id = crypto.randomUUID().toLowerCase()
  memoryPlaylists.set(id, text)
  while (memoryPlaylists.size > MAX_MEMORY_PLAYLISTS) {
    const oldest = memoryPlaylists.keys().next().value
    if (oldest !== undefined) memoryPlaylists.delete(oldest)
  }
  const cache = options.cache ?? (typeof caches !== 'undefined' ? (caches as CacheStorage & { default?: Cache }).default : undefined)
  if (cache) {
    await cache.put(
      playlistCacheKey(id),
      new Response(text, {
        headers: {
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
        },
      }),
    )
  }
  return new Response(JSON.stringify({ id }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  })
}

async function handleGetPlaylist(tail: string, secret: string, options: PandaRuntimeOptions): Promise<Response> {
  const slash = tail.indexOf('/')
  if (slash <= 0 || slash >= tail.length - 1) {
    return new Response('Not Found', { status: 404 })
  }
  const token = tail.slice(0, slash)
  if (!await verifyProxyToken(token, secret)) {
    return new Response('Unauthorized', { status: 401 })
  }
  let id = tail.slice(slash + 1)
  if (id.endsWith('.m3u8')) id = id.slice(0, -5)
  if (!/^[a-f0-9-]{8,64}$/i.test(id)) {
    return new Response('Not Found', { status: 404 })
  }

  let body = memoryPlaylists.get(id)
  if (!body) {
    const cache = options.cache ?? (typeof caches !== 'undefined' ? (caches as CacheStorage & { default?: Cache }).default : undefined)
    const cached = cache ? await cache.match(playlistCacheKey(id)) : undefined
    if (cached) body = await cached.text()
  }
  if (!body) return new Response('Not Found', { status: 404 })

  return new Response(body, {
    status: 200,
    headers: corsHeaders({
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Cache-Control': 'no-store',
    }),
  })
}

export async function handlePandaRequest(
  request: Request,
  env: PagesEnv,
  options: PandaRuntimeOptions,
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() })
  }

  const url = new URL(request.url)
  const path = url.pathname
  const secret = resolveSigningSecret(env.PANDA_PROXY_SECRET, url.origin)

  if (path === '/__panda/config.json' && request.method === 'GET') {
    return handleConfig(request, secret, options.version)
  }
  if (path === '/__panda/fetch' && request.method === 'POST') {
    return handleFetch(request, secret, options)
  }
  if (path.startsWith('/__panda/img/') && request.method === 'GET') {
    return handleImageProxy(request, url, path.slice('/__panda/img/'.length), secret)
  }
  if (path.startsWith('/__panda/seg/') && (request.method === 'GET' || request.method === 'HEAD')) {
    return handleSegmentProxy(request, url, path.slice('/__panda/seg/'.length), secret)
  }
  if (path === '/__panda/playlist' && request.method === 'POST') {
    return handleRegisterPlaylist(request, secret, options)
  }
  if (path.startsWith('/__panda/playlist/') && request.method === 'GET') {
    return handleGetPlaylist(path.slice('/__panda/playlist/'.length), secret, options)
  }

  return new Response('Not Found', { status: 404 })
}
