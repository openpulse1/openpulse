import { redirect } from 'next/navigation';
import { ThemeProvider } from '@/components/ThemeProvider';
import { DashboardShell } from '@/components/dashboard/DashboardShell';
import { AuthError, getCurrentClientOrThrow } from '@/lib/auth/get-client';

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  try {
    await getCurrentClientOrThrow();
  } catch (err) {
    if (err instanceof AuthError) {
      if (err.status === 401) redirect('/sign-in');
      redirect('/#request');
    }
    throw err;
  }

  return (
    <ThemeProvider>
      <DashboardShell>{children}</DashboardShell>
    </ThemeProvider>
  );
}
