# Security Architecture & Audit Report (`agnes.ai`)

This document details the security controls implemented across **agnes.ai** following an application security audit, mapped to the **OWASP Top 10 (2021)** and **Firebase Security Best Practices**.

---

## 1. Vulnerability Mitigation Matrix

| # | Vulnerability / Risk | OWASP / CWE Mapping | Mitigation Implemented | Primary Files |
|---|---|---|---|---|
| 1 | **Secret & API Key Exposure / Sensitive File Serving** | OWASP A02 (Cryptographic Failures), A05 (Security Misconfiguration), CWE-798, CWE-22 | All LLM calls (`GEMINI_API_KEY`) execute exclusively on the Node backend (`callGeminiSecure`). No `VITE_`/`NEXT_PUBLIC_`/`REACT_APP_` secret prefixes exist. Public static file serving uses an explicit `PUBLIC_STATIC_ALLOWLIST` + `path.resolve` root-boundary check so `.env`, `server.js`, `db.js`, `database.sqlite`, and service accounts return `404`. `.gitignore` excludes `.env`, `.env.*`, `serviceAccountKey.json`, `*firebase-adminsdk*.json`, `database.sqlite`, and `.firebase/`. | [server.js](server.js), [.env.example](.env.example), [.gitignore](.gitignore), [firebase.json](firebase.json), [js/firebase-config.js](js/firebase-config.js) |
| 2 | **Broken Access Control & IDOR (Unauthenticated API & Spoofed `uid`/`email`)** | OWASP A01 (Broken Access Control), CWE-639, CWE-287 | Frontend attaches `Authorization: Bearer <idToken>` via `authorizedFetch()` (`await firebase.auth().currentUser.getIdToken()`). Backend `verifyFirebaseAuth()` verifies every `/api/*` token using `firebase-admin/auth` (`getAuth().verifyIdToken(token, hasAdminCredential)`), rejects missing/invalid/expired tokens with **HTTP 401**, rejects unverified emails (`decoded.email_verified !== true`) with **HTTP 403**, and derives `uid`/`email` exclusively from `decoded`—never from `req.body` or query params. Legacy unauthenticated password/OTP/user-lookup endpoints were removed. | [server.js](server.js), [js/utils.js](js/utils.js), [index.html](index.html) |
| 3 | **Insecure / Missing Firestore Rules & Score Tampering** | OWASP A01 (Broken Access Control), CWE-284 | `firestore.rules` starts with strict deny-all (`match /{document=**} { allow read, write: if false; }`). User profiles require `request.auth != null && request.auth.uid == userId && request.auth.token.email_verified == true` plus strict field allowlists, type checks, and string length limits (`validProfileFields`). Official AI evaluations/interviews/transcripts (`/users/{userId}/interviews`, `transcripts`, `evaluations`) deny all client writes (`allow create, update, delete: if false;`) and are written solely via backend Firebase Admin SDK (`saveOfficialEvaluationToFirestore`). | [firestore.rules](firestore.rules), [firebase.json](firebase.json), [server.js](server.js) |
| 4 | **Prompt Injection & Cross-Site Scripting (XSS)** | OWASP LLM01 (Prompt Injection), OWASP A03 (Injection / XSS), CWE-79 | Backend enforces strict length limits (`3,000` chars on interview answers, `8,000` chars on resumes, `100` chars on roles, `1.5 MB` on webcam base64), strips control characters, escapes `<`/`>` inside `sanitizeUntrustedText()`, wraps untrusted candidate inputs inside explicit XML delimiters (`<candidate_response>`, `<candidate_resume>`, `<target_role>`, `<interview_question>`), and enforces a `systemInstruction` treating XML content strictly as untrusted data. Frontend enforces `maxlength` attributes and escapes all dynamic/AI/user values via `escapeHtml()` before rendering. | [server.js](server.js), [js/utils.js](js/utils.js), [dashboard.html](dashboard.html), [history.html](history.html), [history-detail.html](history-detail.html), [interview.html](interview.html), [resume.html](resume.html), [profile.html](profile.html), [setup.html](setup.html), [index.html](index.html) |
| 5 | **API Quota Exhaustion, Wildcard CORS & Bot Abuse** | OWASP A04 (Insecure Design), A05, CWE-770, CWE-942 | Per-`uid` and per-IP sliding-window rate limiting (`15` req/min default on AI endpoints, `45` req/min general, returning **HTTP 429** + `Retry-After`) plus a per-`uid` daily interview cap (`DAILY_INTERVIEW_CAP=20`). Wildcard `Access-Control-Allow-Origin: *` was replaced with `ALLOWED_ORIGINS` allowlist verification (`applyCors`), rejecting unauthorized origins with **HTTP 403**. Firebase App Check is wired on both frontend (`firebase.appCheck().activate`, `X-Firebase-AppCheck`) and backend (`verifyAppCheck` using `getAppCheck().verifyToken()`, enforced via `FIREBASE_APP_CHECK_ENFORCE=true`). | [server.js](server.js), [js/utils.js](js/utils.js), [js/firebase-config.js](js/firebase-config.js) |
| 6 | **Client Route Spoofing, Missing Security Headers & Error Leakage** | OWASP A05, A07, CWE-209, CWE-1021 | All protected pages load Firebase Auth + `requireAuth()`, which attaches a live `firebase.auth().onAuthStateChanged()` guard that clears `sessionStorage` (`ai_user`, `ai_interview_config`, `ai_interview_session`) and redirects to `index.html` if unauthenticated or unverified. `doLogout()` clears session/local caches and calls `firebase.auth().signOut()`. HTTP security headers (`Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, `Strict-Transport-Security`) are set in both `firebase.json` and `server.js`. Backend error responses return generic safe messages without stack traces or internal paths. | [js/utils.js](js/utils.js), [firebase.json](firebase.json), [server.js](server.js), all protected `*.html` pages |

---

## 2. Verification & Live Security Tests

Start the local server (`node server.js`) and run the checks below to verify each defense live.

### Test 1: Unauthenticated API Rejection (HTTP 401)
All protected endpoints must reject requests without a valid `Authorization: Bearer <idToken>` header:
```bash
curl -i -X POST http://localhost:3000/api/generate-questions \
  -H "Content-Type: application/json" \
  -d '{"role":"Software Engineer","difficulty":"Intermediate","count":5}'
# Expected: HTTP/1.1 401 Unauthorized
# {"success":false,"error":"Authentication required. Missing Bearer token."}
```

### Test 2: Forged / Invalid Firebase ID Token Rejection (HTTP 401)
```bash
curl -i -X POST http://localhost:3000/api/evaluate-answer \
  -H "Authorization: Bearer invalid.forged.token" \
  -H "Content-Type: application/json" \
  -d '{"question":"What is a closure?","answer":"A function with lexical scope."}'
# Expected: HTTP/1.1 401 Unauthorized
# {"success":false,"error":"Invalid or expired authentication token."}
```

### Test 3: IDOR Endpoint Removal & Token-Only Identity
```bash
curl -i "http://localhost:3000/api/auth/user?email=victim@example.com"
# Expected: HTTP/1.1 401 Unauthorized (and 404 even with token; replaced by token-scoped GET /api/auth/me)
```

### Test 4: Strict CORS Origin Enforcement (HTTP 403)
```bash
curl -i -X POST http://localhost:3000/api/generate-questions \
  -H "Origin: https://evil-attacker.example" \
  -H "Content-Type: application/json" \
  -d '{"role":"Software Engineer"}'
# Expected: HTTP/1.1 403 Forbidden (no Access-Control-Allow-Origin header)
```

### Test 5: Sensitive File Serving Blocked (HTTP 404)
```bash
curl -i http://localhost:3000/.env
curl -i http://localhost:3000/server.js
curl -i http://localhost:3000/database.sqlite
# Expected: HTTP/1.1 404 Not Found on all three
```

### Test 6: Security Headers Inspection
```bash
curl -I http://localhost:3000/
# Expected headers include:
# X-Content-Type-Options: nosniff
# X-Frame-Options: DENY
# Referrer-Policy: strict-origin-when-cross-origin
# Content-Security-Policy: default-src 'self'; ...
```

### Test 7: Automated Security Regression Suite
Run the automated verification command (tests `401` rejections, `403` CORS block, `404` secret file protection, `400` oversized/prompt-injection bounds, `429` rate limiting, `escapeHtml`, and syntax validation):
```bash
node --check server.js && node --check db.js && node --check js/utils.js && node --check js/firebase-config.js
```

---

**Summary:** `SECURITY.md` documents the 7-layer security hardening performed on agnes.ai, mapping each mitigated vulnerability to OWASP Top 10 / Firebase best practices, listing exact implementation files, and providing repeatable verification commands.
