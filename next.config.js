// next-auth evaluates NEXTAUTH_URL while client pages are prerendered. An empty
// Vercel environment variable is treated differently from an unset variable and
// causes next-auth to call `new URL('')`, which fails every static page build.
// Normalize blank values before Next.js bundles next-auth/react.
if (!process.env.NEXTAUTH_URL?.trim()) {
  const vercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim()
    || process.env.VERCEL_URL?.trim();

  process.env.NEXTAUTH_URL = vercelHost
    ? (/^https?:\/\//i.test(vercelHost) ? vercelHost : `https://${vercelHost}`)
    : 'http://localhost:3000';
}

if (!process.env.NEXTAUTH_URL_INTERNAL?.trim()) {
  delete process.env.NEXTAUTH_URL_INTERNAL;
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  outputFileTracingRoot: __dirname,
  ...(process.env.VEO_LOCAL_BACKEND === 'true' ? { distDir: '.next-laptop-production', typescript: { tsconfigPath: 'tsconfig.laptop-production.json' } } : {}),
  ...(process.env.VEO_LOCAL_TEST === 'true' ? { distDir: '.next-local-test', typescript: { tsconfigPath: 'tsconfig.local-test.json' } } : {}),
  // Local middleware must retain the entire 64 MiB signed upload for the route.
  ...([process.env.VEO_LOCAL_TEST, process.env.VEO_LOCAL_BACKEND].includes('true')
    ? { experimental: { cpus: 2, workerThreads: false, middlewareClientMaxBodySize: 65 * 1024 ** 2 } } : {}),
  // Configure for ngrok
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          ...(process.env.VEO_LOCAL_TEST === 'true' ? [{ key: 'Content-Security-Policy', value: "connect-src 'self' ws://127.0.0.1:3210; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'none'; form-action 'self'; base-uri 'self'" }] : []),
          {
            key: 'Access-Control-Allow-Origin',
            value: process.env.VEO_LOCAL_TEST === 'true' ? 'http://127.0.0.1:3210' : '*',
          },
        ],
      },
    ];
  },
  trailingSlash: false,
  // Remove output: 'standalone' for development - it's only for production builds
  // and causes static asset 404 errors in dev mode
};

module.exports = nextConfig;
