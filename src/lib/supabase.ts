import { createClient } from '@supabase/supabase-js'

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || ''

// A slow/unhealthy Supabase instance previously caused serverless functions
// (sitemap, robots.txt) to hang for 20-60+ seconds per request. On Vercel's
// Fluid Compute billing, a hung function burns real compute time the whole
// time it waits — repeated over many requests, that's exactly what blew
// through the account's compute quota and got the whole account paused.
// Every Supabase call now fails fast instead of hanging indefinitely, so a
// database problem costs a bounded ~8s per request instead of an unbounded
// amount that adds up fast at any real traffic volume.
const QUERY_TIMEOUT_MS = 8_000

export const supabase = createClient(supabaseUrl, supabaseKey, {
  global: {
    fetch: (url: RequestInfo | URL, options: RequestInit = {}) => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), QUERY_TIMEOUT_MS)
      // IMPORTANT: Next.js uses the LOWEST revalidate on a page (route
      // config or any fetch) as the page's refresh interval. This used to be
      // 60s, which silently made every ISR page (70,000 school pages)
      // re-render every minute instead of every hour — a big compute cost.
      // Kept equal to the pages' own revalidate (1 day). Has no effect in
      // the browser (admin panel), only on the server.
      return fetch(url, { ...options, signal: controller.signal, next: { revalidate: 86400 } } as RequestInit)
        .finally(() => clearTimeout(timer))
    },
  },
})
