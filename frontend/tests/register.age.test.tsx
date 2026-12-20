import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import RegisterPage from '../src/app/register/page';

const mockRegister = vi.fn();
const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => ({ get: () => null }),
}));

vi.mock('../src/context/AuthContext', () => ({
  useAuth: () => ({
    register: mockRegister,
  }),
}));

vi.mock('../src/components/Navbar', () => ({
  Navbar: () => <nav data-testid="mock-navbar" />,
}));

vi.mock('../src/components/brand/Logo', () => ({
  IrisEmblem: () => <div data-testid="mock-logo" />,
}));

function dobYearsAgo(years: number): string {
  const now = new Date();
  const y = now.getUTCFullYear() - years;
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

describe('Phase 18B: Frontend Registration 16+ Age Eligibility & Guardian Disclosure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('blocks submission for users under 16 and displays eligibility notice', () => {
    render(<RegisterPage />);

    const dobInput = screen.getByLabelText(/Date of Birth/i) as HTMLInputElement;
    fireEvent.change(dobInput, { target: { value: dobYearsAgo(14) } });

    expect(
      screen.getByText(/SYNCTHEATER requires users to be at least 16 years old/i)
    ).toBeDefined();

    const submitBtn = screen.getByRole('button', { name: /Complete Registration/i });
    fireEvent.submit(submitBtn.closest('form')!);
    expect(mockRegister).not.toHaveBeenCalled();
  });

  it('requires guardian email and shows email-ownership limitation notice for ages 16-17', () => {
    render(<RegisterPage />);

    const dobInput = screen.getByLabelText(/Date of Birth/i) as HTMLInputElement;
    fireEvent.change(dobInput, { target: { value: dobYearsAgo(16) } });

    expect(screen.getByLabelText(/Parent \/ Guardian Email/i)).toBeDefined();
    expect(
      screen.getByText(/Email confirmation only confirms guardian email ownership/i)
    ).toBeDefined();
  });
});
