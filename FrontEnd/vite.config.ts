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
          'brand/*.png',
          'brand/*.svg',
        ],
        injectManifest: {
          globPatterns: ['**/*.{js,css,html,svg,png,woff,woff2,webmanifest}'],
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
