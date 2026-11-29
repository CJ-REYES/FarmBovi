import fs from 'node:fs'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'

function resolveOptionalHttps(env: Record<string, string>) {
  const keyPath = env.VITE_HTTPS_KEY?.trim()
  const certPath = env.VITE_HTTPS_CERT?.trim()
  if (!keyPath || !certPath) return undefined
  if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) return undefined
  return {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const httpsConfig = resolveOptionalHttps(env)
  const devHost = env.VITE_DEV_HOST?.trim() || 'localhost'

  const proxy = {
    '/api': { target: env.API_PROXY_TARGET || 'http://localhost:5080', changeOrigin: true },
  }

  return {
    clearScreen: false,
    envPrefix: ['VITE_'],
    plugins: [
      react(),
      tailwindcss(),
      VitePWA({
        strategies: 'injectManifest',
        srcDir: 'src/pwa',
        filename: 'sw.ts',
        manifest: false,
        injectRegister: false,
        includeAssets: [
          'favicon.svg',
          'apple-touch-icon.png',
          'manifest.webmanifest',
          'icons/*.png',
          'brand/ganabivi-symbol.png',
          'brand/ganabivi-symbol-white.png',
          'brand/ganabivi-symbol-mono.png',
        ],
        injectManifest: {
          // Solo woff2 en precache (todos los navegadores con Service Worker soportan WOFF2)
          // y excluimos activos de marca sin uso en UI y dependencias opcionales de jsPDF (html2canvas/canvg/purify)
          // que GanaBivi nunca invoca, conservando 100% de la app, rutas y generación PDF offline.
          globPatterns: ['**/*.{js,css,html,svg,png,woff2,webmanifest}'],
          globIgnores: [
            '**/brand/ganabivi-avatar-512.png',
            '**/brand/ganabivi-app-icon-512.png',
            '**/brand/ganabivi-logo-horizontal.png',
            '**/brand/ganabivi-logo-vertical.png',
            '**/brand/*.svg',
            '**/assets/html2canvas*.js',
            '**/assets/purify*.js',
            '**/assets/index.es*.js',
          ],
          maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        },
        // Inspeccionar la PWA real con `npm run build && npm run preview` (o HTTPS local)
        // para evitar cachés obsoletas durante desarrollo diario.
        devOptions: {
          enabled: env.VITE_ENABLE_DEV_SW === 'true',
          type: 'module',
        },
      }),
    ],
    build: {
      target: 'es2020',
      cssCodeSplit: true,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('node_modules')) {
              if (
                id.includes('/react/') ||
                id.includes('/react-dom/') ||
                id.includes('/react-router') ||
                id.includes('/scheduler/')
              ) {
                return 'vendor-react';
              }
              if (id.includes('/dexie/')) {
                return 'vendor-dexie';
              }
              if (id.includes('/lucide-react/')) {
                return 'vendor-icons';
              }
            }
            return undefined;
          },
        },
      },
    },
    server: {
      host: devHost,
      port: 5173,
      strictPort: true,
      https: httpsConfig,
      proxy,
    },
    preview: {
      host: devHost,
      port: 4173,
      strictPort: true,
      https: httpsConfig,
      proxy,
    },
  }
})
