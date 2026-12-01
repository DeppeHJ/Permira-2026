/**
 * Konfigurasi aplikasi. Semua nilai sensitif/lingkungan dibaca dari file .env
 * (lihat .env.example).
 */
export const FIREBASE_CONFIG = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
}

/** URL endpoint layanan kirim & verifikasi OTP. */
export const OTP_SCRIPT_URL = import.meta.env.VITE_OTP_SCRIPT_URL || ''

/** URL cadangan opsional apabila URL utama terblokir ISP/jaringan pemilih. */
export const OTP_FALLBACK_URL = import.meta.env.VITE_OTP_FALLBACK_URL || ''

/** Daftar email Admin Panitia yang diizinkan (huruf kecil). */
export const ADMIN_EMAILS = (import.meta.env.VITE_ADMIN_EMAILS || '')
  .split(',')
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean)

/**
 * Daftar email Super Admin (huruf kecil). Super Admin juga otomatis boleh membuka
 * Dashboard Panitia, dan satu-satunya yang boleh mengubah tahun, timeline, SOP, kandidat,
 * serta mereset data pemilihan. WAJIB sama dengan daftar di firestore.rules.
 */
export const SUPER_ADMIN_EMAILS = (import.meta.env.VITE_SUPER_ADMIN_EMAILS || '')
  .split(',')
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean)

/** Masa berlaku kode OTP (detik) — harus sama dengan OTP_TTL_SECONDS di cloudflare-worker/src/index.js. */
export const OTP_TTL_SECONDS = 600

/** Jeda minimum sebelum OTP dapat dikirim ulang (detik). */
export const OTP_RESEND_SECONDS = 30

/** Batas operasi per writeBatch (limit Firestore 500, dipakai 450 agar aman). */
export const BATCH_CHUNK_SIZE = 450

/** Batas ukuran file CSV (byte) dan jumlah baris DPT sekali unggah. */
export const CSV_MAX_BYTES = 2 * 1024 * 1024
export const CSV_MAX_ROWS = 5000
