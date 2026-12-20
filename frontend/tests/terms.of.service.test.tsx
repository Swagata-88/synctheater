import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import TermsOfServicePage, { metadata } from '../src/app/terms-of-service/page';
import PrivacyPolicyPage from '../src/app/privacy-policy/page';
import LandingPage from '../src/app/page';

vi.mock('../src/components/Navbar', () => ({
  Navbar: () => <nav data-testid="mock-navbar" />,
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

const EXPECTED_SECTIONS = [
  { id: 'introduction-acceptance', heading: '1. Introduction and Acceptance' },
  { id: 'eligibility-age', heading: '2. Eligibility and Age Requirements' },
  { id: 'account-security', heading: '3. Account Registration and Security' },
  { id: 'private-rooms-invitations', heading: '4. Private Rooms and Invitations' },
  { id: 'conduct-acceptable-use', heading: '5. User Conduct and Acceptable Use' },
  { id: 'ugc-copyright', heading: '6. User-Generated Content and Copyright' },
  { id: 'google-drive-integration', heading: '7. Google Drive Integration' },
  { id: 'third-party-services', heading: '8. Third-Party Services' },
  { id: 'availability-limitations', heading: '9. Service Availability and Technical Limitations' },
  { id: 'intellectual-property', heading: '10. Intellectual Property' },
  { id: 'suspension-termination', heading: '11. Suspension and Termination' },
  { id: 'privacy', heading: '12. Privacy' },
  { id: 'disclaimers', heading: '13. Disclaimers' },
  { id: 'limitation-of-liability', heading: '14. Limitation of Liability' },
  { id: 'changes-to-terms', heading: '15. Changes to These Terms' },
  { id: 'governing-law-disputes', heading: '16. Governing Law and Disputes' },
  { id: 'contact', heading: '17. Contact' },
];

describe('Terms of Service Page & Cross-Links', () => {
  afterEach(() => {
    cleanup();
  });

  it('exports SEO metadata and renders all 17 sections with TOC links publicly without authentication', () => {
    expect(metadata.title).toBe('Terms of Service — SYNCTHEATER');
    expect(typeof metadata.description).toBe('string');

    const { container } = render(<TermsOfServicePage />);

    expect(
      screen.getByRole('heading', { level: 1, name: /SYNCTHEATER Terms of Service/i })
    ).toBeDefined();
    expect(screen.getByText(/December 13, 2026/i)).toBeDefined();
    expect(screen.getAllByText(/debnathswagata2005@gmail\.com/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/16 years and older/i)).toBeDefined();
    const eligibilitySection = container.querySelector('section#eligibility-age');
    expect(eligibilitySection?.textContent).toMatch(
      /does\s+not\s+constitute\s+legally\s+verified\s+parental\s+consent/i
    );
    expect(
      screen.getByText(/self-service account deletion is not currently available/i)
    ).toBeDefined();

    for (const sec of EXPECTED_SECTIONS) {
      const h2 = screen.getByRole('heading', { level: 2, name: sec.heading });
      expect(h2).toBeDefined();
      const sectionEl = container.querySelector(`section#${sec.id}`);
      expect(sectionEl).not.toBeNull();
      const tocLink = container.querySelector(`nav[aria-label="Terms of Service sections"] a[href="#${sec.id}"]`);
      expect(tocLink).not.toBeNull();
    }

    const privacyLinks = screen.getAllByRole('link', { name: /Privacy Policy/i });
    expect(privacyLinks.some((link) => link.getAttribute('href') === '/privacy-policy')).toBe(true);
  });

  it('links /privacy-policy to /terms-of-service and renders Terms of Service in the landing footer', () => {
    render(<PrivacyPolicyPage />);
    const tosFromPrivacy = screen.getByRole('link', { name: /Terms of Service/i });
    expect(tosFromPrivacy.getAttribute('href')).toBe('/terms-of-service');

    cleanup();

    render(<LandingPage />);
    const tosFromFooter = screen.getByRole('link', { name: /Terms of Service/i });
    expect(tosFromFooter.getAttribute('href')).toBe('/terms-of-service');
  });
});
