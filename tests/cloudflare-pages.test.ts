import { brotliCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handlePandaRequest } from '../functions/_lib/proxy'
import {
  headersForTarget,
  issueProxyToken,
  resolveSigningSecret,
  sanitizeHeaders,
  validatePublicUrl,
  verifyProxyToken,
} from '../functions/_lib/security'
import { MobileDoubanService } from '../src/mobile/douban'
import { createMobileUpdater } from '../src/mobile/updates'
import { isWebPlatform, resolveFormFactor } from '../src/renderer/device'

function encodeBase64Url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Cloudflare Pages security helpers', () => {
  it('blocks private hosts, local domains, credentials, and unsafe ports', () => {
    expect(validatePublicUrl('https://m.douban.com/rexxar/api/v2').hostname).toBe('m.douban.com')
    expect(validatePublicUrl('http://cdn.example.org:8443/live/stream.m3u8').port).toBe('8443')

    const blocked = [
      'file:///etc/passwd',
      'https://user:pass@example.com/a',
      'http://localhost:8080/api',
      'http://api.local/test',
      'http://metadata.internal/latest',
      'http://127.0.0.1/admin',
      'http://10.0.0.5/secret',
      'http://172.16.8.1/secret',
      'http://192.168.1.1/router',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/admin',
      'http://[fc00::1]/secret',
      'http://[::ffff:127.0.0.1]/admin',
      'http://[0:0:0:0:0:ffff:192.168.1.1]/router',
      'http://example.com:25/smtp',
    ]
    for (const url of blocked) {
      expect(() => validatePublicUrl(url)).toThrow()
    }
  })

  it('issues and verifies stateless HMAC tokens and rejects tampered or expired ones', async () => {
    const secret = resolveSigningSecret('unit-test-secret', 'https://panda.example.pages.dev')
    const now = 1_700_000_000_000
    const token = await issueProxyToken(secret, now)

    expect(await verifyProxyToken(token, secret, now + 1000)).toBe(true)
    expect(await verifyProxyToken(token, secret, now + 25 * 60 * 60 * 1000)).toBe(false)
    expect(await verifyProxyToken(token.slice(0, -1) + (token.endsWith('0') ? '1' : '0'), secret, now + 1000)).toBe(false)
    expect(await verifyProxyToken('invalid', secret, now)).toBe(false)
    expect(await verifyProxyToken(token, 'other-secret', now + 1000)).toBe(false)
  })

  it('sanitizes proxy headers and strips cross-origin credentials on redirects', () => {
    const clean = sanitizeHeaders({
      Host: 'evil.example',
      'X-Panda-Token': 'leak',
      'X-Forwarded-For': '1.2.3.4',
      Referer: 'https://m.douban.com/',
      Cookie: 'a=1',
      Authorization: 'Bearer abc',
    })
    expect(clean).toEqual({
      referer: 'https://m.douban.com/',
      cookie: 'a=1',
      authorization: 'Bearer abc',
    })

    expect(headersForTarget('https://a.example/1', 'https://a.example/2', clean)).toEqual(clean)
    expect(headersForTarget('https://a.example/1', 'https://b.example/2', clean)).toEqual({
      referer: 'https://m.douban.com/',
    })
  })
})

describe('Cloudflare Pages proxy router', () => {
  const env = { PANDA_PROXY_SECRET: 'test-proxy-secret' }
  const runtime = { version: '1.2.17' }

  it('issues web config token and rejects cross-site config requests', async () => {
    const denied = await handlePandaRequest(
      new Request('https://panda.pages.dev/__panda/config.json', {
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      }),
      env,
      runtime,
    )
    expect(denied.status).toBe(403)

    const res = await handlePandaRequest(
      new Request('https://panda.pages.dev/__panda/config.json', {
        headers: { 'Sec-Fetch-Site': 'same-origin' },
      }),
      env,
      runtime,
    )
    expect(res.status).toBe(200)
    const cfg = await res.json() as { token: string; platform: string; version: string }
    expect(cfg.platform).toBe('web')
    expect(cfg.version).toBe('1.2.17')
    expect(cfg.token).toContain('.')
  })

  it('proxies upstream fetches, decompresses brotli payloads, and blocks SSRF redirects', async () => {
    const cfgRes = await handlePandaRequest(new Request('https://panda.pages.dev/__panda/config.json'), env, runtime)
    const { token } = await cfgRes.json() as { token: string }

    const unauth = await handlePandaRequest(
      new Request('https://panda.pages.dev/__panda/fetch', {
        method: 'POST',
        body: JSON.stringify({ url: 'https://example.com/' }),
      }),
      env,
      runtime,
    )
    expect(unauth.status).toBe(401)

    const payloadBytes = new TextEncoder().encode('hello-iqiyi-danmu')
    const compressed = brotliCompressSync(payloadBytes)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (target === 'https://a.example/start') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://b.example/final' },
        })
      }
      if (target === 'https://b.example/final') {
        return new Response(compressed, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        })
      }
      if (target === 'https://evil.example/redir') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://127.0.0.1:8080/internal' },
        })
      }
      return new Response('not found', { status: 404 })
    })

    const okRes = await handlePandaRequest(
      new Request('https://panda.pages.dev/__panda/fetch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Panda-Token': token,
        },
        body: JSON.stringify({
          url: 'https://a.example/start',
          headers: { Cookie: 'secret=1', Referer: 'https://a.example/' },
          decompress: 'br',
        }),
      }),
      env,
      runtime,
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('x-upstream-status')).toBe('200')
    expect(okRes.headers.get('x-upstream-url')).toBe('https://b.example/final')
    expect(await okRes.text()).toBe('hello-iqiyi-danmu')
    const secondCallInit = fetchMock.mock.calls[1]?.[1]
    expect((secondCallInit?.headers as Record<string, string>)?.cookie).toBeUndefined()

    const ssrfRes = await handlePandaRequest(
      new Request('https://panda.pages.dev/__panda/fetch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Panda-Token': token,
        },
        body: JSON.stringify({ url: 'https://evil.example/redir' }),
      }),
      env,
      runtime,
    )
    expect(ssrfRes.status).toBe(200)
    expect(ssrfRes.headers.get('x-upstream-status')).toBe('0')
  })

  it('proxies images, media segments with Range/MP4 fallback, and playlists', async () => {
    const cfgRes = await handlePandaRequest(new Request('https://panda.pages.dev/__panda/config.json'), env, runtime)
    const { token } = await cfgRes.json() as { token: string }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const hdrs = (init?.headers ?? {}) as Record<string, string>
      if (target === 'https://img9.doubanio.com/poster.jpg') {
        expect(hdrs.Referer).toBe('https://movie.douban.com/')
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        })
      }
      if (target === 'https://cdn.example.org/video') {
        expect(hdrs.range).toBe('bytes=0-99')
        return new Response(new Uint8Array([9, 8, 7]), {
          status: 206,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Range': 'bytes 0-2/100',
          },
        })
      }
      if (target === 'https://cdn.example.org/fake.m3u8') {
        return new Response('#EXTM3U', {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
        })
      }
      return new Response('nope', { status: 404 })
    })

    const imgRes = await handlePandaRequest(
      new Request(`https://panda.pages.dev/__panda/img/${token}?u=${encodeBase64Url('https://img9.doubanio.com/poster.jpg')}`),
      env,
      runtime,
    )
    expect(imgRes.status).toBe(200)
    expect(imgRes.headers.get('content-type')).toBe('image/jpeg')

    const segRes = await handlePandaRequest(
      new Request(
        `https://panda.pages.dev/__panda/seg/${token}?u=${encodeBase64Url('https://cdn.example.org/video')}&format=mp4&public=1`,
        { headers: { Range: 'bytes=0-99' } },
      ),
      env,
      runtime,
    )
    expect(segRes.status).toBe(206)
    expect(segRes.headers.get('content-type')).toBe('video/mp4')
    expect(segRes.headers.get('content-range')).toBe('bytes 0-2/100')

    const blockedPlaylistSeg = await handlePandaRequest(
      new Request(
        `https://panda.pages.dev/__panda/seg/${token}?u=${encodeBase64Url('https://cdn.example.org/fake.m3u8')}&public=1`,
      ),
      env,
      runtime,
    )
    expect(blockedPlaylistSeg.status).toBe(502)

    const regRes = await handlePandaRequest(
      new Request('https://panda.pages.dev/__panda/playlist', {
        method: 'POST',
        headers: { 'X-Panda-Token': token },
        body: '#EXTM3U\n#EXTINF:5,\n/__panda/seg/1\n#EXT-X-ENDLIST\n',
      }),
      env,
      runtime,
    )
    expect(regRes.status).toBe(200)
    const { id } = await regRes.json() as { id: string }

    const getPlaylist = await handlePandaRequest(
      new Request(`https://panda.pages.dev/__panda/playlist/${token}/${id}.m3u8`),
      env,
      runtime,
    )
    expect(getPlaylist.status).toBe(200)
    expect(await getPlaylist.text()).toContain('#EXTM3U')
  })
})

describe('Web platform device layout and updater', () => {
  it('resolves desktop and phone layouts cleanly for web platform', () => {
    expect(isWebPlatform('web')).toBe(true)
    expect(isWebPlatform('android')).toBe(false)
    expect(resolveFormFactor('web', 1440, 900)).toBe('desktop')
    expect(resolveFormFactor('web', 390, 844)).toBe('phone')
  })

  it('checks GitHub releases for web platform without native downloads', async () => {
    const updater = createMobileUpdater({
      getConfig: () => ({
        token: 'tok',
        platform: 'web',
        version: '1.2.16',
        arch: 'wasm',
        origin: 'https://panda.pages.dev',
      }),
      fetchUpstream: async () => ({
        status: 200,
        url: 'https://api.github.com/repos/7788dev/PandaTv/releases?per_page=30&page=1',
        headers: {},
        bytes: new Uint8Array(),
        text: JSON.stringify([
          {
            tag_name: 'v1.2.17',
            draft: false,
            prerelease: false,
            html_url: 'https://github.com/7788dev/PandaTv/releases/tag/v1.2.17',
            assets: [],
          },
        ]),
      }),
    })

    await expect(updater.checkUpdate()).resolves.toEqual({
      status: 'available',
      version: '1.2.17',
      canOpenReleases: true,
      canDownload: false,
    })
  })

  it('upgrades thumbnail /m/ hero TV backdrops to high-res landscape /l/ photos', async () => {
    const storage = new Map<string, string>()
    const tvItems = Array.from({ length: 4 }, (_, i) => ({
      id: String(1000 + i),
      title: `剧集${i}`,
      type: 'tv',
      genres: ['剧情'],
      pic: { large: `https://img3.doubanio.com/view/photo/m_ratio_poster/public/p${i}.jpg` },
      photos: [`https://img9.doubanio.com/view/photo/m/public/p${i}.jpg`],
    }))
    const movieItems = Array.from({ length: 3 }, (_, i) => ({
      id: String(2000 + i),
      title: `电影${i}`,
      type: 'movie',
      genres: ['剧情'],
      pic: { large: `https://img3.doubanio.com/view/photo/m_ratio_poster/public/m${i}.jpg` },
    }))
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      let payload: unknown = { items: [] }
      if (url.includes('/tv/recommend')) payload = { total: 4, count: 18, items: tvItems }
      else if (url.includes('/movie_latest/')) payload = { total: 3, count: 20, subject_collection_items: movieItems }
      else if (url.includes('/tv/1000/photos')) {
        payload = { photos: [{ image: { large: { width: 1600, height: 1015, url: 'https://img9.doubanio.com/view/photo/l/public/p0.jpg' } } }] }
      } else if (url.includes('/movie/2000/photos')) {
        payload = { photos: [{ image: { large: { width: 1920, height: 1080, url: 'https://img9.doubanio.com/view/photo/l/public/m0.jpg' } } }] }
      } else if (url.includes('/subject_collection/')) {
        payload = { subject_collection_items: [tvItems[0]] }
      } else if (url.includes('/recommend')) {
        payload = { total: 1, count: 18, items: [tvItems[0]] }
      }
      const text = JSON.stringify(payload)
      return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const win = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v) },
      },
      location: { origin: 'https://panda.pages.dev', search: '' },
    }
    vi.stubGlobal('window', win)

    try {
      const douban = new MobileDoubanService()
      const feed = await douban.home()
      const firstHero = feed.hero.find(item => item.id === 'db-1000')
      expect(firstHero?.backdrop).toBe('https://img9.doubanio.com/view/photo/l/public/p0.jpg')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
