import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  class MockAuthError extends Error {
    status: number;

    constructor(status: number, message: string) {
      super(message);
      this.name = 'AuthError';
      this.status = status;
    }
  }

  return {
    AuthError: MockAuthError,
    getCurrentClientOrThrow: vi.fn(),
    redirect: vi.fn((destination: string) => {
      throw new Error(`REDIRECT:${destination}`);
    }),
  };
});

vi.mock('@/lib/auth/get-client', () => ({
  AuthError: h.AuthError,
  getCurrentClientOrThrow: h.getCurrentClientOrThrow,
}));

vi.mock('next/navigation', () => ({ redirect: h.redirect }));
vi.mock('@/components/ThemeProvider', () => ({
  ThemeProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock('@/components/dashboard/DashboardShell', () => ({
  DashboardShell: ({ children }: { children: unknown }) => children,
}));

import DashboardLayout from '@/app/dashboard/layout';

describe('dashboard layout approval boundary', () => {
  beforeEach(() => {
    h.getCurrentClientOrThrow.mockReset();
    h.redirect.mockClear();
  });

  it('renders only after the approved-client guard succeeds', async () => {
    h.getCurrentClientOrThrow.mockResolvedValue({ id: 'client-1' });

    const result = await DashboardLayout({ children: 'dashboard' });

    expect(result).toBeTruthy();
    expect(h.getCurrentClientOrThrow).toHaveBeenCalledOnce();
    expect(h.redirect).not.toHaveBeenCalled();
  });

  it('redirects an unauthenticated visitor to sign in', async () => {
    h.getCurrentClientOrThrow.mockRejectedValue(new h.AuthError(401, 'UNAUTHENTICATED'));

    await expect(DashboardLayout({ children: 'dashboard' })).rejects.toThrow(
      'REDIRECT:/sign-in'
    );
    expect(h.redirect).toHaveBeenCalledWith('/sign-in');
  });

  // Every non-401 authorization failure must land on the access-request page.
  // Asserted per code rather than once: the layout branches only on status 401,
  // so a single 403 case would pass even if a later change let one of these
  // codes through, and these four ARE the incident — an arbitrary Clerk account
  // reaching the dashboard shell.
  it.each([
    ['unknown client', 403, 'ONBOARDING_REQUIRED'],
    ['pending client', 403, 'PENDING_APPROVAL'],
    ['inactive client', 403, 'PENDING_APPROVAL'],
    ['suspended client', 403, 'ACCESS_DENIED'],
  ] as const)('redirects a %s to the access request page', async (_label, status, code) => {
    h.getCurrentClientOrThrow.mockRejectedValue(new h.AuthError(status, code));

    await expect(DashboardLayout({ children: 'dashboard' })).rejects.toThrow(
      'REDIRECT:/#request'
    );
    expect(h.redirect).toHaveBeenCalledWith('/#request');
    expect(h.redirect).not.toHaveBeenCalledWith('/sign-in');
  });

  it('fails closed when the authorization lookup itself errors', async () => {
    // A database or Clerk outage must never degrade into dashboard access.
    h.getCurrentClientOrThrow.mockRejectedValue(new h.AuthError(500, 'AUTH_LOOKUP_FAILED'));

    await expect(DashboardLayout({ children: 'dashboard' })).rejects.toThrow(
      'REDIRECT:/#request'
    );
  });

  it('does not convert an unexpected authorization failure into access', async () => {
    h.getCurrentClientOrThrow.mockRejectedValue(new Error('database unavailable'));

    await expect(DashboardLayout({ children: 'dashboard' })).rejects.toThrow(
      'database unavailable'
    );
    expect(h.redirect).not.toHaveBeenCalled();
  });
});
