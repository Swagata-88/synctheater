import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AgeVerificationCard } from '../src/components/auth/AgeVerificationCard';
import { CreateRoomModal } from '../src/components/dashboard/CreateRoomModal';
import { RoomAccessDenied } from '../src/components/theater/RoomAccessDenied';
import { computeClientAge, needsAgeClassification } from '../src/lib/age';
import * as api from '../src/lib/api';

const mockRefreshUser = vi.fn().mockResolvedValue(undefined);
const mockPush = vi.fn();

let mockAuthUser: any = null;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

vi.mock('../src/components/Navbar', () => ({
  Navbar: () => <nav data-testid="mock-navbar" />,
}));

vi.mock('../src/context/AuthContext', () => ({
  useAuth: () => ({
    user: mockAuthUser,
    refreshUser: mockRefreshUser,
  }),
}));

describe('Phase 19.2C / Age Verification UI Restoration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthUser = {
      id: 'user-legacy-1',
      email: 'legacy@synctheater.com',
      username: 'LegacyUser',
      role: 'USER',
      ageBand: 'UNVERIFIED',
      consentStatus: 'NOT_REQUIRED',
    };
  });

  it('computes age safely and rejects future or invalid DOBs', () => {
    expect(computeClientAge('2099-01-01')).toBeNull();
    expect(computeClientAge('2020-02-31')).toBeNull();
    expect(computeClientAge('not-a-date')).toBeNull();
    expect(computeClientAge('2000-01-15')).toBeGreaterThanOrEqual(25);
  });

  it('shows DOB form for UNVERIFIED user and submits 18+ DOB to /api/auth/classify-age', async () => {
    const classifySpy = vi
      .spyOn(api, 'classifyAccountAge')
      .mockResolvedValueOnce({
        success: true,
        message: 'Age classification completed. Your account is now eligible.',
        user: { ...mockAuthUser, ageBand: 'AGE_18_PLUS', consentStatus: 'NOT_REQUIRED' },
      });

    const onVerified = vi.fn();
    render(<AgeVerificationCard onVerified={onVerified} />);

    const dobInput = screen.getByLabelText(/Date of Birth/i);
    fireEvent.change(dobInput, { target: { value: '1998-05-20' } });

    const submitBtn = screen.getByRole('button', { name: /Verify Age Eligibility/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(classifySpy).toHaveBeenCalledWith('1998-05-20', undefined);
      expect(mockRefreshUser).toHaveBeenCalledTimes(1);
      expect(onVerified).toHaveBeenCalledTimes(1);
    });
  });

  it('blocks users under 16 with a clear explanation', () => {
    render(<AgeVerificationCard />);

    const nowYear = new Date().getUTCFullYear();
    const dobInput = screen.getByLabelText(/Date of Birth/i);
    fireEvent.change(dobInput, { target: { value: `${nowYear - 14}-01-01` } });

    expect(
      screen.getByText(/SYNCTHEATER requires users to be at least 16 years old/i)
    ).toBeTruthy();
    const submitBtn = screen.getByRole('button', {
      name: /Verify Age Eligibility/i,
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
  });

  it('requires guardian email for users aged 16-17', async () => {
    const classifySpy = vi
      .spyOn(api, 'classifyAccountAge')
      .mockResolvedValueOnce({
        success: true,
        message: 'Age classification completed. A guardian notice has been sent.',
        user: { ...mockAuthUser, ageBand: 'AGE_16_17', consentStatus: 'PENDING_GUARDIAN' },
      });

    render(<AgeVerificationCard />);

    const nowYear = new Date().getUTCFullYear();
    const dobInput = screen.getByLabelText(/Date of Birth/i);
    fireEvent.change(dobInput, { target: { value: `${nowYear - 17}-01-01` } });

    const guardianInput = screen.getByLabelText(/Parent \/ Guardian Email/i);
    fireEvent.change(guardianInput, { target: { value: 'parent@example.com' } });

    fireEvent.click(screen.getByRole('button', { name: /Verify Age Eligibility/i }));

    await waitFor(() => {
      expect(classifySpy).toHaveBeenCalledWith(`${nowYear - 17}-01-01`, 'parent@example.com');
    });
  });

  it('does not prompt verified 18+ users again and never exposes DOB in verified badge', () => {
    mockAuthUser = {
      ...mockAuthUser,
      ageBand: 'AGE_18_PLUS',
      consentStatus: 'NOT_REQUIRED',
    };

    expect(needsAgeClassification(mockAuthUser)).toBe(false);

    const { rerender } = render(<AgeVerificationCard />);
    expect(screen.queryByTestId('age-verification-card')).toBeNull();

    rerender(<AgeVerificationCard showVerifiedStatus />);
    expect(screen.getByTestId('age-verified-badge').textContent).toContain('Age eligibility verified');
    expect(screen.getByTestId('age-verified-badge').textContent).toContain(
      'Raw date of birth is not retained'
    );
  });

  it('renders AgeVerificationCard inside CreateRoomModal for UNVERIFIED users', () => {
    render(
      <CreateRoomModal
        isOpen={true}
        onClose={vi.fn()}
        user={mockAuthUser}
      />
    );

    expect(screen.getByTestId('age-verification-card')).toBeTruthy();
    expect(screen.getByLabelText(/Date of Birth/i)).toBeTruthy();
  });

  it('renders AgeVerificationCard in RoomAccessDenied only for AGE_CLASSIFICATION_REQUIRED and retries join on 18+ verification', async () => {
    const classifySpy = vi
      .spyOn(api, 'classifyAccountAge')
      .mockResolvedValueOnce({
        success: true,
        message: 'Age classification completed. Your account is now eligible.',
        user: { ...mockAuthUser, ageBand: 'AGE_18_PLUS', consentStatus: 'NOT_REQUIRED' },
      });

    const onRetryJoin = vi.fn();
    render(
      <RoomAccessDenied
        slug="movie-night"
        code="AGE_CLASSIFICATION_REQUIRED"
        title="Age Eligibility Verification Required"
        message="Age classification required: Please submit your date of birth."
        onRetryJoin={onRetryJoin}
      />
    );

    expect(screen.getByTestId('age-verification-card')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Enter Invitation Code/i })).toBeNull();

    fireEvent.change(screen.getByLabelText(/Date of Birth/i), {
      target: { value: '1997-03-10' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Verify Age Eligibility/i }));

    await waitFor(() => {
      expect(classifySpy).toHaveBeenCalledWith('1997-03-10', undefined);
      expect(mockRefreshUser).toHaveBeenCalledTimes(1);
      expect(onRetryJoin).toHaveBeenCalledTimes(1);
    });
  });

  it('does not render AgeVerificationCard in RoomAccessDenied for unrelated denial reasons or verified users', () => {
    mockAuthUser = {
      ...mockAuthUser,
      ageBand: 'AGE_18_PLUS',
      consentStatus: 'NOT_REQUIRED',
    };

    const { rerender } = render(
      <RoomAccessDenied
        slug="movie-night"
        code="INVITE_REQUIRED"
        title="Private Theater — Invitation Required"
        message="A valid invitation link is required."
      />
    );

    expect(screen.queryByTestId('age-verification-card')).toBeNull();
    expect(screen.getByRole('button', { name: /Enter Invitation Code/i })).toBeTruthy();

    rerender(
      <RoomAccessDenied
        slug="movie-night"
        code="ROOM_CLOSED"
        title="Theater Room Closed"
        message="This watch room has been closed by the host."
      />
    );

    expect(screen.queryByTestId('age-verification-card')).toBeNull();
  });
});
