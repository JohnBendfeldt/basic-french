/// <reference types="vitest" />
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const CLOUDFLARE_BEACON_URL = 'https://static.cloudflareinsights.com/beacon.min.js';
const CLOUDFLARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

function sanitizeCloudflareAnalyticsToken(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  return CLOUDFLARE_TOKEN_PATTERN.test(trimmed) ? trimmed : '';
}

function cloudflareWebAnalyticsPlugin(): Plugin {
  let token = '';
  return {
    name: 'cloudflare-web-analytics',
    apply: 'build',
    configResolved(config) {
      token = sanitizeCloudflareAnalyticsToken(
        config.env?.VITE_CF_WEB_ANALYTICS_TOKEN ?? process.env.VITE_CF_WEB_ANALYTICS_TOKEN
      );
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        if (!token || html.includes(CLOUDFLARE_BEACON_URL)) {
          return html;
        }
        const tag = `<script type="module" src="${CLOUDFLARE_BEACON_URL}" data-cf-beacon='{"token":"${token}"}'></script>`;
        return html.replace(/<\/body>/i, () => `    ${tag}\n  </body>`);
      },
    },
  };
}

export default defineConfig({
  server: {
    port: 5175,
  },
  plugins: [
    react(),
    cloudflareWebAnalyticsPlugin(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['audio/sounds/correct.mp3', 'audio/sounds/incorrect.mp3'],
      manifest: false,
      workbox: {
        clientsClaim: true,
        skipWaiting: true,
        cleanupOutdatedCaches: true,
        globIgnores: ['**/audio/index.json', '**/index.html'],
        navigateFallback: null,
        runtimeCaching: [
          {
            urlPattern: ({ request, url }: { request: Request; url: URL }) =>
              request.mode === 'navigate' &&
              url.origin === self.location.origin &&
              !url.searchParams.has('code') &&
              !url.searchParams.has('state') &&
              !url.searchParams.has('error') &&
              !url.searchParams.has('token') &&
              !url.searchParams.has('access_token') &&
              !url.searchParams.has('id_token') &&
              !url.searchParams.has('refresh_token'),
            handler: 'NetworkFirst',
            options: {
              cacheName: 'html-cache',
              networkTimeoutSeconds: 3,
              cacheableResponse: {
                statuses: [200],
              },
              expiration: {
                maxEntries: 20,
                maxAgeSeconds: 7 * 24 * 60 * 60,
              },
            },
          },
          {
            urlPattern: ({ url }: { url: URL }) =>
              url.origin === self.location.origin && /\.(?:mp3|wav|mp4)$/i.test(url.pathname),
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'french-media',
              cacheableResponse: {
                statuses: [200],
              },
              expiration: {
                maxEntries: 400,
                maxAgeSeconds: 30 * 24 * 60 * 60,
              },
            },
          },
        ],
      },
    }),
  ],
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: './src/setupTests.ts',
    css: false,
    testTimeout: 20000,
    env: {
      VITE_SUPABASE_URL: '',
      VITE_SUPABASE_ANON_KEY: '',
      VITE_CF_WEB_ANALYTICS_TOKEN: '',
    },
  },
});
