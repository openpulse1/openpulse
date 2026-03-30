import type { Metadata } from 'next';
import { auth } from '@clerk/nextjs/server';
import { redirect } from 'next/navigation';
import LandingPage from '@/components/marketing/LandingPage';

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

export default async function RootPage() {
  const { userId } = await auth();

  if (userId) {
    redirect('/dashboard');
  }

  return <LandingPage />;
}
