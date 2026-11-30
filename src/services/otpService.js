import { OTP_FALLBACK_URL, OTP_SCRIPT_URL } from '../config'
import { auth } from '../firebase'

const REQUEST_TIMEOUT_MS = 25000
const RETRY_DELAY_MS = 400

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function postOtpOnce(url, body) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

  try {
    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body,
        redirect: 'follow',
        signal: controller.signal,
      })
    } catch (error) {
      if (error.name === 'AbortError') {
        throw Object.assign(
          new Error('Permintaan ke layanan OTP melewati batas waktu. Coba lagi.', { cause: error }),
          { kind: 'timeout' },
        )
      }
      throw Object.assign(
        new Error(
          'Tidak dapat menghubungi layanan OTP. Periksa koneksi internet Anda, atau matikan VPN/Private DNS/AdBlock lalu coba jaringan lain.',
          { cause: error },
        ),
        { kind: 'network' },
      )
    }

    const data = await response.json().catch((err) => {
      if (err?.name === 'AbortError') {
        throw Object.assign(
          new Error('Permintaan ke layanan OTP melewati batas waktu. Coba lagi.', { cause: err }),
          { kind: 'timeout' },
        )
      }
      return null
    })
    if (!response.ok) {
      throw Object.assign(new Error(data?.message || `Layanan OTP bermasalah (HTTP ${response.status}).`), {
        kind: 'http',
      })
    }
    if (!data || typeof data !== 'object') {
      throw Object.assign(new Error('Respons layanan OTP tidak valid.'), { kind: 'http' })
    }
    return data
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Panggil layanan OTP (Cloudflare Worker / fallback).
 * Content-Type text/plain termasuk "simple request" sehingga tidak memicu preflight CORS.
 * Menyertakan Firebase `idToken` di body agar server dapat memverifikasi sesi & mengambil
 * email DPT langsung dari Firestore (tanpa mempercayai email dari browser).
 */
async function callScript(payload) {
  if (!OTP_SCRIPT_URL) {
    throw new Error('Layanan OTP belum dikonfigurasi. Hubungi Panitia.')
  }

  const user = auth?.currentUser
  if (!user) {
    throw new Error('Sesi pemilih tidak ditemukan. Silakan masuk kembali.')
  }
  const idToken = await user.getIdToken()
  const body = JSON.stringify({ ...payload, idToken })
  const attempts = [OTP_SCRIPT_URL, OTP_SCRIPT_URL, OTP_FALLBACK_URL].filter(Boolean)

  let lastError
  for (let i = 0; i < attempts.length; i += 1) {
    try {
      return await postOtpOnce(attempts[i], body)
    } catch (error) {
      lastError = error
      if (error.kind !== 'network' || i === attempts.length - 1) throw error
      await sleep(RETRY_DELAY_MS)
    }
  }
  throw lastError
}

/** Minta server mengirim OTP ke email pemilih. */
export async function sendOtp({ npm, nama, email }) {
  const result = await callScript({ action: 'send', npm, nama, email })
  if (!result?.success) throw new Error(result?.message || 'Gagal mengirim kode OTP.')
  return result
}

/** Verifikasi OTP di server. Resolve jika valid, reject jika salah/kedaluwarsa. */
export async function verifyOtp({ npm, otp }) {
  const result = await callScript({ action: 'verify', npm, otp })
  if (!result?.success) throw new Error(result?.message || 'Kode OTP tidak valid.')
  return result
}

/** Reset batas pengiriman OTP untuk satu NPM (khusus Admin Panitia yang sedang masuk). */
export async function resetOtpLimit(npm) {
  const result = await callScript({ action: 'reset', npm })
  if (!result?.success) throw new Error(result?.message || 'Gagal mereset batas OTP.')
  return result
}
