import { unstable_cache } from 'next/cache'
import { supabase } from './supabase'
import { schools as localSchools } from './data'
import type { School } from './types'
import { parseFeeMin, parseFeeMax } from './utils'
import { citySlug } from './site'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapRow(s: any): School {
  const images: string[] = Array.isArray(s.images) ? s.images : s.image_url ? [s.image_url] : []
  return {
    ...(s as School),
    images,
    image_url: images[0] ?? null,
    tags: Array.isArray(s.tags) ? (s.tags as string[]) : [],
    fee_min: s.fee_min ?? parseFeeMin(s.fee_range_etb ?? ''),
    fee_max: s.fee_max ?? parseFeeMax(s.fee_range_etb ?? ''),
  }
}

// PostgREST caps any single request at 1,000 rows regardless of table size —
// silently, with no error — so a plain .select('*') on a 67,000+ row table
// only ever returns the first 1,000. Page through in batches to get
// everything.
const FETCH_PAGE_SIZE = 1000

// Firing all ~68 range requests in one Promise.all() at once turned out to
// be too much simultaneous load on Supabase during a build (many pages
// calling this concurrently compounds it further) — caused intermittent
// "fetch failed" errors and 60s worker timeouts. Batching a limited number
// of requests at a time is gentler and still fast.
const FETCH_CONCURRENCY = 10

// Returns whatever rows it managed to fetch, plus whether every page
// succeeded. A database that's slow-but-working (as opposed to fully down)
// will often time out on some pages and not others — keeping the successful
// ones is strictly better than discarding a mostly-good result over one bad
// batch, especially for the sitemap: a sitemap missing a few thousand URLs
// is far preferable to one that silently collapses to a single chunk.
async function fetchAllRowsPaged<T>(table: string, columns: string): Promise<{ rows: T[]; complete: boolean }> {
  const { count, error: countError } = await supabase.from(table).select('id', { count: 'exact', head: true })
  if (countError || count === null) {
    console.log(`${table} count failed:`, countError?.message)
    return { rows: [], complete: false }
  }

  const pageCount = Math.max(1, Math.ceil(count / FETCH_PAGE_SIZE))
  const results: T[][] = []
  let complete = true
  for (let batchStart = 0; batchStart < pageCount; batchStart += FETCH_CONCURRENCY) {
    const batchIndexes = Array.from(
      { length: Math.min(FETCH_CONCURRENCY, pageCount - batchStart) },
      (_, j) => batchStart + j
    )
    const batch = await Promise.all(
      batchIndexes.map((i) => {
        const from = i * FETCH_PAGE_SIZE
        const to = from + FETCH_PAGE_SIZE - 1
        return supabase.from(table).select(columns).order('id').range(from, to)
      })
    )
    for (const p of batch) {
      if (p.error || !p.data) {
        console.log(`${table} batch fetch failed (keeping partial results):`, p.error?.message)
        complete = false
      } else {
        results.push(p.data as T[])
      }
    }
  }
  return { rows: results.flat(), complete }
}

// Plain module-level cache — correct and sufficient here, because every
// caller of fetchAllSchools() (generateStaticParams, generateMetadata, etc.)
// runs during `next build`, a single process, so this is genuinely shared.
// (unstable_cache was tried here too, but its file-backed cache caused lock
// contention between Next's parallel build workers and broke the build
// outright — worse than the problem it was meant to solve. It's used below,
// scoped only to the sitemap/robots functions that actually run per-request
// in the deployed serverless runtime, which is the case that needed it.)
let cachedSchools: School[] | null = null
let cachedAt = 0
const CACHE_TTL_MS = 60_000

export async function fetchAllSchools(): Promise<School[]> {
  const now = Date.now()
  if (cachedSchools && now - cachedAt < CACHE_TTL_MS) return cachedSchools

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { rows } = await fetchAllRowsPaged<any>('schools', '*')
  if (rows.length === 0) return cachedSchools ?? localSchools

  cachedSchools = rows.map(mapRow)
  cachedAt = now
  return cachedSchools
}

// --- Server-side search/pagination -----------------------------------
// Used by the /schools page instead of fetchAllSchools() + client-side
// filtering — at 70,000+ rows, shipping the whole table to a mobile browser
// on every visit is not viable. Relies on the pg_trgm + B-tree indexes from
// scripts/add-search-indexes.sql for speed; still correct without them,
// just a full scan instead of an index scan.

export interface SchoolSearchParams {
  query?: string
  type?: string // 'all' | school_type
  subCity?: string // 'All Sub-cities' | sub_city
  feeMax?: number
  curriculum?: string // 'All Curricula' | curriculum substring
  page?: number
  pageSize?: number
}

function escapeIlike(s: string): string {
  return s.replace(/[%_,]/g, (c) => '\\' + c)
}

export async function searchSchools(params: SchoolSearchParams): Promise<{ schools: School[]; total: number }> {
  const { query, type, subCity, feeMax, curriculum, page = 1, pageSize = 15 } = params

  let q = supabase.from('schools').select('*', { count: 'exact' })

  if (query && query.trim()) {
    const esc = escapeIlike(query.trim())
    q = q.or(`name_en.ilike.%${esc}%,sub_city.ilike.%${esc}%,curriculum.ilike.%${esc}%`)
  }
  if (type && type !== 'all') {
    q = q.eq('school_type', type)
  }
  if (subCity && subCity !== 'All Sub-cities') {
    q = q.eq('sub_city', subCity)
  }
  if (typeof feeMax === 'number') {
    q = q.lte('fee_min', feeMax)
  }
  if (curriculum && curriculum !== 'All Curricula') {
    q = q.ilike('curriculum', `%${escapeIlike(curriculum.split(' ')[0])}%`)
  }

  q = q.order('verified', { ascending: false }).order('id', { ascending: true })

  const from = (page - 1) * pageSize
  const to = from + pageSize - 1
  q = q.range(from, to)

  const { data, error, count } = await q
  if (error || !data) {
    console.log('searchSchools failed:', error?.message)
    return { schools: [], total: 0 }
  }
  return { schools: data.map(mapRow), total: count ?? data.length }
}

// Lightweight query for the autocomplete dropdown — name matches only, no count needed.
export async function searchSchoolSuggestions(query: string, limit = 7): Promise<School[]> {
  const q = query.trim()
  if (q.length < 2) return []
  const { data, error } = await supabase
    .from('schools')
    .select('*')
    .ilike('name_en', `%${escapeIlike(q)}%`)
    .limit(limit)
  if (error || !data) return []
  return data.map(mapRow)
}

// Per-city counts for the location-filter sheet, via the school_city_counts
// view (see scripts/add-search-indexes.sql) — one small query instead of
// fetching every row to count them client-side.
export async function fetchCityCounts(): Promise<Record<string, number>> {
  // The view has 1,000+ rows and PostgREST returns at most 1,000 per
  // request, so page through it (only 2 small requests today).
  const map: Record<string, number> = {}
  for (let from = 0; from < 10_000; from += FETCH_PAGE_SIZE) {
    const { data, error } = await supabase
      .from('school_city_counts')
      .select('sub_city, count')
      .order('sub_city')
      .range(from, from + FETCH_PAGE_SIZE - 1)
    if (error || !data) {
      console.log('fetchCityCounts failed (has add-search-indexes.sql been run?):', error?.message)
      break
    }
    for (const row of data as { sub_city: string; count: number }[]) {
      map[row.sub_city] = row.count
    }
    if (data.length < FETCH_PAGE_SIZE) break
  }
  return map
}

// --- Minimal slug data, for the sitemap only ---------------------------
// The sitemap needs just id/name_en/sub_city to build a URL — fetching full
// rows (images, description, tags, etc.) for all 67,000+ schools on every
// request made the sitemap take 22+ seconds, slow enough that Google's
// crawler was timing out ("Couldn't fetch"). This is a much lighter query,
// with its own separate cache since it's shaped differently from School.

export interface SchoolSlugInfo {
  id: number
  name_en: string
  sub_city: string | null
}

// Just the row count — no data transfer at all. Used where only the total
// matters (e.g. robots.ts deciding how many sitemap chunks to list).
//
// Wrapped in unstable_cache rather than a plain module-level variable: on
// Vercel, each serverless invocation can land on a totally different,
// memory-isolated instance, so a `let cached = ...` variable provides no
// real caching in production at all (it only ever "worked" locally, where
// one long-running process served every test request). unstable_cache uses
// Next's actual persistent data cache, which Vercel backs with real
// infrastructure that survives across invocations — this is what made the
// sitemap/robots.txt take 22-28s on *every single request* in production,
// timing out Google's crawler, even after the payload-size fix.
export const fetchSchoolCount = unstable_cache(
  async (): Promise<number> => {
    const { count, error } = await supabase.from('schools').select('id', { count: 'exact', head: true })
    if (error || count === null) return 0
    return count
  },
  ['school-count'],
  { revalidate: 86400 }
)

// Its own unstable_cache (not derived from fetchAllSchools(), which uses a
// plain module-variable cache that only helps within a single build process
// — sitemap.ts runs per-request in the deployed serverless runtime, so it
// needs the persistent cache instead). Only sitemap.ts calls this — a
// handful of invocations per build/hour, not hundreds like the per-school
// pages, so it doesn't hit the worker contention that ruled out unstable_cache
// for fetchAllSchools() above.
export const fetchAllSchoolSlugs = unstable_cache(
  async (): Promise<SchoolSlugInfo[]> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { rows } = await fetchAllRowsPaged<any>('schools', 'id, name_en, sub_city')
    return rows
  },
  ['school-slugs'],
  { revalidate: 86400 }
)

// One row by primary key. This used to call fetchAllSchools() first, which
// downloads the WHOLE table (~70 requests, every column, 70,000 rows) — and
// since Vercel serverless instances don't share memory, that full download
// happened on nearly every school page render. With Googlebot crawling tens
// of thousands of school pages, that was the main CPU / compute drain.
export async function fetchSchoolById(id: number): Promise<School | null> {
  if (!Number.isFinite(id)) return null
  const { data, error } = await supabase
    .from('schools')
    .select('*')
    .eq('id', id)
    .maybeSingle()

  if (error || !data) {
    return localSchools.find((s) => s.id === id) ?? null
  }

  return mapRow(data)
}

// "Other schools in this sub-city" for the detail page — 3 rows, not the whole table.
export async function fetchRelatedSchools(subCity: string | null | undefined, excludeId: number, limit = 3): Promise<School[]> {
  if (!subCity) return []
  const { data, error } = await supabase
    .from('schools')
    .select('*')
    .eq('sub_city', subCity)
    .neq('id', excludeId)
    .order('verified', { ascending: false })
    .order('id', { ascending: true })
    .limit(limit)
  if (error || !data) return []
  return data.map(mapRow)
}

const SCHOOL_TYPES = ['international', 'private', 'public', 'tvet'] as const

// Resolves a city slug ("nifas-silk-lafto") back to the stored sub_city
// value without loading every school: slugify() only drops/merges
// punctuation, so "nifas%silk%lafto" with ILIKE finds the candidates, and
// citySlug() confirms the exact match.
export async function resolveCityName(slug: string): Promise<string | null> {
  const parts = slug.split('-').filter(Boolean)
  if (parts.length === 0) return null
  const pattern = parts.map(escapeIlike).join('%')
  const { data, error } = await supabase
    .from('schools')
    .select('sub_city')
    .ilike('sub_city', pattern)
    .limit(200)
  if (error || !data) return null
  const match = (data as { sub_city: string | null }[]).find(
    (r) => r.sub_city && citySlug(r.sub_city) === slug
  )
  return match?.sub_city ?? null
}

// Everything the /schools/in/[city] page needs, in a handful of small queries.
export async function fetchCityPageData(slug: string, sampleSize: number): Promise<{
  name: string
  total: number
  sample: School[]
  typeCounts: Record<string, number>
}> {
  const name = await resolveCityName(slug)
  if (!name) return { name: '', total: 0, sample: [], typeCounts: {} }

  const [sampleRes, ...typeRes] = await Promise.all([
    supabase
      .from('schools')
      .select('*', { count: 'exact' })
      .eq('sub_city', name)
      .order('verified', { ascending: false })
      .order('id', { ascending: true })
      .limit(sampleSize),
    ...SCHOOL_TYPES.map((t) =>
      supabase.from('schools').select('id', { count: 'exact', head: true }).eq('sub_city', name).eq('school_type', t)
    ),
  ])

  const typeCounts: Record<string, number> = {}
  SCHOOL_TYPES.forEach((t, i) => {
    const c = typeRes[i].count ?? 0
    if (c > 0) typeCounts[t] = c
  })

  return {
    name,
    total: sampleRes.count ?? sampleRes.data?.length ?? 0,
    sample: (sampleRes.data ?? []).map(mapRow),
    typeCounts,
  }
}

// Everything the /schools/type/[type] page needs. The city list is taken
// from a bounded slice of rows (sub_city column only) rather than the whole
// table, so it may not list every single district for the largest types.
export async function fetchTypePageData(type: string, sampleSize: number): Promise<{
  total: number
  sample: School[]
  cities: string[]
}> {
  const [sampleRes, cityRes] = await Promise.all([
    supabase
      .from('schools')
      .select('*', { count: 'exact' })
      .eq('school_type', type)
      .order('verified', { ascending: false })
      .order('id', { ascending: true })
      .limit(sampleSize),
    supabase.from('schools').select('sub_city').eq('school_type', type).limit(1000),
  ])
  const cities = Array.from(
    new Set(((cityRes.data ?? []) as { sub_city: string | null }[]).map((r) => r.sub_city).filter(Boolean) as string[])
  )
  return {
    total: sampleRes.count ?? sampleRes.data?.length ?? 0,
    sample: (sampleRes.data ?? []).map(mapRow),
    cities,
  }
}

// Just the total per type (head-only count, no rows transferred).
export async function fetchSchoolTypeCount(type: string): Promise<number> {
  const { count } = await supabase.from('schools').select('id', { count: 'exact', head: true }).eq('school_type', type)
  return count ?? 0
}

// Lightweight rows for the map page — only the columns the map uses,
// instead of every column of every school.
const MAP_COLUMNS = 'id, name_en, school_type, sub_city, latitude, longitude, fee_range_etb, tags'
export async function fetchMapSchools(): Promise<School[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { rows } = await fetchAllRowsPaged<any>('schools', MAP_COLUMNS)
  if (rows.length === 0) return localSchools
  return rows.map(mapRow)
}

export async function saveSchool(
  form: Omit<School, 'id' | 'fee_min' | 'fee_max' | 'source'>,
  existingId?: number
): Promise<{ id: number; error?: string }> {
  const images = form.images ?? []

  const payload = {
    name_en: form.name_en,
    name_am: form.name_am || null,
    school_type: form.school_type,
    curriculum: form.curriculum || null,
    grades: form.grades || null,
    language: form.language || null,
    sub_city: form.sub_city || null,
    woreda: form.woreda || null,
    latitude: form.latitude,
    longitude: form.longitude,
    fee_range_etb: form.fee_range_etb || null,
    fee_range_usd: form.fee_range_usd || null,
    fee_min: parseFeeMin(form.fee_range_etb ?? ''),
    fee_max: parseFeeMax(form.fee_range_etb ?? ''),
    phone: form.phone || null,
    email: form.email || null,
    website: form.website || null,
    description: form.description || null,
    established: form.established || null,
    verified: form.verified ?? false,
    coordinates_accuracy: form.coordinates_accuracy || 'low',
    tags: form.tags ?? [],
    images,
    image_url: images[0] ?? null,
  }

  if (existingId) {
    const { error } = await supabase.from('schools').update(payload).eq('id', existingId)
    if (error) return { id: existingId, error: error.message }
    await supabase.from('school_images').delete().eq('school_id', existingId)
    if (images.length > 0) {
      await supabase.from('school_images').insert(
        images.map((url, i) => ({ school_id: existingId, image_url: url, is_cover: i === 0, order_index: i }))
      )
    }
    return { id: existingId }
  } else {
    const { data, error } = await supabase.from('schools').insert(payload).select().single()
    if (error || !data) return { id: 0, error: error?.message ?? 'Insert failed' }
    if (images.length > 0) {
      await supabase.from('school_images').insert(
        images.map((url, i) => ({ school_id: data.id, image_url: url, is_cover: i === 0, order_index: i }))
      )
    }
    return { id: data.id }
  }
}

export async function deleteSchool(id: number): Promise<string | null> {
  const { error } = await supabase.from('schools').delete().eq('id', id)
  return error ? error.message : null
}
