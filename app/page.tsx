import type { Metadata } from 'next';
import { auth } from '@clerk/nextjs/server';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import LandingPage, { LandingStats } from '@/components/marketing/LandingPage';
import { AuthError, getCurrentClientOrThrow } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

export const metadata: Metadata = {
  title: 'OpenPulse Intelligence — South African Political Intelligence',
  description: 'Real-time political intelligence for South Africa. Track entity sentiment, narrative shifts, and political risk across SA media, social, and government sources. Built for parties, NGOs, and communications firms.',
  keywords: 'South African political intelligence, SA politics monitoring, sentiment analysis, ANC DA EFF monitoring, LGE 2026, political risk South Africa',
  openGraph: {
    title: 'OpenPulse Intelligence',
    description: 'Real-time political intelligence for South Africa.',
    url: 'https://openpulse.co.za',
    siteName: 'OpenPulse Intelligence',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'OpenPulse Intelligence',
    description: 'Real-time political intelligence for South Africa.',
  },
  robots: {
    index: true,
    follow: true,
  },
  alternates: {
    canonical: 'https://openpulse.co.za',
  },
};

const APP_HOST = 'app.openpulse.co.za';
const MARKETING_HOSTS = new Set(['openpulse.co.za', 'www.openpulse.co.za']);

function getHostname(hostHeader: string | null): string {
  return (hostHeader ?? '').split(':')[0].toLowerCase();
}

async function getLandingStats(): Promise<LandingStats> {
  try {
    const db = createServiceClient();
    const [articles, entities, shifts, municipalities] = await Promise.all([
      db.from('articles').select('*', { count: 'exact', head: true }),
      db.from('entities').select('*', { count: 'exact', head: true }),
      db.from('narrative_shifts').select('*', { count: 'exact', head: true }).eq('is_active', true),
      db.from('geo_municipalities').select('*', { count: 'exact', head: true }),
    ]);

    return {
      articles: articles.count ?? 0,
      entities: entities.count ?? 0,
      activeShifts: shifts.count ?? 0,
      municipalities: municipalities.count ?? 0,
    };
  } catch (err) {
    console.error('[landing] Stats query failed:', err instanceof Error ? err.message : err);
    return { articles: 0, entities: 0, activeShifts: 0, municipalities: 0 };
  }
}

export default async function RootPage() {
  const host = getHostname((await headers()).get('host'));
  const { userId } = await auth();

  if (host === APP_HOST) {
    if (!userId) {
      redirect('/sign-in');
    }

    try {
      await getCurrentClientOrThrow();
    } catch (err) {
      if (err instanceof AuthError) {
        if (err.status === 401) {
          redirect('/sign-in');
        }
        if (err.status === 403) {
          redirect('/dashboard/onboarding');
        }
      }
      throw err;
    }

    redirect('/dashboard');
  }

  if (userId && !MARKETING_HOSTS.has(host)) {
    redirect('/dashboard');
  }

  return <LandingPage stats={await getLandingStats()} />;
}
