import type { Metadata } from 'next';
import Link from 'next/link';
import { Navbar } from '../../components/Navbar';
import { IrisEmblem } from '../../components/brand/Logo';

export const metadata: Metadata = {
  title: 'Privacy Policy — SYNCTHEATER',
  description:
    'Official Privacy Policy for SYNCTHEATER explaining account data, private rooms, Google Drive OAuth, real-time media synchronization, and user privacy controls.',
};

const POLICY_SECTIONS = [
  { id: 'introduction', title: '1. Introduction' },
  { id: 'scope', title: '2. Scope of This Policy' },
  { id: 'information-collected', title: '3. Information We Collect' },
  { id: 'automatic-collection', title: '4. Information Collected Automatically' },
  { id: 'how-we-use', title: '5. How We Use Information' },
  { id: 'registration-auth', title: '6. Account Registration and Authentication' },
  { id: 'google-drive', title: '7. Google Account and Google Drive Integration' },
  { id: 'media-processing', title: '8. Video, Audio, and Media Processing' },
  { id: 'rooms-communications', title: '9. Private Rooms, Invitations, and Communications' },
  { id: 'cookies-storage', title: '10. Cookies and Similar Technologies' },
  { id: 'third-party-services', title: '11. Third-Party Services' },
  { id: 'storage-security', title: '12. Data Storage and Security' },
  { id: 'data-retention', title: '13. Data Retention' },
  { id: 'account-deletion', title: '14. Account and Data Deletion' },
  { id: 'privacy-rights', title: '15. User Privacy Rights' },
  { id: 'childrens-privacy', title: '16. Children\u2019s Privacy' },
  { id: 'international-transfers', title: '17. International Data Transfers' },
  { id: 'policy-changes', title: '18. Changes to This Privacy Policy' },
  { id: 'contact', title: '19. Contact Information' },
] as const;

export default function PrivacyPolicyPage() {
  return (
    <div className="min-h-screen flex flex-col bg-[#090909] text-[#FFFFFF]">
      <Navbar />

      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-10 sm:py-14">
        <header className="border-b border-[#353535] pb-8 mb-10">
          <p className="text-xs font-bold uppercase tracking-widest text-[#D6B56D] mb-3">
            Legal &amp; Privacy Documentation
          </p>
          <h1 className="text-3xl sm:text-4xl font-extrabold tracking-tight text-[#FFFFFF]">
            SYNCTHEATER Privacy Policy
          </h1>
          <div className="mt-4 flex flex-wrap gap-x-6 gap-y-2 text-xs sm:text-sm text-[#B9B9B9]">
            <span>
              <strong className="text-[#FFFFFF]">Effective Date:</strong> December 12, 2026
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
                https://synctheater-frontend.vercel.app/privacy-policy
              </span>
            </span>
          </div>
        </header>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-start">
          <aside className="lg:col-span-4 lg:sticky lg:top-24 bg-[#141414] border border-[#353535] rounded-2xl p-5">
            <h2 className="text-xs font-bold uppercase tracking-wider text-[#D6B56D] mb-3">
              Contents
            </h2>
            <nav aria-label="Privacy Policy sections">
              <ol className="space-y-1.5 text-xs sm:text-sm text-[#B9B9B9]">
                {POLICY_SECTIONS.map((section) => (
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
            <section id="introduction" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">1. Introduction</h2>
              <p>
                SYNCTHEATER (&ldquo;SYNCTHEATER&rdquo;, &ldquo;we&rdquo;, &ldquo;our&rdquo;, or
                &ldquo;us&rdquo;) is operated by an{' '}
                <strong className="text-[#FFFFFF]">individual developer</strong> based in{' '}
                <strong className="text-[#FFFFFF]">India</strong>. SYNCTHEATER provides private,
                invite-only synchronized watch-party rooms with real-time playback coordination,
                text chat, and optional voice and video channels.
              </p>
              <p>
                This Privacy Policy describes what information SYNCTHEATER collects, how we use and
                protect it, how optional Google Drive authorization works, and how you can manage
                or request deletion of your data.
              </p>
            </section>

            <section id="scope" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                2. Scope of This Policy
              </h2>
              <p>
                This Privacy Policy applies to the SYNCTHEATER web application hosted at{' '}
                <span className="font-mono text-xs sm:text-sm text-[#D6B56D]">
                  https://synctheater-frontend.vercel.app
                </span>
                , its companion backend REST and Socket.IO services, and related account, room,
                and optional Google Drive features.
              </p>
              <p>
                It does not govern external video platforms (such as YouTube or direct media hosts)
                or third-party infrastructure providers, which operate under their own privacy
                policies.
              </p>
            </section>

            <section id="information-collected" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                3. Information We Collect
              </h2>
              <ul className="list-disc pl-5 space-y-2">
                <li>
                  <strong className="text-[#FFFFFF]">Account, Age-Eligibility &amp; Authentication Data:</strong>{' '}
                  Email address, username, bcrypt-hashed password, server-derived age band (
                  <span className="font-mono">AGE_16_17</span> or{' '}
                  <span className="font-mono">AGE_18_PLUS</span>; raw date of birth is used only at
                  registration for classification and is not persisted), consent status, account role,
                  email verification status, and time-limited SHA-256-hashed password-reset and
                  guardian confirmation/withdrawal tokens (plus SHA-256-hashed guardian email and
                  consent audit timestamps for 16–17 registrations).
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">Profile &amp; Theater Preferences:</strong>{' '}
                  Optional avatar URL, bio, UI theme, accent color, theater ambience setting, and
                  audio volume preference.
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">Room, Invitation &amp; Playback Data:</strong>{' '}
                  Private room names, slugs, descriptions, optional room passkey hashes, capacity
                  limits, participant roles, cryptographic invitation tokens and usage counters,
                  selected video provider/URL/ID metadata, and playback synchronization state.
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">Communications &amp; Watch History:</strong>{' '}
                  In-room chat messages, system notifications, room event logs, session timestamps,
                  participant join/leave attendance intervals, and host-transfer audit records.
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">Google Drive OAuth Credentials (Optional):</strong>{' '}
                  If you choose to connect Google Drive, we store your AES-256-GCM-encrypted OAuth
                  access token, refresh token (when issued), token expiration timestamp, granted
                  scope, and short-lived PKCE verification state.
                </li>
              </ul>
            </section>

            <section id="automatic-collection" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                4. Information Collected Automatically
              </h2>
              <p>
                When you interact with our API, WebSocket gateway, or streaming endpoints, the
                backend automatically processes technical request metadata necessary for security and
                availability:
              </p>
              <ul className="list-disc pl-5 space-y-2">
                <li>
                  <strong className="text-[#FFFFFF]">Rate-Limiting &amp; Concurrency Counters:</strong>{' '}
                  IP-derived, user-ID, and route-bucket counters used to enforce authentication,
                  password-reset, OAuth, and Drive streaming rate and concurrency limits.
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">Operational Diagnostics:</strong> Socket
                  connection identifiers, masked email identifiers, room slugs, authorization
                  outcomes, and sanitized upstream HTTP/stream error codes. Passwords, JWTs, OAuth
                  tokens, and media playback tokens are never logged.
                </li>
              </ul>
            </section>

            <section id="how-we-use" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                5. How We Use Information
              </h2>
              <ul className="list-disc pl-5 space-y-2">
                <li>Authenticate users, issue JSON Web Tokens (JWTs), and process password resets.</li>
                <li>Enforce private-room membership, invitation validity, and host/moderator permissions.</li>
                <li>Synchronize video playback state, chat messages, and watch-party history.</li>
                <li>Enable optional host-authorized Google Drive video selection and streaming.</li>
                <li>Issue room-scoped access tokens for optional LiveKit voice/video channels.</li>
                <li>Detect and prevent abuse via rate limiting and concurrent-stream guards.</li>
              </ul>
            </section>

            <section id="registration-auth" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                6. Account Registration and Authentication
              </h2>
              <p>
                Passwords are salted and hashed with <span className="font-mono">bcryptjs</span>{' '}
                before storage; plaintext passwords are never stored. Authenticated requests use
                signed Bearer JWTs. If you request a password reset, SYNCTHEATER stores a SHA-256
                hash of the reset token with an expiration timestamp and dispatches reset
                instructions through our configured SMTP email service.
              </p>
            </section>

            <section id="google-drive" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                7. Google Account and Google Drive Integration
              </h2>
              <p>
                Connecting Google Drive is completely optional and is used only when a room host
                wants to select and play a video stored in their Google Drive.
              </p>
              <ul className="list-disc pl-5 space-y-2">
                <li>
                  <strong className="text-[#FFFFFF]">Authorization &amp; Scope:</strong>{' '}
                  SYNCTHEATER uses OAuth 2.0 with PKCE (<span className="font-mono">S256</span>)
                  and requests the least-privilege{' '}
                  <span className="font-mono text-xs sm:text-sm text-[#D6B56D]">
                    https://www.googleapis.com/auth/drive.file
                  </span>{' '}
                  scope, granting access only to files you explicitly select through Google Picker.
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">Encrypted Storage:</strong> Your Google OAuth
                  access token, refresh token, and transient PKCE verifier are encrypted at rest
                  with AES-256-GCM before being saved in PostgreSQL.
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">Authorized Media Streaming:</strong> When a
                  host loads a selected Drive video in a room, the backend verifies file metadata
                  and issues short-lived, room-and-file-scoped HMAC-signed{' '}
                  <span className="font-mono">?mt=</span> media tokens to authorized room
                  participants. The backend proxies authorized HTTP Byte-Range video streams from
                  the Google Drive API to room participants so the host&rsquo;s Google OAuth tokens
                  are never exposed to other users. SYNCTHEATER does not permanently store or
                  transcode your Drive video files.
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">Revocation:</strong> You can disconnect Google
                  Drive at any time in <strong>Settings</strong>, which sends a revocation request
                  to Google and deletes your stored OAuth token record from SYNCTHEATER&rsquo;s
                  database. You may also revoke access from your Google Account permissions page.
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">Google API Limited Use Disclosure:</strong>{' '}
                  SYNCTHEATER&rsquo;s use of information received from Google APIs is limited to
                  providing the user-facing Google Drive video selection and authorized room
                  playback features described above. SYNCTHEATER does not sell Google user data,
                  does not use it for advertising, does not allow unrelated human access, and does
                  not use it to train generalized AI or machine-learning models, in accordance with
                  the Google API Services User Data Policy (including Limited Use requirements).
                </li>
              </ul>
            </section>

            <section id="media-processing" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                8. Video, Audio, and Media Processing
              </h2>
              <p>
                For YouTube, direct MP4/WebM, and HLS (<span className="font-mono">.m3u8</span>)
                sources, each participant&rsquo;s browser fetches media directly from the external
                provider while SYNCTHEATER exchanges only playback control timestamps and state. For
                native Google Drive playback, the backend proxies Byte-Range streams from Google
                Drive as described in Section 7.
              </p>
              <p>
                When you join an optional voice or video channel, SYNCTHEATER generates a signed
                LiveKit access token containing your user ID and username. Real-time audio and video
                are routed through LiveKit using standard WebRTC transport encryption (DTLS/SRTP);
                SYNCTHEATER does not record or store voice or video streams.
              </p>
            </section>

            <section id="rooms-communications" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                9. Private Rooms, Invitations, and Communications
              </h2>
              <p>
                All SYNCTHEATER rooms are private by default and require a valid invitation token
                (and optional room passkey if enabled) verified by the backend. When you join a
                room, your username, optional avatar URL, online presence, chat messages, reactions,
                playback actions, and emergency-pause triggers are visible to other authorized
                participants in that room. Your email address, password hash, JWT, and Google Drive
                tokens are never shared with other participants.
              </p>
            </section>

            <section id="cookies-storage" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                10. Cookies and Similar Technologies
              </h2>
              <p>
                SYNCTHEATER&rsquo;s own backend and frontend do not set first-party HTTP cookies.
                Instead, the frontend uses browser <span className="font-mono">localStorage</span>{' '}
                (<span className="font-mono">synctheater_token</span> and{' '}
                <span className="font-mono">synctheater_user</span>) to persist your signed-in
                session, and temporary <span className="font-mono">sessionStorage</span>{' '}
                (<span className="font-mono">room_closed_notification</span>) to display room
                closure notices across redirects.
              </p>
              <p>
                Embedded third-party players (such as YouTube IFrame Player, Google Picker, and
                Google Drive preview iframes) may set or access their own cookies or browser storage
                under Google&rsquo;s policies.
              </p>
            </section>

            <section id="third-party-services" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                11. Third-Party Services
              </h2>
              <ul className="list-disc pl-5 space-y-2">
                <li>
                  <strong className="text-[#FFFFFF]">Vercel:</strong> Hosts the Next.js frontend.
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">Railway &amp; Railway PostgreSQL:</strong>{' '}
                  Hosts the backend API/WebSocket server and managed PostgreSQL database.
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">Google (OAuth, Drive API, Picker, YouTube):</strong>{' '}
                  Provides optional Drive authentication, file selection, media streaming, and
                  YouTube playback.
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">LiveKit:</strong> Provides real-time WebRTC
                  audio/video SFU routing.
                </li>
                <li>
                  <strong className="text-[#FFFFFF]">SMTP Email Provider:</strong> Delivers
                  transactional password-reset emails.
                </li>
              </ul>
            </section>

            <section id="storage-security" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                12. Data Storage and Security
              </h2>
              <p>
                Operational data is stored in PostgreSQL with TLS-enabled connections in production.
                Security controls implemented in the codebase include bcrypt password hashing,
                signed JWT authentication, AES-256-GCM encryption at rest for Google Drive OAuth
                tokens and PKCE verifiers, strict CORS origin validation, HTTPS enforcement in
                production configuration checks, cryptographic invitation tokens, and distributed
                rate/concurrency limits. No internet service can guarantee absolute security, and
                SYNCTHEATER does not claim formal third-party security certifications.
              </p>
            </section>

            <section id="data-retention" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">13. Data Retention</h2>
              <p>
                Account records, room metadata, chat messages, and watch-party session/attendance
                history are retained until deleted or updated by an administrator or upon verified
                deletion request. Operational room deletion removes active room records and
                invitations, while historical watch-party session and attendance records (
                <span className="font-mono">room_sessions</span>,{' '}
                <span className="font-mono">participant_attendance</span>,{' '}
                <span className="font-mono">host_transfer_history</span>) are retained to preserve
                watch history. Transient Google Drive OAuth PKCE transactions expire automatically
                after 10 minutes, and Google Drive OAuth tokens are deleted immediately upon
                disconnection.
              </p>
            </section>

            <section id="account-deletion" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                14. Account and Data Deletion
              </h2>
              <p>
                You can delete your stored Google Drive OAuth tokens directly from{' '}
                <strong>Settings</strong>, and room owners can delete active rooms they own.
                Self-service account deletion is not currently available through the application UI;
                to request deletion of your account and associated personal data, please contact us
                at{' '}
                <a
                  href="mailto:debnathswagata2005@gmail.com"
                  className="text-[#D6B56D] underline hover:text-[#FFFFFF] transition-colors"
                >
                  debnathswagata2005@gmail.com
                </a>{' '}
                from your registered email address.
              </p>
            </section>

            <section id="privacy-rights" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                15. User Privacy Rights
              </h2>
              <p>
                Depending on your location and applicable law (including applicable laws in{' '}
                <strong className="text-[#FFFFFF]">India</strong>), you may request access to,
                correction of, or deletion of your personal information, or withdraw consent for
                optional integrations such as Google Drive, by using in-app controls or contacting{' '}
                <a
                  href="mailto:debnathswagata2005@gmail.com"
                  className="text-[#D6B56D] underline hover:text-[#FFFFFF] transition-colors"
                >
                  debnathswagata2005@gmail.com
                </a>
                .
              </p>
            </section>

            <section id="childrens-privacy" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                16. Children&rsquo;s Privacy
              </h2>
              <p>
                SYNCTHEATER is intended for users aged <strong className="text-[#FFFFFF]">16 years and older</strong>,
                and registration requests below 16 are rejected by the backend. Under applicable
                Indian data-protection law (including Section 2(f) and Section 9 of the Digital
                Personal Data Protection Act, 2023, scheduled to commence May 13, 2027), individuals
                under 18 years of age are classified as children and processing their personal data
                requires verifiable parental or lawful guardian consent.
              </p>
              <p>
                Accounts classified as <span className="font-mono">AGE_16_17</span> are placed in{' '}
                <span className="font-mono">PENDING_GUARDIAN</span> status and remain restricted
                from private rooms, chat, voice/video channels, media streaming, and Google Drive
                authorization until qualifying adult-identity and guardian-relationship verification
                is completed. Clicking a guardian email link confirms email ownership only and does
                not activate a 16–17 account or constitute legally verified parental consent.
                Guardians may withdraw consent at any time using the withdrawal link provided in the
                guardian notice (which restricts access and revokes stored Google Drive tokens), or
                by contacting{' '}
                <a
                  href="mailto:debnathswagata2005@gmail.com"
                  className="text-[#D6B56D] underline hover:text-[#FFFFFF] transition-colors"
                >
                  debnathswagata2005@gmail.com
                </a>
                . SYNCTHEATER does not conduct behavioral tracking or targeted advertising.
              </p>
            </section>

            <section id="international-transfers" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                17. International Data Transfers
              </h2>
              <p>
                Because SYNCTHEATER uses cloud hosting and third-party services (including Vercel,
                Railway, Google, and LiveKit), your information may be processed in jurisdictions
                other than your country of residence.
              </p>
            </section>

            <section id="policy-changes" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                18. Changes to This Privacy Policy
              </h2>
              <p>
                We may update this Privacy Policy when SYNCTHEATER&rsquo;s features, data
                practices, or legal requirements change. Updates will be posted on this page with an
                updated effective date.
              </p>
            </section>

            <section id="contact" className="scroll-mt-24 space-y-3">
              <h2 className="text-xl sm:text-2xl font-bold text-[#FFFFFF]">
                19. Contact Information
              </h2>
              <div className="bg-[#141414] border border-[#353535] rounded-2xl p-5 space-y-2 text-sm">
                <p>
                  <strong className="text-[#FFFFFF]">Operator:</strong> Individual developer
                  (SYNCTHEATER)
                </p>
                <p>
                  <strong className="text-[#FFFFFF]">Privacy Email:</strong>{' '}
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
            <Link href="/privacy-policy" className="text-[#D6B56D] font-semibold">
              Privacy Policy
            </Link>
            <Link href="/terms-of-service" className="hover:text-[#D6B56D] transition-colors">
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
