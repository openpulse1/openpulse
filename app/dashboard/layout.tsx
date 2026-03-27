import { auth } from '@clerk/nextjs/server';
import { redirect } from 'next/navigation';
import { ThemeProvider } from '@/components/ThemeProvider';
import { Sidebar } from '@/components/dashboard/Sidebar';
import { TopBar } from '@/components/dashboard/TopBar';

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { userId } = await auth();

  if (!userId) {
    redirect('/sign-in');
  }

  return (
    <ThemeProvider>
      <div className="min-h-screen bg-[var(--bg-base)]">
        <TopBar />
        <Sidebar />
        <main className="ml-[220px] mt-12 px-8 py-6">
          {children}
        </main>
      </div>
    </ThemeProvider>
  );
}
