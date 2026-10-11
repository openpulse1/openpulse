import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Preserve the original request URL behind the native TLS-terminating proxy.
  skipProxyUrlNormalize: process.env.OPENPULSE_AZURE_BACKEND === 'true',
  output: process.env.OPENPULSE_AZURE_BACKEND === 'true' ? 'standalone' : undefined,
  async rewrites() {
    const origin = process.env.OPENPULSE_BACKEND_URL;
    if (!origin) return [];
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash ||
        !url.hostname.endsWith('.azurewebsites.net')) {
      throw new Error('INVALID_BACKEND_ORIGIN');
    }
    if (process.env.OPENPULSE_AZURE_BACKEND === 'true') {
      throw new Error('BACKEND_PROXY_LOOP');
    }
    return { beforeFiles: [{ source: '/api/:path*', destination: `${url.origin}/api/:path*` }] };
  },
  serverExternalPackages: ['pdfjs-dist', 'ws', 'cheerio', 'rss-parser', 'groq-sdk'],
  outputFileTracingIncludes: {
    '/api/ingest/official-documents': ['./node_modules/pdfjs-dist/package.json', './node_modules/pdfjs-dist/legacy/build/**',
      './node_modules/@napi-rs/canvas/**', './node_modules/@napi-rs/canvas-linux-x64-gnu/**'],
  },
  turbopack: {
    root: process.cwd(),
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          ...(process.env.OPENPULSE_AZURE_BACKEND === 'true' ? [{ key: 'X-OpenPulse-Runtime', value: 'azure' }] : []),
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-DNS-Prefetch-Control', value: 'on' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=(), fullscreen=(self)',
          },
        ],
      },
    ];
  },
};

export default nextConfig;
