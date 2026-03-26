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
        <Sidebar />
        <TopBar />
        <main className="ml-60 mt-12 p-4 max-[1200px]:ml-14">
          {children}
        </main>
      </div>
    </ThemeProvider>
  );
}
