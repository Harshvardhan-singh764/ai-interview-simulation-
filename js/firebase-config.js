// ============================================================
// agnes.ai — Public Firebase Client Configuration
// NOTE: Firebase client config (apiKey, authDomain, projectId, appId)
// is intentionally public by design. Backend secrets (GEMINI_API_KEY,
// service accounts) reside strictly in server-side environment variables.
// ============================================================

window.AGNES_FIREBASE_CONFIG = {
  apiKey: "AIzaSyBduA8o7e0HhXAlTdQqHKjeU1QhfD1Wlhs",
  authDomain: "agnese-ai.firebaseapp.com",
  projectId: "agnese-ai",
  storageBucket: "agnese-ai.firebasestorage.app",
  messagingSenderId: "121504554541",
  appId: "1:121504554541:web:30e3965406d0f8689ca2a4",
  measurementId: "G-HWPNQT30ZL"
};

// Optional: Set your reCAPTCHA v3 / Enterprise site key to activate Firebase App Check
window.AGNES_APPCHECK_SITE_KEY = "";

/*
 * Summary: js/firebase-config.js holds the public Firebase Web App configuration object (AGNES_FIREBASE_CONFIG)
 * and optional App Check reCAPTCHA site key (AGNES_APPCHECK_SITE_KEY) used by the frontend Firebase SDKs to
 * authenticate users with Google without exposing any server-side API keys or admin secrets.
 */
