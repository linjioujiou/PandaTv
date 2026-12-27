import { copyFileSync, cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import cascadeLayers from '@csstools/postcss-cascade-layers'
import expandIs from '@csstools/postcss-is-pseudo-class'
import logical from 'postcss-logical'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import licenseInventory from './resources/dependency-licenses.json'

const rootDir = resolve(__dirname)
const webRoot = resolve(rootDir, 'src/web')
const outDir = resolve(rootDir, 'dist-pages')

const BUNDLED_RESOURCES = [
  'play-sources.json',
  'rule-calibration.json',
  'search-initials.json',
  'search-titles.tsv',
]

const PAGES_HEADERS = `/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: SAMEORIGIN
  Referrer-Policy: no-referrer

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/resources/*
  Cache-Control: public, max-age=3600

/favicon.svg
  Cache-Control: public, max-age=0, must-revalidate

/favicon.png
  Cache-Control: public, max-age=0, must-revalidate

/favicon.ico
  Cache-Control: public, max-age=0, must-revalidate

/apple-touch-icon.png
  Cache-Control: public, max-age=0, must-revalidate
`

function copyPagesAssets(): Plugin {
  return {
    name: 'panda-copy-pages-assets',
    closeBundle() {
      const target = resolve(outDir, 'resources')
      mkdirSync(target, { recursive: true })
      for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
        copyFileSync(resolve(rootDir, file), resolve(target, file))
      }
      const electronLicense = resolve(rootDir, 'resources/licenses/electron')
      cpSync(resolve(rootDir, 'resources/licenses'), resolve(target, 'licenses'), {
        recursive: true,
        filter: source => source !== electronLicense,
      })
      writeFileSync(
        resolve(target, 'dependency-licenses.json'),
        JSON.stringify(licenseInventory.filter(dependency => dependency.name !== 'electron'), null, 2),
      )
      for (const file of [
        ...BUNDLED_RESOURCES,
        'third-party-sources.txt',
        'LICENSE-lucide.txt',
        'LICENSE-pinyin-pro.txt',
      ]) {
        copyFileSync(resolve(rootDir, 'resources', file), resolve(target, file))
      }
      copyFileSync(resolve(rootDir, 'src/renderer/brand/logo-mark.svg'), resolve(outDir, 'favicon.svg'))
      copyFileSync(resolve(rootDir, 'resources/app-icon.png'), resolve(outDir, 'favicon.png'))
      copyFileSync(resolve(rootDir, 'resources/favicon.ico'), resolve(outDir, 'favicon.ico'))
      copyFileSync(resolve(rootDir, 'resources/app-icon.png'), resolve(outDir, 'apple-touch-icon.png'))
      writeFileSync(resolve(outDir, '_headers'), PAGES_HEADERS)
    },
  }
}

export default defineConfig({
  root: webRoot,
  base: '/',
  plugins: [react(), copyPagesAssets()],
  css: { postcss: { plugins: [logical(), expandIs(), cascadeLayers()] } },
  resolve: {
    alias: [
      {
        find: /.*\/main\/danmu\/http(?:\.ts)?$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-http.ts'),
      },
      {
        find: /.*\/main\/danmu\/codec(?:\.ts)?$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-codec.ts'),
      },
      {
        find: /^\.\.\/http$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-http.ts'),
      },
      {
        find: /^\.\.\/codec$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-codec.ts'),
      },
      {
        find: /^\.\/codec$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-codec.ts'),
      },
    ],
  },
  build: {
    outDir,
    emptyOutDir: true,
    target: 'es2022',
    minify: 'esbuild',
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        assetFileNames: 'assets/[name]-[hash][extname]',
        chunkFileNames: 'assets/[name]-[hash].js',
        entryFileNames: 'assets/[name]-[hash].js',
      },
    },
  },
})
