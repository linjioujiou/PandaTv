const LOCAL_SUFFIX = /(?:^|\.)(?:localhost|local|internal|home|lan|test|invalid|onion)$/i

/** Browsers and proxies block these non-web service ports under the Fetch standard. */
const BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179,
  389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601,
  636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

const BLOCKED_HEADER_NAME = /^(?:host|connection|content-length|transfer-encoding|proxy-|x-panda-|x-forwarded-|x-real-ip$|forwarded$|keep-alive$|te$|trailer$|upgrade$|cf-|sec-fetch-|origin$)/

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_DERIVED_SALT = 'panda-tv-pages-proxy-v1'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8')
const keyCache = new Map<string, CryptoKey>()

function parseIpv6Hextets(ip: string): number[] | null {
  const parts = ip.split('::')
  if (parts.length > 2) return null
  const parseGroup = (text: string): number[] | null => {
    if (!text) return []
    const tokens = text.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null
        const v4 = token.split('.').map(Number)
        if (v4.length !== 4 || v4.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!)
      } else {
        if (!/^[\da-f]{1,4}$/i.test(token)) return null
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }
  const head = parseGroup(parts[0] ?? '')
  const tail = parts.length === 2 ? parseGroup(parts[1] ?? '') : []
  if (!head || !tail) return null
  if (parts.length === 1) return head.length === 8 ? head : null
  const missing = 8 - (head.length + tail.length)
  if (missing < 1) return null
  return [...head, ...new Array<number>(missing).fill(0), ...tail]
}

export function isPublicIp(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, '')
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    const parts = ip.split('.').map(Number)
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false
    const [a = 0, b = 0] = parts
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19))
    )
  }
  if (ip.includes(':')) {
    const groups = parseIpv6Hextets(ip)
    if (!groups) return false
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups
    const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
    if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return false
    if ((allZeroPrefix && g5 === 0xffff) || (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0)) {
      const v4 = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`
      return isPublicIp(v4)
    }
    if ((g0 & 0xfe00) === 0xfc00) return false
    if ((g0 & 0xffc0) === 0xfe80) return false
    if ((g0 & 0xff00) === 0xff00) return false
    if (g0 === 0x2001 && g1 === 0x0db8) return false
    return true
  }
  return false
}

export function validatePublicUrl(raw: string, base?: string): URL {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 4096) throw new Error('Invalid URL')
  const url = new URL(trimmed, base)
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new Error('Unsupported URL protocol or credentials')
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (!host || LOCAL_SUFFIX.test(host)) {
    throw new Error('Blocked private or local hostname')
  }
  const isIpLiteral = /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')
  if (isIpLiteral) {
    if (!isPublicIp(host)) throw new Error('Blocked non-public IP address')
  } else if (!host.includes('.')) {
    throw new Error('Blocked single-label hostname')
  }
  if (url.port) {
    const port = Number(url.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535 || BAD_PORTS.has(port)) {
      throw new Error('Blocked network port')
    }
  }
  url.hash = ''
  if (url.href.length > 4096) throw new Error('URL exceeds max length')
  return url
}

export function sanitizeHeaders(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const result: Record<string, string> = {}
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    const name = key.toLowerCase()
    if (!/^[!#$%&'*+.^_`|~\da-z-]+$/.test(name) || BLOCKED_HEADER_NAME.test(name)) continue
    const value = typeof raw === 'string' ? raw.trim() : ''
    const limit = name === 'cookie' || name === 'authorization' ? 16384 : 1024
    if (value && value.length <= limit && /^[\x20-\x7E]+$/.test(value)) {
      result[name] = value
    }
    if (Object.keys(result).length >= 64) break
  }
  return result
}

export function headersForTarget(from: string | URL, target: string | URL, headers: Record<string, string>): Record<string, string> {
  try {
    const fromOrigin = new URL(from).origin
    if (fromOrigin !== 'null' && fromOrigin === new URL(target).origin) return headers
  } catch {
    /* Strip credentials when origin comparison fails. */
  }
  const filtered: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (!/^(?:cookie|authorization)$/i.test(name)) filtered[name] = value
  }
  return filtered
}

export function decodeBase64Url(encoded: string): string | null {
  if (!encoded || encoded.length > 8192) return null
  try {
    let base64 = encoded.replace(/-/g, '+').replace(/_/g, '/')
    const pad = base64.length % 4
    if (pad === 2) base64 += '=='
    else if (pad === 3) base64 += '='
    else if (pad === 1) return null
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return decoder.decode(bytes)
  } catch {
    return null
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  const existing = keyCache.get(secret)
  if (existing) return existing
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
  if (keyCache.size >= 16) keyCache.clear()
  keyCache.set(secret, key)
  return key
}

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let out = ''
  for (let i = 0; i < view.length; i++) {
    out += view[i]!.toString(16).padStart(2, '0')
  }
  return out
}

function fromHex(hex: string): Uint8Array | null {
  if (!hex || hex.length % 2 !== 0 || !/^[\da-f]+$/i.test(hex)) return null
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export function resolveSigningSecret(configuredSecret: string | undefined, origin: string): string {
  const trimmed = configuredSecret?.trim()
  if (trimmed) return trimmed
  return `${DEFAULT_DERIVED_SALT}:${origin}`
}

export async function issueProxyToken(secret: string, now = Date.now()): Promise<string> {
  const issuedHex = now.toString(16)
  const key = await importHmacKey(secret)
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(issuedHex))
  return `${issuedHex}.${toHex(sig)}`
}

export async function verifyProxyToken(token: string | null | undefined, secret: string, now = Date.now()): Promise<boolean> {
  if (!token || typeof token !== 'string') return false
  const dot = token.indexOf('.')
  if (dot <= 0 || dot >= token.length - 1) return false
  const issuedHex = token.slice(0, dot)
  const sigHex = token.slice(dot + 1)
  if (!/^[\da-f]{1,16}$/i.test(issuedHex)) return false
  const issuedAt = Number.parseInt(issuedHex, 16)
  if (!Number.isFinite(issuedAt) || issuedAt > now + 60_000 || now - issuedAt > TOKEN_TTL_MS) return false
  const sigBytes = fromHex(sigHex)
  if (!sigBytes) return false
  const key = await importHmacKey(secret)
  const payload = encoder.encode(issuedHex)
  const sigBuffer = sigBytes.buffer.slice(sigBytes.byteOffset, sigBytes.byteOffset + sigBytes.byteLength) as ArrayBuffer
  return crypto.subtle.verify('HMAC', key, sigBuffer, payload)
}
