import { notFound } from 'next/navigation'
import Link from 'next/link'
import type { Metadata } from 'next'
import { MapPin, ArrowLeft } from 'lucide-react'
import Navbar from '@/components/Navbar'
import Footer from '@/components/Footer'
import PaginatedSchoolGrid from '@/components/PaginatedSchoolGrid'
import { cache } from 'react'
import { fetchCityPageData, fetchCityCounts } from '@/lib/supabase-data'
import { typeLabel } from '@/lib/utils'
import { SITE_URL, SITE_NAME, citySlug, schoolPath } from '@/lib/site'
import type { School } from '@/lib/types'

// Re-render at most once a day (each re-render costs Vercel compute).
export const revalidate = 86400

// Hard cap on how many schools this page embeds (see the note below on the
// 19MB page limit). Also the size of the one database query for the list.
const MAX_SAMPLE = 60

// Small targeted queries (a 60-row sample + per-type counts) instead of
// downloading all 70,000 schools to filter them in memory. cache() shares
// the result between generateMetadata() and the page in one render.
const getCitySchools = cache(async (city: string) => fetchCityPageData(city, MAX_SAMPLE))

// Nothing pre-built at deploy time; pages render on first visit, then are
// served from Vercel's cache.
export async function generateStaticParams() {
  return []
}

export async function generateMetadata({ params }: { params: { city: string } }): Promise<Metadata> {
  const { name, total, typeCounts } = await getCitySchools(params.city)
  if (!name || total === 0) return { title: 'Schools Not Found' }
  const url = `${SITE_URL}/schools/in/${params.city}`
  const types = Object.keys(typeCounts).map((t) => typeLabel(t as School['school_type'])).join(', ')
  const title = `${total} Schools in ${name}, Ethiopia — Fees, Contacts & Locations`
  const description = `Complete list of ${total} schools in ${name}, Ethiopia (${types}). Compare tuition fees, curriculum, grades, phone numbers and exact locations. Updated directory — free to use.`
  return {
    title,
    description,
    keywords: [
      `schools in ${name}`, `${name} schools`, `best schools in ${name}`,
      `private schools ${name}`, `school fees ${name}`, `kindergarten ${name}`,
      'schools in Ethiopia', 'Ethiopian schools',
    ],
    openGraph: { title, description, url, type: 'website' },
    alternates: { canonical: url },
  }
}

// Note: MAX_SAMPLE (above) exists because an unbounded list embedded in the
// client grid serializes every record into the page for hydration, which is
// what pushed pages past Vercel's 19MB static-page limit after the
// nationwide import.

export default async function SchoolsInCityPage({ params }: { params: { city: string } }) {
  const { name, total, sample, typeCounts } = await getCitySchools(params.city)
  if (!name || total === 0) notFound()

  // From the small school_city_counts view (one row per city), not the full table.
  const cityCounts = await fetchCityCounts()
  const otherCities = Array.from(
    new Map(
      Object.keys(cityCounts)
        .filter((c) => c && citySlug(c) && citySlug(c) !== params.city)
        .map((c) => [citySlug(c), c] as [string, string])
    ).entries()
  ).sort((a, b) => a[1].localeCompare(b[1]))
  const typeSummary = Object.entries(typeCounts)
    .map(([t, n]) => `${n} ${typeLabel(t as School['school_type']).toLowerCase()}`)
    .join(', ')

  const pageUrl = `${SITE_URL}/schools/in/${params.city}`

  const itemListLd = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: `Schools in ${name}, Ethiopia`,
    numberOfItems: sample.length,
    itemListElement: sample.map((s, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: s.name_en,
      url: `${SITE_URL}${schoolPath(s)}`,
    })),
  }

  const breadcrumbLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: SITE_URL },
      { '@type': 'ListItem', position: 2, name: 'Schools', item: `${SITE_URL}/schools` },
      { '@type': 'ListItem', position: 3, name: `Schools in ${name}`, item: pageUrl },
    ],
  }

  return (
    <div className="min-h-screen flex flex-col bg-slate-50">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(itemListLd) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbLd) }} />
      <Navbar />

      <div className="bg-gradient-to-br from-primary-700 to-indigo-800 text-white">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10">
          <Link href="/schools" className="flex items-center gap-2 text-white/70 hover:text-white text-sm font-medium transition-colors w-fit mb-4">
            <ArrowLeft size={16} /> All Schools
          </Link>
          <h1 className="text-3xl sm:text-4xl font-extrabold mb-3 flex items-center gap-3">
            <MapPin className="shrink-0" /> Schools in {name}, Ethiopia
          </h1>
          <p className="text-white/80 max-w-3xl leading-relaxed">
            There {total === 1 ? 'is' : 'are'} <strong>{total} school{total === 1 ? '' : 's'}</strong> listed
            in {name} on {SITE_NAME}: {typeSummary}. Compare tuition fees, curriculum, grade levels and contact
            details below, or open any school profile for photos, an exact map location and phone numbers.
          </p>
          <Link
            href={`/schools?city=${encodeURIComponent(name)}`}
            className="inline-flex items-center gap-2 mt-5 bg-white text-primary-700 font-semibold text-sm px-5 py-2.5 rounded-xl hover:bg-slate-50 transition-colors"
          >
            Search &amp; filter all {total} schools in {name} →
          </Link>
        </div>
      </div>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10 w-full flex-1">
        {total > MAX_SAMPLE && (
          <p className="text-sm text-slate-500 mb-5">
            Showing {MAX_SAMPLE} of {total}. <Link href={`/schools?city=${encodeURIComponent(name)}`} className="text-primary-600 font-semibold hover:underline">Use the full search →</Link>
          </p>
        )}
        <PaginatedSchoolGrid schools={sample} />

        {otherCities.length > 0 && (
          <section className="mt-12">
            <h2 className="text-xl font-bold text-slate-900 mb-4">Find schools in other cities</h2>
            <div className="flex flex-wrap gap-2">
              {otherCities.map(([slug, cityName]) => (
                <Link
                  key={slug}
                  href={`/schools/in/${slug}`}
                  className="px-3 py-1.5 rounded-full text-sm bg-white border border-slate-200 text-slate-600 hover:border-primary-300 hover:text-primary-700 transition-colors"
                >
                  Schools in {cityName}
                </Link>
              ))}
            </div>
          </section>
        )}
      </main>

      <Footer />
    </div>
  )
}
