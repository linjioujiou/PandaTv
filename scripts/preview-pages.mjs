import { execFileSync } from 'node:child_process'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const distDir = join(rootDir, 'dist-pages')
const esbuildBin = join(rootDir, 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild')
const proxyBundle = join(rootDir, '.tmp', 'pages-preview-proxy.mjs')
const versions = JSON.parse(readFileSync(join(rootDir, 'versions.json'), 'utf8'))

if (!existsSync(join(distDir, 'index.html'))) {
  console.error('Missing dist-pages/index.html. Run `npm run build:pages` first.')
  process.exit(1)
}

execFileSync(esbuildBin, [
  join(rootDir, 'functions', '_lib', 'proxy.ts'),
  '--bundle',
  '--format=esm',
  '--platform=node',
  `--outfile=${proxyBundle}`,
], { stdio: 'inherit' })

const { handlePandaRequest } = await import(pathToFileURL(proxyBundle).href)

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
}

function resolveStaticFile(pathname) {
  const decoded = decodeURIComponent(pathname === '/' ? '/index.html' : pathname)
  if (decoded.includes('\0')) return null
  const rel = decoded.replace(/^\/+/, '')
  const candidate = resolve(distDir, rel)
  if (!candidate.startsWith(distDir + sep) && candidate !== distDir) return null
  if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  if (!extname(rel)) {
    const fallback = join(distDir, 'index.html')
    if (existsSync(fallback)) return fallback
  }
  return null
}

async function readNodeBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined
  const chunks = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return chunks.length ? new Uint8Array(Buffer.concat(chunks)) : new Uint8Array(0)
}

function createServer(portRef) {
  return http.createServer(async (req, res) => {
    try {
      const host = req.headers.host || `127.0.0.1:${portRef.value}`
      const url = new URL(req.url || '/', `http://${host}`)

      if (url.pathname.startsWith('/__panda/') || req.method === 'OPTIONS') {
        const headers = new Headers()
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === 'string') headers.set(key, value)
          else if (Array.isArray(value)) headers.set(key, value.join(', '))
        }
        const body = await readNodeBody(req)
        const controller = new AbortController()
        req.on('close', () => {
          if (!req.complete) controller.abort()
        })
        const webReq = new Request(url.href, {
          method: req.method || 'GET',
          headers,
          body: body ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) : undefined,
          signal: controller.signal,
        })
        const webRes = await handlePandaRequest(webReq, process.env, {
          version: versions.desktop.version,
        })
        const outHeaders = {}
        webRes.headers.forEach((value, key) => {
          if (key.toLowerCase() === 'content-encoding') return
          outHeaders[key] = value
        })
        res.writeHead(webRes.status, outHeaders)
        if (!webRes.body || req.method === 'HEAD') {
          res.end()
          return
        }
        const nodeStream = Readable.fromWeb(webRes.body)
        nodeStream.on('error', () => {
          if (!res.destroyed) res.destroy()
        })
        nodeStream.pipe(res)
        return
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain' })
        res.end('Method Not Allowed')
        return
      }

      const filePath = resolveStaticFile(url.pathname)
      if (!filePath) {
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end('Not Found')
        return
      }

      const ext = extname(filePath).toLowerCase()
      const stat = statSync(filePath)
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Content-Length': String(stat.size),
        'Cache-Control': url.pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      createReadStream(filePath).pipe(res)
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
      }
      res.end(error instanceof Error ? error.message : 'Internal Server Error')
    }
  })
}

const portRef = { value: Number(process.env.PORT || 8788) }
const server = createServer(portRef)

server.on('error', error => {
  if (error.code === 'EADDRINUSE' && !process.env.PORT) {
    portRef.value += 1
    server.listen(portRef.value, '127.0.0.1')
    return
  }
  console.error(error)
  process.exit(1)
})

server.listen(portRef.value, '127.0.0.1', () => {
  console.log(`Panda Pages preview server listening on http://127.0.0.1:${portRef.value}/`)
})
