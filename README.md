# Recovery Hub: International Parental Abduction Support Tool

**A "Mission Control" platform for left-behind parents navigating the crisis of International Parental Child Abduction (IPCA).**

> **⚠️ Status:** Active Development / Beta
> **⚠️ Disclaimer:** This tool uses Artificial Intelligence to organize information and draft communications. It is **not** a substitute for legal counsel.

---

## 🚀 GO LIVE MANUAL (Deployment Guide)

To take this app from code to a live website, follow these steps:

### 1. Firebase Setup (Backend)
1.  Go to the [Firebase Console](https://console.firebase.google.com).
2.  Create/Open project `recovery-hub-prod` (or create a new one).
3.  **Authentication:** Go to Build > Authentication. Click "Get Started".
    *   Enable **Google** Sign-in.
    *   Enable **Anonymous** Sign-in (Required for the Public Campaign Builder).
4.  **Database:** Go to Build > Firestore Database. Click "Create Database" (Production Mode).
    *   Go to the **Rules** tab in Firestore and paste this (allows users to read their own data):
    ```
    rules_version = '2';
    service cloud.firestore {
      match /databases/{database}/documents {
        match /users/{userId}/{document=**} {
          allow read, write: if request.auth != null && request.auth.uid == userId;
        }
        match /campaigns/{campaignId} {
          allow read: if true; // Campaign pages are intentionally public
          allow create: if request.auth != null
            && request.resource.data.ownerUid == request.auth.uid;
          allow update: if request.auth != null
            && resource.data.ownerUid == request.auth.uid
            && request.resource.data.ownerUid == request.auth.uid;
          allow delete: if request.auth != null
            && resource.data.ownerUid == request.auth.uid;
        }
      }
    }
    ```
5.  **Connect Code:**
    *   Go to Project Overview (Gear Icon) > Project Settings.
    *   Scroll to "Your apps" > Click the Web icon (</>). 
    *   Copy the `firebaseConfig` object (apiKey, authDomain, etc.).
    *   **IMPORTANT:** Open `index.tsx` in your code and replace the existing `const firebaseConfig = { ... }` with your new one.
6.  **Domains:** Go to Authentication > Settings > Authorized Domains. Add your production domain (e.g., `recovery-hub.vercel.app`).

### 2. Vercel Setup (Hosting)
1.  Push this code to a GitHub repository.
2.  Go to [Vercel](https://vercel.com) and "Add New Project".
3.  Import your GitHub repo.
4.  Click **Deploy**.

---

## AI server configuration

AI requests go through `/api/ai`. Never configure a `VITE_` Gemini key or inject a private key with Vite `define`. Firebase's public web configuration stays in the browser as intended.

As of 2026-11-30, AI is intentionally unavailable: the previously published Gemini key was already invalid. No replacement shared key is enabled in production. The app shows this status; local case records and manual tools remain available. Restore AI only with a dedicated credential and an agreed provider budget. Firebase anonymous signup currently returns `ADMIN_ONLY_OPERATION`; guest access must also be enabled in the existing Firebase project before a future AI launch. This repair does not change Firebase auth settings or cloud data.

The Vercel function requires server-only `GEMINI_API_KEY` and a private, stable `RATE_LIMIT_SECRET`. It runs in `iad1`. Existing Vercel Firewall rules use fixed 600-second windows: `hub-ai-user` allows 4 calls per verified Firebase UID; `hub-ai-shared` allows 6 calls across users; `hub-ai-voice` allows 1 voice token across users. Each rule matches its `rate_limit_api_id` and uses SDK key bucketing, with HTTP 429 when limited. Missing rules, unavailable counters, or absent secrets fail closed. These are per-region request limits, **not daily spending budgets**.

Guests use a separate in-memory Firebase auth client so AI cannot enable case-data cloud sync. Generation permits only Gemini 2.5 Pro/Flash, at most 20,000 model-counted input tokens and 8,192 output tokens including thinking. Requests are limited to 4 MB; document files should be under 2.8 MB. Voice uses a single-use model-constrained token, with 60 seconds to connect and a 10-minute message expiry. The function does not log prompts, documents, tokens, or raw provider errors.

Use `vercel dev` to test the API locally; `npm run dev` serves only the frontend. Run `npm test`, `npm run typecheck`, and `npm run build` before deployment.

---

## 💻 Local Development

1.  **Clone the repo**
    ```bash
    git clone https://github.com/Scottpedia0/Child-Abduction-Recovery-Hub.git
    cd Child-Abduction-Recovery-Hub
    ```

2.  **Install dependencies**
    ```bash
    npm install
    ```

3.  **Run the development server**
    ```bash
    npm run dev
    ```

---

## ✨ Key Features

### 🛡️ Crisis Management
*   **Intelligence Dossier:** AI creates a country-pair assessment, red flags, and suggested tasks that users should verify independently.
*   **Universal Task List:** Auto-generates a priority checklist based on legal status.
*   **Live Strategy Guide:** Real-time, voice-activated AI companion.
*   **Strategy Brainstormer:** Chat interface to turn concerns into tasks.

### 📂 Evidence & Logistics
*   **Digital Vault:** Local-first document storage in IndexedDB; documents selected for AI analysis are sent to Gemini for processing.
*   **Unified Timeline:** Merged view of logs, calls, and documents.
*   **Expense Tracker:** Logs costs for restitution.

### 📢 Outreach
*   **Comms HQ:** AI email drafter with context injection.
*   **Campaign Builder:** Generates and hosts a public "Bring [Child] Home" campaign page.

---

## 🛠️ Tech Stack

*   **Frontend:** React 18, TypeScript, Vite
*   **Storage:** localStorage + IndexedDB (browser), with optional Firebase Firestore sync
*   **AI:** Google Gemini

## 📄 License
[MIT License](LICENSE)

## 🤝 Contributing

Recovery Hub needs maintainers across frontend engineering, offline-first data storage, privacy and security, accessibility, testing, and child-welfare workflow validation.

Review the code and [open an issue](https://github.com/Scottpedia0/Child-Abduction-Recovery-Hub/issues/new) with a concrete area you can own. Do not post family case details, documents, or identifying information in public issues.
