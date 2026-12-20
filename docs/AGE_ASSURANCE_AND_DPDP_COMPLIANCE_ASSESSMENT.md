# SYNCTHEATER — Age Assurance & Indian DPDP Act Compliance Assessment (Phase A)

**Assessment Date:** December 12, 2026  
**Intended Minimum Age:** 16 years  
**Initial Operating Jurisdiction:** India  
**Operator:** Individual developer (`debnathswagata2005@gmail.com`)  
**Phase Status:** Phase A Assessment Only (no code, schema, OAuth, or Privacy Policy changes made)

---

## 1. Executive Summary

SYNCTHEATER intends to operate from India with a minimum user age of **16 years**. Under India's **Digital Personal Data Protection (DPDP) Act, 2023** (Section 2(f)), however, **any individual under 18 years of age is legally classified as a "child"**. Selecting a 16+ minimum age therefore does **not** exclude users aged 16–17 from child-data protection obligations.

Under **Rule 1(4) of the DPDP Rules, 2025 (G.S.R. 846(E))**, published on **November 13, 2025**, **Section 9 of the Act** (verifiable parental/guardian consent and bans on tracking, behavioural monitoring, and targeted advertising for children) and **Rules 10–12** are scheduled to commence **18 months after publication — on May 13, 2027**. As of **December 12, 2026**, Section 9 and Rules 10–11 are **notified and scheduled to commence** (~5 months remaining), not yet operative today.

Currently, SYNCTHEATER has **no age gate, no date-of-birth/age-eligibility validation, no minor/guardian consent model, and no self-service account deletion**. Implementing a backend-enforced 16+ eligibility check and an age-assurance/guardian-consent architecture before **May 13, 2027** (or restricting registration to 18+ if verifiable parental consent cannot be supported by an individual developer) is essential to avoid a statutory compliance failure carrying penalties up to ₹200 crore.

---

## 2. Applicable Legal Framework

| Provision / Rule | Authority / Source | Publication Date | Commencement Date | Operative on 2026-12-12? | Applies to SYNCTHEATER? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DPDP Act, 2023 (No. 22 of 2023)** — Section 2(f) ("child" = under 18 years) | Official Gazette of India / [MeitY](https://www.meity.gov.in) | Aug 11, 2023 | Tied to Section 9 commencement | **Scheduled** | **Yes** — Individual developers processing digital personal data in India are Data Fiduciaries (no blanket individual-developer exemption for public online services). |
| **DPDP Act, 2023** — Section 9(1) (Verifiable parental/guardian consent before processing child's data) | Official Gazette / MeitY | Aug 11, 2023 | **May 13, 2027** (per Rule 1(4), G.S.R. 846(E)) | **No** (scheduled) | **Yes, for users aged 16–17** once operative on May 13, 2027. |
| **DPDP Act, 2023** — Section 9(2) & 9(3) (No detrimental processing; no tracking, behavioural monitoring, or targeted ads) | Official Gazette / MeitY | Aug 11, 2023 | **May 13, 2027** | **No** (scheduled) | **Yes** — SYNCTHEATER currently runs no ads or behavioural analytics, but watch-history/attendance tracking for 16–17 users requires legal review. |
| **DPDP Rules, 2025 (G.S.R. 846(E) & Corrigendum G.S.R. 892(E))** — Rule 10 (Verifiable consent for children) | MeitY / Official Gazette | Nov 13, 2025 | **May 13, 2027** | **No** (scheduled) | **Yes** — Self-declared checkboxes or unverified DOB inputs do **not** satisfy Rule 10 due diligence. |
| **DPDP Rules, 2025** — Rule 11 (Verifiable consent for persons with disabilities with lawful guardian) | MeitY / Official Gazette | Nov 13, 2025 | **May 13, 2027** | **No** (scheduled) | Applies if a user has a court/statutory-appointed lawful guardian. |
| **Section 9(4) / Schedule IV Exemptions** (Verifiably safe / notified entities) | MeitY / Central Government | Nov 13, 2025 | **May 13, 2027** | **No** | **Not currently eligible** — Applies only to specifically notified classes/purposes (e.g., clinical/educational/govt-notified safe platforms). |

---

## 3. Commencement Timeline

- **August 11, 2023:** DPDP Act, 2023 enacted and published in the Official Gazette.
- **November 13, 2025:** MeitY notified the DPDP Rules, 2025 (**G.S.R. 846(E)**).
- **December 12, 2026 (Current Date):** Transitional period active. Voluntary age-assurance & 16+ enforcement can be deployed immediately; Section 9 + Rules 10–12 are not yet in force.
- **May 13, 2027:** **Mandatory commencement** of Section 9 and Rules 10–12 (18 months post-publication). By this date, **any** 16–17 user's personal data processed by SYNCTHEATER requires **Rule 10 verifiable parental/guardian consent** unless SYNCTHEATER restricts eligibility to 18+ or qualifies for an official government notification.

---

## 4. Current Implementation Assessment

| Area | Current State in Codebase | Gap for 16+ & DPDP Readiness |
| :--- | :--- | :--- |
| **Registration (`POST /api/auth/register`)** | [auth.controller.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/modules/auth/auth.controller.ts#L10-L56) validates only `email`, `username`, `password`. [register/page.tsx](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/frontend/src/app/register/page.tsx) has no DOB or age input. | Zero age eligibility enforcement; users under 16 and users 16–17 register identically. |
| **Authentication & JWT** | [auth.service.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/modules/auth/auth.service.ts) sets `emailVerified: true` immediately and issues a 7-day JWT with `{ userId, email, username, role }`. | No `ageStatus` / `consentStatus` claim or account-activation hold for pending guardian consent. |
| **Google Drive OAuth** | [drive.oauth.controller.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/modules/video/drive.oauth.controller.ts) allows any authenticated user to connect Drive (`drive.file` scope). | No separate guard or consent check before a minor (16–17) connects external Google Drive OAuth. |
| **Rooms, Chat, History & LiveKit** | `room_sessions` & `participant_attendance` record join/leave intervals and duration; `chat_messages` persists chat; LiveKit issues voice/video tokens. | Under DPDP Section 9(3), persistent attendance/duration tracking for 16–17 users must be reviewed against "behavioural monitoring / tracking" restrictions. |
| **Privacy Controls** | Public `/privacy-policy` implemented; Drive disconnect revokes & deletes tokens; **no** self-service account deletion or consent-withdrawal endpoint. | Needs consent withdrawal / account deactivation or deletion path for guardians & users. |

---

## 5. Evaluation of Age-Assurance Approaches

| Approach | Complexity | Privacy Impact | Cost | Legal Suitability (India) | Recommendation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Frontend-only 16+ checkbox** | Very Low | Minimal | Free | **Insufficient** (easily bypassed via API; fails Rule 10 for 16–17). | **Reject** |
| **2. Backend-enforced DOB / Age-Band + 16+ gate** | Low | Low (store `age_band` / `is_minor`, not raw DOB if minimized) | Free | **Suitable for Phase B immediate 16+ enforcement**, but does **not** satisfy Rule 10 verifiable parental consent for 16–17 once May 13, 2027 arrives. | **Adopt as Step 1** |
| **3. Guardian Email + Signed Consent Token (Pending Hold)** | Medium | Low–Medium | Free (existing SMTP) | Useful transitional safeguard, **but** email-only confirmation alone may not prove adult identity under Rule 10 without an identity-verified token. | **Adopt as Transitional / Pending-Consent Gate** |
| **4. Authorized Virtual Token (e.g., DigiLocker / Setu / Entity Token)** | High | Low if tokenized (zero Aadhaar storage) | Paid / Onboarding required | **Meets Rule 10(1)** verifiable adult/parent identity standard for 16–17 after May 13, 2027. | **Required before May 13, 2027 if 16–17 remain allowed** |
| **5. Direct Aadhaar / Govt ID upload** | High | **Severe** (high breach & statutory risk) | Medium | Unnecessary and dangerous for an individual developer. | **Reject** |

**Least-Intrusive Recommended Architecture:**
Do **not** collect Aadhaar numbers or identity document scans. Enforce **server-side age eligibility (`>= 16`)** at registration (`POST /api/auth/register`), store only minimal eligibility/consent status (`age_verified_band`: `'16_17' | '18_PLUS'`, avoiding raw DOB retention if not needed, or storing `birth_year`/`birth_month` only if transition-to-18 calculation is needed), place `16_17` accounts in a `PENDING_GUARDIAN_CONSENT` or restricted state until guardian consent is recorded, and integrate an authorized virtual-token verifier (e.g., DigiLocker) before **May 13, 2027** if 16–17 accounts remain permitted.

---

## 6. Special Assessment: Users Aged 16–17

- **Can they register under a 16+ policy?** Technically yes if implemented, **but legally** they are "children" under DPDP Act Section 2(f).
- **When is verifiable parental consent mandatory?** **May 13, 2027** (Rule 1(4), DPDP Rules 2025).
- **Separate consent for Google Drive OAuth?** Recommended and safest: either block Google Drive OAuth for `16_17` accounts without verified guardian consent, or require explicit guardian scope approval before connecting Drive.
- **Consent withdrawal & existing accounts:** If a guardian withdraws consent, the minor's account must be immediately suspended/deactivated, active JWT sessions invalidated (or rejected on `authenticate` / Socket.IO handshake), Google Drive tokens revoked & deleted, and personal data queued for deletion/anonymization.
- **Rooms, chat, watch history & LiveKit:** `participant_attendance` duration tracking and `room_events` for 16–17 users should be evaluated with counsel under Section 9(3) ("tracking or behavioural monitoring").

---

## 7. Technical Architecture & 8. Data Minimization Recommendations

Detailed in [AGE_ASSURANCE_IMPLEMENTATION_PLAN.md](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/docs/AGE_ASSURANCE_IMPLEMENTATION_PLAN.md). Key minimization rules:
- Validate DOB on the backend in `registerSchema` (`POST /api/auth/register`), compute age server-side, **discard raw full DOB** after deriving `ageBand` (`UNDER_16` rejected `403`, `16_17`, `18_PLUS`) + `birthYearMonth` (optional, only to auto-graduate 17-year-olds to 18 without storing exact day).
- Never store Aadhaar, PAN, passport, or ID images.
- Store only a hashed/minimal guardian consent token and timestamp (`guardian_consent_records`).

---

## 9. Implementation Risks

- **Circumvention:** Users aged `< 16` or `16–17` could falsely declare `18+` if only self-declaration is used (inherent limitation until Rule 10 virtual-token verification is integrated).
- **Email-only guardian consent:** A 16-year-old could enter a secondary email they control; this must be transparently documented as a transitional control, **not** claimed as full Rule 10 verifiable consent.
- **Existing accounts:** Pre-existing users in PostgreSQL have no `age_band`; migration must preserve existing accounts (`UNKNOWN` / grandfathered or prompt-on-login) without breaking existing users.

---

## 10. Questions Requiring Qualified Indian Privacy Legal Counsel

1. Does `participant_attendance` (recording join/leave times and watch duration for personal watch history) constitute prohibited "tracking or behavioural monitoring of children" under **Section 9(3)** for users aged 16–17?
2. For an individually operated non-commercial/freemium watch-party app, what is the minimum acceptable **Rule 10** verification method by May 13, 2027 (DigiLocker virtual token vs. other authorized entity), or is raising the minimum age to **18+** the only practical option for an individual developer?
3. Does **Google Drive OAuth (`drive.file`)** + backend media proxying require a separate, explicit verifiable parental consent step under Section 9(1) distinct from account registration?
4. Do existing un-aged accounts created before May 13, 2027 require retroactive age gating and parental consent on/after May 13, 2027?

---

## 11. Recommended Implementation Plan

See [AGE_ASSURANCE_IMPLEMENTATION_PLAN.md](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/docs/AGE_ASSURANCE_IMPLEMENTATION_PLAN.md).

## 12. Publication Blockers

1. **Pre-May 13, 2027 (Immediate Launch):** No backend 16+ age gate exists yet (Phase B Step 1 resolves this).
2. **On/After May 13, 2027 (Statutory Blocker):** Allowing 16–17 users without **Rule 10 verifiable parental consent** (e.g., DigiLocker/authorized virtual token) will violate **Section 9(1) of the DPDP Act, 2023** once it commences on May 13, 2027.
