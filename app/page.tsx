import type { Metadata } from 'next';
import { auth } from '@clerk/nextjs/server';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import LandingPage from '@/components/marketing/LandingPage';
import { AuthError, getCurrentClientOrThrow } from '@/lib/auth/get-client';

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

  return <LandingPage />;
}
