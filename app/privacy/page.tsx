import type { Metadata } from 'next';
import Link from 'next/link';
import { ThemeToggle } from '@/components/ui/ThemeToggle';

export const metadata: Metadata = {
  title: 'Privacy Policy — OpenPulse Intelligence',
  description:
    'How OpenPulse collects, uses, and protects personal information, in line with POPIA.',
  alternates: {
    canonical: 'https://openpulse.co.za/privacy',
  },
};

export default function PrivacyPolicyPage() {
  return (
    <div className="legal-root">
      <style>{`
        /* globals.css locks html/body overflow for the dashboard shell —
           this static document page must scroll normally. */
        html, body { overflow: auto !important; height: auto !important; }

        .legal-root {
          min-height: 100vh;
          background: var(--op-bg);
          color: var(--op-text-primary);
          font-family: var(--op-font-body);
          font-size: 14px;
        }

        .legal-topnav {
          position: fixed; top: 0; left: 0; right: 0; z-index: 100;
          height: 56px;
          display: flex; align-items: center; justify-content: space-between;
          padding: 0 var(--op-gap-lg);
          background: var(--op-bg);
          border-bottom: 1px solid var(--op-border);
        }
        .legal-brand { display: flex; align-items: baseline; gap: 10px; }
        .legal-wordmark {
          font-family: var(--op-font-display);
          font-size: 20px; font-weight: 600;
          color: var(--op-brand);
          text-decoration: none;
        }
        .legal-brand-tag {
          font-size: 9px; letter-spacing: 0.12em; text-transform: uppercase;
          color: var(--op-text-label);
        }

        .legal-main {
          max-width: 720px; margin: 0 auto;
          padding: 120px var(--op-gap-lg) 96px;
        }
        .legal-title {
          font-family: var(--op-font-display);
          font-size: 40px; font-weight: 600; line-height: 1.2;
          color: var(--op-text-primary);
        }
        .legal-updated {
          margin-top: 12px;
          font-family: var(--op-font-data);
          font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase;
          color: var(--op-text-meta);
        }
        .legal-main h2 {
          margin-top: var(--op-gap-xl);
          font-size: 12px; font-weight: 600; letter-spacing: 0.14em;
          color: var(--op-text-primary);
        }
        .legal-main p {
          margin-top: var(--op-gap-md);
          font-size: 14px; line-height: 1.8;
          color: var(--op-text-label);
        }
        .legal-main strong { color: var(--op-text-primary); font-weight: 600; }
        .legal-main ul {
          margin-top: var(--op-gap-md);
          padding-left: 20px;
        }
        .legal-main li {
          margin-top: 8px;
          font-size: 14px; line-height: 1.8;
          color: var(--op-text-label);
        }
        .legal-main a { color: var(--op-text-primary); }

        @media (max-width: 900px) {
          .legal-title { font-size: 30px; }
          .legal-brand-tag { display: none; }
        }
      `}</style>

      <nav className="legal-topnav">
        <div className="legal-brand">
          <Link href="/" className="legal-wordmark">
            OpenPulse
          </Link>
          <span className="legal-brand-tag">Intelligence Terminal</span>
        </div>
        <ThemeToggle />
      </nav>

      <main className="legal-main">
        <h1 className="legal-title">Privacy Policy</h1>
        <p className="legal-updated">Last updated: 11 July 2026</p>

        <p>
          OpenPulse (Pty) Ltd (&ldquo;OpenPulse&rdquo;, &ldquo;we&rdquo;, &ldquo;us&rdquo;) is a
          South African company building a political intelligence platform. This policy explains
          what personal information we collect, why, and how it is protected, in line with the
          Protection of Personal Information Act 4 of 2013 (POPIA).
        </p>
        <p>
          OpenPulse is currently in private testing ahead of a February 2027 public launch. This
          policy reflects our practices today and will be updated as the platform develops.
        </p>

        <h2>WHAT WE COLLECT</h2>
        <p>
          <strong>Access requests.</strong> If you request access to OpenPulse, we collect your
          name, email address, and a description of your intended use, plus your organisation and
          role title if you provide them.
        </p>
        <p>
          <strong>Account information.</strong> If you are granted access and sign in, our
          authentication provider (Clerk) holds your name, email, and login credentials. We store
          your name, email, plan, and account status.
        </p>
        <p>
          <strong>Platform usage.</strong> If you use the OpenPulse intelligence agent
          (&ldquo;Pulse&rdquo;), we store the text of your queries, the platform&rsquo;s responses,
          and which political entities you ask about, so the agent can maintain context across a
          conversation and so we can improve the service. We also store which entities and topics
          you choose to monitor.
        </p>
        <p>
          We do not collect analytics, tracking cookies, or your IP address through our website.
        </p>

        <h2>HOW WE USE THIRD-PARTY PROCESSORS</h2>
        <p>
          OpenPulse relies on external service providers to operate. Some of these providers are
          located outside South Africa. The table below lists what we use and what is sent to each.
        </p>
        <ul>
          <li>
            Clerk (identity and authentication) — your name, email, and login credentials
          </li>
          <li>Supabase (database hosting) — all information described above</li>
          <li>
            Resend (email delivery) — your name, email, and message when you request access, or
            when we send you an alert
          </li>
          <li>
            Google Gemini, Groq (AI query processing) — the text of questions you ask the Pulse
            agent, in order to generate a response
          </li>
          <li>
            OpenAI (AI embeddings) — text used to power search and retrieval within the platform
          </li>
          <li>
            Anthropic (AI report generation) — content used to generate intelligence briefs
          </li>
          <li>Vercel, Upstash (hosting and caching infrastructure)</li>
        </ul>
        <p>
          Some of these providers process information outside South Africa. Where this occurs, we
          take reasonable steps consistent with POPIA&rsquo;s requirements for cross-border
          transfer, and we are in the process of formalising these arrangements as OpenPulse moves
          toward public launch. If you have questions about a specific transfer, contact us using
          the details below.
        </p>

        <h2>IMPORTANT: DO NOT SUBMIT SENSITIVE PERSONAL INFORMATION IN QUERIES</h2>
        <p>
          Because questions asked to the Pulse agent are processed by AI providers to generate a
          response, please do not include sensitive personal information about yourself or others
          (such as identity numbers, health information, or financial details) in your queries.
          OpenPulse is designed to analyse public political information — news coverage, public
          statements, and public electoral data — not private personal records.
        </p>

        <h2>YOUR RIGHTS</h2>
        <p>
          Under POPIA, you have the right to access the personal information we hold about you,
          request correction of inaccurate information, request deletion of your information, and
          object to certain processing. To exercise any of these rights, contact us at the email
          address below.
        </p>

        <h2>DATA RETENTION</h2>
        <p>
          We retain your information for as long as your account is active, or as long as needed
          to respond to an access request. You may ask us to delete your data at any time.
        </p>

        <h2>SECURITY</h2>
        <p>
          We use industry-standard security practices, including encrypted connections, access
          controls, and restricted database permissions, to protect the information we hold.
        </p>

        <h2>CHANGES TO THIS POLICY</h2>
        <p>
          We may update this policy as OpenPulse develops. Material changes will be reflected here
          with an updated date.
        </p>

        <h2>CONTACT US</h2>
        <p>
          For any privacy-related question or request, contact:{' '}
          <a href="mailto:privacy@openpulse.co.za">privacy@openpulse.co.za</a>
        </p>
      </main>
    </div>
  );
}
