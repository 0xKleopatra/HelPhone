/// <reference types="vitest/config" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { buildContentSecurityPolicy, buildSecurityHeaders } from './server/middleware/csp.js'

// Preview/production policy: strict script-src + connect-src covering Horizon
// and Stellar RPC from both main-thread and worker contexts (dedicated workers
// inherit the document CSP).
const previewHeaders = buildSecurityHeaders()

// Dev server additionally needs Vite's inline React Refresh preamble and the
// HMR websocket, so only the script/connect directives are loosened locally.
const devCsp = buildContentSecurityPolicy({
  extraScriptSrc: ["'unsafe-inline'"],
  extraConnectSrc: [
    'ws://localhost:3000',
    'ws://127.0.0.1:3000',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:3001',
  ],
})

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./test/setup.js'],
    include: ['test/**/*.test.js'],
  },
  build: {
    chunkSizeWarningLimit: 70000,
  },
  server: {
    port: 3000,
    open: true,
    headers: {
      'Content-Security-Policy': devCsp,
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    },
    proxy: {
      '/zk': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
    },
  },
  preview: {
    headers: {
      ...previewHeaders,
    },
  },
  optimizeDeps: {
    exclude: ['@noir-lang/noir_js', '@noir-lang/backend_barretenberg', '@noir-lang/acvm_js', '@noir-lang/noirc_abi']
  }
})
