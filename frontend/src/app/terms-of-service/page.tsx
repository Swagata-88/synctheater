import type { Metadata } from 'next';
import Link from 'next/link';
import { Navbar } from '../../components/Navbar';
import { IrisEmblem } from '../../components/brand/Logo';

export const metadata: Metadata = {
  title: 'Terms of Service — SYNCTHEATER',
  description:
    'Public Terms of Service for SYNCTHEATER covering eligibility, 16+ age & guardian-consent restrictions, private rooms, Google Drive integration, acceptable use, and limitations.',
};

const TERMS_SECTIONS = [
  { id: 'introduction-acceptance', title: '1. Introduction and Acceptance' },
  { id: 'eligibility-age', title: '2. Eligibility and Age Requirements' },
  { id: 'account-security', title: '3. Account Registration and Security' },
  { id: 'private-rooms-invitations', title: '4. Private Rooms and Invitations' },
  { id: 'conduct-acceptable-use', title: '5. User Conduct and Acceptable Use' },
  { id: 'ugc-copyright', title: '6. User-Generated Content and Copyright' },
  { id: 'google-drive-integration', title: '7. Google Drive Integration' },
  { id: 'third-party-services', title: '8. Third-Party Services' },
  { id: 'availability-limitations', title: '9. Service Availability and Technical Limitations' },
  { id: 'intellectual-property', title: '10. Intellectual Property' },
  { id: 'suspension-termination', title: '11. Suspension and Termination' },
  { id: 'privacy', title: '12. Privacy' },
  { id: 'disclaimers', title: '13. Disclaimers' },
  { id: 'limitation-of-liability', title: '14. Limitation of Liability' },
  { id: 'changes-to-terms', title: '15. Changes to These Terms' },
  { id: 'governing-law-disputes', title: '16. Governing Law and Disputes' },
  { id: 'contact', title: '17. Contact' },
] as const;

export default function TermsOfServicePage() {
  return (
    <div className="min-h-screen flex flex-col bg-[#090909] text-[#FFFFFF]">
      <Navbar />

      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-10 sm:py-14">
        <header className="border-b border-[#353535] pb-8 mb-10">
          <p className="text-xs font-bold uppercase tracking-widest text-[#D6B56D] mb-3">
            Legal Documentation
          </p>
          <h1 className="text-3xl sm:text-4xl font-extrabold tracking-tight text-[#FFFFFF]">
            SYNCTHEATER Terms of Service
          </h1>
          <div className="mt-4 flex flex-wrap gap-x-6 gap-y-2 text-xs sm:text-sm text-[#B9B9B9]">
            <span>
              <strong className="text-[#FFFFFF]">Effective Date:</strong> December 13, 2026
            </span>
            <span>
              <strong className="text-[#FFFFFF]">Operator:</strong> Individual developer (SYNCTHEATER)
            </span>
            <span>
              <strong className="text-[#FFFFFF]">Jurisdiction:</strong> India
            </span>
            <span>
              <strong className="text-[#FFFFFF]">Public URL:</strong>{' '}
              <span className="font-mono text-[#D6B56D]">
                https://synctheater-frontend.vercel.app/terms-of-service
              </span>
            </span>
          </div>
        </header>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-start">
          <aside className="lg:col-span-4 lg:sticky lg:top-24 bg-[#141414] border border-[#353535] rounded-2xl p-5">
            <h2 className="text-xs font-bold uppercase tracking-wider text-[#D6B56D] mb-3">
              Contents
            </h2>
            <nav aria-label="Terms of Service sections">
              <ol className="space-y-1.5 text-xs sm:text-sm text-[#B9B9B9]">
                {TERMS_SECTIONS.map((section) => (
                  <li key={section.id}>
                    <a
                      href={`#${section.id}`}
                      className="block py-1 hover:text-[#D6B56D] transition-colors"
                    >
                      {section.title}
                    </a>
                  </li>
                ))}
              </ol>
            </nav>
          </aside>

          <article className="lg:col-span-8 space-y-10 text-sm sm:text-base leading-relaxed text-[#D4D4D4]">
            <section id="introduction-acceptance" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                1. Introduction and Acceptance
              </h2>
              <p>
                SYNCTHEATER (&ldquo;SYNCTHEATER&rdquo;, &ldquo;we&rdquo;, &ldquo;our&rdquo;, or
                &ldquo;us&rdquo;) is a private, invite-only synchronized watch-party web
                application operated by an <strong className="text-[#FFFFFF]">individual developer</strong>{' '}
                in <strong className="text-[#FFFFFF]">India</strong>. It enables authorized users to
                coordinate video playback, participate in in-room text chat, and optionally use
                voice and video channels or authorized Google Drive media streams.
              </p>
              <p>
                By accessing or using SYNCTHEATER, you agree to be bound by these Terms of Service
                and our{' '}
                <Link
                  href="/privacy-policy"
                  className="text-[#D6B56D] underline hover:text-[#FFFFFF] transition-colors"
                >
                  Privacy Policy
                </Link>
                . If you do not agree to these Terms, you must stop using SYNCTHEATER immediately
                and discontinue accessing its services.
              </p>
            </section>

            <section id="eligibility-age" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                2. Eligibility and Age Requirements
              </h2>
              <p>
                SYNCTHEATER is intended only for individuals aged{' '}
                <strong className="text-[#FFFFFF]">16 years and older</strong>. Registration
                attempts by individuals under 16 are rejected by the backend.
              </p>
              <p>
                Accounts classified as aged <strong className="text-[#FFFFFF]">16–17</strong> (
                <span className="font-mono">AGE_16_17</span>) are placed in{' '}
                <span className="font-mono">PENDING_GUARDIAN</span> status and remain restricted
                from private rooms, chat, voice/video channels, media streaming, and Google Drive
                authorization until a legally qualifying guardian verification process is completed.
              </p>
              <p>
                <strong className="text-[#FFFFFF]">Important Notice:</strong> Guardian email
                confirmation alone confirms only email-address ownership and does{' '}
                <strong className="text-[#FFFFFF]">not</strong> constitute legally verified
                parental consent or activate a 16–17 account. SYNCTHEATER does not promise
                unrestricted access to users under 18 before a qualifying verification mechanism is
                operational. Under applicable Indian contract law, binding contractual capacity
                requires majority (18 years). You must not misrepresent your date of birth or
                attempt to bypass age or consent restrictions.
              </p>
            </section>

            <section id="account-security" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                3. Account Registration and Security
              </h2>
              <ul className="list-disc pl-5 space-y-2">
                <li>
                  You must provide accurate registration information, including a valid email
                  address, username, and date of birth for age-band classification.
                </li>
                <li>
                  You are responsible for safeguarding your password, authentication tokens, and any
                  device or browser session used to access SYNCTHEATER.
                </li>
                <li>
                  You must notify us promptly at{' '}
                  <a
                    href="mailto:debnathswagata2005@gmail.com"
                    className="text-[#D6B56D] underline hover:text-[#FFFFFF] transition-colors"
                  >
                    debnathswagata2005@gmail.com
                  </a>{' '}
                  if you suspect unauthorized access to your account.
                </li>
                <li>
                  We may suspend or restrict account access where necessary to protect platform
                  security, enforce age or consent restrictions, or address suspected abuse.
                </li>
              </ul>
            </section>

            <section id="private-rooms-invitations" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                4. Private Rooms and Invitations
              </h2>
              <ul className="list-disc pl-5 space-y-2">
                <li>
                  All SYNCTHEATER rooms are private by default and are not publicly listed. Room
                  creators (&ldquo;Owners&rdquo;) and designated Moderators manage room settings,
                  video sources, playback controls, optional room passkeys, and invitation links.
                </li>
                <li>
                  Access requires room ownership, existing membership, or a valid, unrevoked,
                  unexpired invitation token within its usage and capacity limits.
                </li>
                <li>
                  Owners and Moderators are responsible for whom they invite and for moderating
                  their rooms, including revoking invitations or removing participants when needed.
                </li>
                <li>
                  You must not attempt to access private rooms without authorization, share
                  invitation links contrary to a host&rsquo;s expectations, or bypass room
                  membership checks. While SYNCTHEATER enforces server-side room authorization, we
                  cannot guarantee absolute confidentiality over content shared among room
                  participants.
                </li>
              </ul>
            </section>

            <section id="conduct-acceptable-use" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                5. User Conduct and Acceptable Use
              </h2>
              <p>When using SYNCTHEATER, you agree not to:</p>
              <ul className="list-disc pl-5 space-y-2">
                <li>
                  Engage in harassment, threats, hate speech, defamation, or abusive behavior toward
                  other participants.
                </li>
                <li>Use the service for any unlawful purpose or to promote illegal activities.</li>
                <li>
                  Attempt unauthorized access to accounts, private rooms, backend APIs, or hosting
                  infrastructure, or probe/exploit security vulnerabilities.
                </li>
                <li>
                  Distribute malware, phishing links, or harmful code through chat, profile fields,
                  or media URLs.
                </li>
                <li>
                  Send spam, flood chat or Socket.IO events, or intentionally disrupt room
                  synchronization or rate limits.
                </li>
                <li>
                  Circumvent age-eligibility checks, <span className="font-mono">PENDING_GUARDIAN</span>{' '}
                  restrictions, invitation limits, or room-access controls.
                </li>
              </ul>
            </section>

            <section id="ugc-copyright" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                6. User-Generated Content and Copyright
              </h2>
              <p>
                You retain responsibility for all chat messages, profile details, video links, and
                Google Drive files you share, transmit, or play through SYNCTHEATER. You represent
                that you hold the necessary rights, licenses, or permissions to share or stream such
                content in your private room.
              </p>
              <p>
                SYNCTHEATER does not claim ownership of your personal media or user-generated
                content, nor does SYNCTHEATER grant you any ownership or license over third-party
                videos or streams. You must not use SYNCTHEATER to facilitate copyright infringement.
              </p>
              <p>
                To report alleged copyright infringement or request removal of unauthorized links or
                content, please contact{' '}
                <a
                  href="mailto:debnathswagata2005@gmail.com"
                  className="text-[#D6B56D] underline hover:text-[#FFFFFF] transition-colors"
                >
                  debnathswagata2005@gmail.com
                </a>{' '}
                with sufficient details identifying the work and the room or content in question.
              </p>
            </section>

            <section id="google-drive-integration" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                7. Google Drive Integration
              </h2>
              <p>
                Google Drive integration is optional. If you choose to connect your Google Drive
                account, authorization is handled through Google&rsquo;s OAuth 2.0 flow using the{' '}
                <span className="font-mono">https://www.googleapis.com/auth/drive.file</span> scope,
                which limits access to files you explicitly select via Google Picker rather than all
                files in your Google Drive.
              </p>
              <p>
                File access and playback remain subject to Google&rsquo;s permissions, quotas, and
                applicable Google terms of service. Connecting Google Drive does not transfer
                ownership of your files to SYNCTHEATER, and you remain responsible for your files and
                sharing permissions. You may disconnect Google Drive at any time in{' '}
                <strong>Settings</strong> (or via your Google Account permissions), which revokes
                and deletes stored authorization tokens in SYNCTHEATER.
              </p>
            </section>

            <section id="third-party-services" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                8. Third-Party Services
              </h2>
              <p>
                SYNCTHEATER relies on external services and providers that we do not own or control,
                including Google (OAuth 2.0, Google Picker API, Google Drive API, and YouTube
                IFrame Player), LiveKit (WebRTC voice/video rooms), external direct/HLS media
                hosts, and cloud hosting providers (such as Vercel and Railway).
              </p>
              <p>
                These third-party services operate under their own terms and privacy policies, and
                their availability, features, or API rules may change without notice. SYNCTHEATER
                is not responsible for the content, uptime, or practices of external providers.
              </p>
            </section>

            <section id="availability-limitations" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                9. Service Availability and Technical Limitations
              </h2>
              <p>
                SYNCTHEATER is provided as a free-of-charge project without guaranteed uptime.
                Interruptions may occur due to maintenance, server restarts, hosting outages, or
                third-party API limits.
              </p>
              <p>
                Playback quality, audio/video decoding, and synchronization depend on your browser,
                device capabilities, supported media codecs, network conditions, and external
                provider behavior. Some files (for example, raw media using audio codecs not
                supported natively by your browser) may require using an alternative playback mode
                or preview.
              </p>
            </section>

            <section id="intellectual-property" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                10. Intellectual Property
              </h2>
              <p>
                SYNCTHEATER&rsquo;s original software, user interface design, branding, logos, and
                documentation belong to the developer (or respective open-source licensors where
                applicable) and are distinct from user-submitted content and third-party media. You
                may not copy, redistribute, or misrepresent SYNCTHEATER&rsquo;s branding or
                proprietary assets except as permitted by law or applicable license terms.
              </p>
            </section>

            <section id="suspension-termination" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                11. Suspension and Termination
              </h2>
              <p>
                We may suspend, restrict, or terminate access to your account or specific rooms if
                reasonably necessary due to:
              </p>
              <ul className="list-disc pl-5 space-y-2">
                <li>Violations of these Terms of Service or acceptable-use rules.</li>
                <li>Security threats, abuse, or unauthorized access attempts.</li>
                <li>Applicable legal, regulatory, or takedown requirements.</li>
                <li>
                  Age-eligibility restrictions (<span className="font-mono">PENDING_GUARDIAN</span>)
                  or guardian consent withdrawal (which restricts access and revokes stored Google
                  Drive tokens).
                </li>
              </ul>
              <p>
                You may stop using SYNCTHEATER at any time. Because self-service account deletion is
                not currently available in the application UI, requests for account deletion must be
                sent to{' '}
                <a
                  href="mailto:debnathswagata2005@gmail.com"
                  className="text-[#D6B56D] underline hover:text-[#FFFFFF] transition-colors"
                >
                  debnathswagata2005@gmail.com
                </a>{' '}
                from your registered email address, as described in our Privacy Policy.
              </p>
            </section>

            <section id="privacy" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">12. Privacy</h2>
              <p>
                Our collection, use, storage, and protection of personal data — including account
                data, age classification without raw date-of-birth retention, guardian-consent
                handling, Google Drive OAuth credentials, watch-party history, and deletion requests
                — are governed by our{' '}
                <Link
                  href="/privacy-policy"
                  className="text-[#D6B56D] underline hover:text-[#FFFFFF] transition-colors"
                >
                  Privacy Policy
                </Link>
                .
              </p>
            </section>

            <section id="disclaimers" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">13. Disclaimers</h2>
              <p>
                To the extent permitted by applicable law, SYNCTHEATER is provided on an
                &ldquo;as is&rdquo; and &ldquo;as available&rdquo; basis without warranties of
                uninterrupted availability, error-free synchronization, or compatibility with every
                third-party media source or browser codec. Nothing in these Terms excludes or limits
                any non-waivable statutory rights or protections applicable under Indian law.
              </p>
            </section>

            <section id="limitation-of-liability" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                14. Limitation of Liability
              </h2>
              <p>
                Subject to applicable Indian law, SYNCTHEATER and its individual developer shall not
                be liable for indirect, incidental, or consequential damages, loss of data, or
                interruptions caused by third-party services (such as Google, YouTube, LiveKit, or
                hosting providers), user-shared media, or network conditions. Nothing in these Terms
                limits liability where such limitation is prohibited by applicable law.
              </p>
            </section>

            <section id="changes-to-terms" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                15. Changes to These Terms
              </h2>
              <p>
                We may update these Terms of Service when SYNCTHEATER&rsquo;s features, legal
                requirements, or operational practices change. Material updates will be posted on
                this page with an updated effective date, and continued use of SYNCTHEATER after the
                revised effective date constitutes acceptance of the updated Terms.
              </p>
            </section>

            <section id="governing-law-disputes" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                16. Governing Law and Disputes
              </h2>
              <p>
                These Terms of Service are governed by the laws of{' '}
                <strong className="text-[#FFFFFF]">India</strong>, without regard to conflict-of-law
                principles. Any disputes arising out of or relating to SYNCTHEATER should first be
                raised in good faith by contacting{' '}
                <a
                  href="mailto:debnathswagata2005@gmail.com"
                  className="text-[#D6B56D] underline hover:text-[#FFFFFF] transition-colors"
                >
                  debnathswagata2005@gmail.com
                </a>
                , and are otherwise subject to competent courts in India as determined under
                applicable law.
              </p>
            </section>

            <section id="contact" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">17. Contact</h2>
              <div className="bg-[#141414] border border-[#353535] rounded-2xl p-5 space-y-2 text-sm">
                <p>
                  <strong className="text-[#FFFFFF]">Operator:</strong> Individual developer
                  (SYNCTHEATER)
                </p>
                <p>
                  <strong className="text-[#FFFFFF]">Support, Legal &amp; Grievance Email:</strong>{' '}
                  <a
                    href="mailto:debnathswagata2005@gmail.com"
                    className="text-[#D6B56D] underline hover:text-[#FFFFFF] transition-colors"
                  >
                    debnathswagata2005@gmail.com
                  </a>
                </p>
                <p>
                  <strong className="text-[#FFFFFF]">Operating Jurisdiction:</strong> India
                </p>
              </div>
            </section>
          </article>
        </div>
      </main>

      <footer className="mt-auto border-t border-[#353535] bg-[#090909] py-10 text-sm text-[#777777]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col md:flex-row items-center justify-between gap-6">
          <div className="flex items-center gap-3">
            <IrisEmblem size="sm" />
            <div>
              <p className="font-extrabold text-[#FFFFFF] tracking-wider text-sm">SYNCTHEATER</p>
              <p className="text-xs text-[#777777]">Watch Together. Anywhere.</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-6 text-xs text-[#B9B9B9]">
            <Link href="/" className="hover:text-[#D6B56D] transition-colors">
              Home
            </Link>
            <Link href="/dashboard" className="hover:text-[#D6B56D] transition-colors">
              Dashboard
            </Link>
            <Link href="/login" className="hover:text-[#D6B56D] transition-colors">
              Sign In
            </Link>
            <Link href="/privacy-policy" className="hover:text-[#D6B56D] transition-colors">
              Privacy Policy
            </Link>
            <Link href="/terms-of-service" className="text-[#D6B56D] font-semibold">
              Terms of Service
            </Link>
          </div>

          <p className="text-xs text-[#777777]">
            &copy; {new Date().getFullYear()} SYNCTHEATER. Private Synchronized Cinema Platform.
          </p>
        </div>
      </footer>
    </div>
  );
}
