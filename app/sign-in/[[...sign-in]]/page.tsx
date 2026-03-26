import { SignIn } from '@clerk/nextjs';

export default function SignInPage() {
  return (
    <div className="min-h-screen bg-[var(--bg-base)] flex flex-col items-center justify-center px-4">
      <div className="mb-8 text-center">
        <h1 className="font-display font-bold text-2xl text-[var(--accent)] tracking-wide">
          OpenPulse
        </h1>
        <p className="text-sm text-[var(--text-secondary)] mt-1">SA Political Intelligence</p>
      </div>
      <SignIn
        appearance={{
          elements: {
            rootBox: 'mx-auto',
            card: 'bg-[var(--bg-surface)] border border-[var(--border)] shadow-[var(--shadow-card)]',
          },
        }}
      />
    </div>
  );
}
