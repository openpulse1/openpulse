import type { Metadata } from 'next';
import Link from 'next/link';
import { ThemeToggle } from '@/components/ui/ThemeToggle';

export const metadata: Metadata = {
  title: 'Terms of Service — OpenPulse Intelligence',
  description:
    'The terms governing access to and use of OpenPulse during its private testing phase.',
  alternates: {
    canonical: 'https://openpulse.co.za/terms',
  },
};

export default function TermsOfServicePage() {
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
        <h1 className="legal-title">Terms of Service</h1>
        <p className="legal-updated">Last updated: 11 July 2026</p>

        <p>
          These Terms of Service govern your access to and use of OpenPulse, a political
          intelligence platform operated by OpenPulse (Pty) Ltd, a company registered in South
          Africa (Registration 2026/254815/07).
        </p>
        <p>
          OpenPulse is currently in private testing. Access is granted at our discretion and may
          be withdrawn at any time during this phase.
        </p>

        <h2>WHAT OPENPULSE PROVIDES</h2>
        <p>
          OpenPulse ingests publicly available news, social media, and government information to
          produce sentiment analysis, narrative detection, and political intelligence signals
          relating to South African political parties, politicians, and institutions.
        </p>
        <p>
          OpenPulse&rsquo;s outputs — including sentiment scores, narrative detections, and
          AI-generated responses — are analytical signals derived from available data, not
          verified facts or professional advice. Sentiment scores measure how the information
          environment covers a topic, not public opinion. You are responsible for independently
          verifying any information before relying on it for decisions.
        </p>

        <h2>ACCEPTABLE USE</h2>
        <p>You agree not to:</p>
        <ul>
          <li>Use OpenPulse to harass, defame, or target any individual</li>
          <li>Attempt to circumvent access controls or security measures</li>
          <li>
            Use automated tools to scrape or extract data from the platform beyond normal use
          </li>
          <li>
            Misrepresent OpenPulse outputs as verified fact when presenting them to others
          </li>
          <li>Share your account access with unauthorised third parties</li>
        </ul>

        <h2>ACCOUNT ACCESS</h2>
        <p>
          Access to OpenPulse during the private testing phase is by invitation and subject to an
          entity tracking limit specific to your account. We may suspend or terminate access at
          our discretion, particularly during this testing phase, without prior notice.
        </p>

        <h2>INTELLECTUAL PROPERTY</h2>
        <p>
          OpenPulse&rsquo;s platform, underlying technology, and compiled intelligence outputs are
          the property of OpenPulse (Pty) Ltd. You may use outputs for your own internal analysis
          and decision-making but may not resell, redistribute, or represent OpenPulse data as
          your own.
        </p>

        <h2>NO WARRANTY DURING TESTING</h2>
        <p>
          OpenPulse is provided &ldquo;as is&rdquo; during this private testing phase. We do not
          guarantee uninterrupted availability, complete accuracy of analysis, or that the
          platform is free of errors. We are actively developing and improving the platform.
        </p>

        <h2>LIMITATION OF LIABILITY</h2>
        <p>
          To the maximum extent permitted by law, OpenPulse (Pty) Ltd is not liable for any
          indirect, incidental, or consequential loss arising from your use of the platform or
          reliance on its outputs.
        </p>

        <h2>CHANGES TO THESE TERMS</h2>
        <p>
          We may update these terms as OpenPulse develops toward public launch. Continued use
          after changes constitutes acceptance of the updated terms.
        </p>

        <h2>GOVERNING LAW</h2>
        <p>
          These terms are governed by the laws of the Republic of South Africa.
        </p>

        <h2>CONTACT US</h2>
        <p>
          For any question about these terms, contact:{' '}
          <a href="mailto:legal@openpulse.co.za">legal@openpulse.co.za</a>
        </p>
      </main>
    </div>
  );
}
