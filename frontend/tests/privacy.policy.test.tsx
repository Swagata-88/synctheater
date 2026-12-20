import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import PrivacyPolicyPage, { metadata } from '../src/app/privacy-policy/page';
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

describe('Privacy Policy Page & Footer Integration', () => {
  afterEach(() => {
    cleanup();
  });

  it('exports SEO metadata and renders all 19 sections publicly without authentication', () => {
    expect(metadata.title).toBe('Privacy Policy — SYNCTHEATER');
    expect(typeof metadata.description).toBe('string');

    render(<PrivacyPolicyPage />);

    expect(
      screen.getByRole('heading', { level: 1, name: /SYNCTHEATER Privacy Policy/i })
    ).toBeDefined();
    expect(screen.getByText(/1\. Introduction/i, { selector: 'h2' })).toBeDefined();
    expect(
      screen.getByText(/7\. Google Account and Google Drive Integration/i, { selector: 'h2' })
    ).toBeDefined();
    expect(
      screen.getByText(/https:\/\/www\.googleapis\.com\/auth\/drive\.file/i)
    ).toBeDefined();
    expect(screen.getByText(/14\. Account and Data Deletion/i, { selector: 'h2' })).toBeDefined();
    expect(screen.getByText(/19\. Contact Information/i, { selector: 'h2' })).toBeDefined();
    expect(screen.queryByText(/\[OWNER_CONFIRMATION_REQUIRED:/i)).toBeNull();
    expect(screen.getByText(/December 12, 2026/i)).toBeDefined();
    expect(screen.getAllByText(/debnathswagata2005@gmail\.com/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/16 years and older/i)).toBeDefined();
    expect(screen.getAllByText(/Limited Use/i).length).toBeGreaterThanOrEqual(1);
  });

  it('renders a visible Privacy Policy link in the landing page footer pointing to /privacy-policy', () => {
    render(<LandingPage />);

    const link = screen.getByRole('link', { name: /Privacy Policy/i });
    expect(link).toBeDefined();
    expect(link.getAttribute('href')).toBe('/privacy-policy');
  });
});
