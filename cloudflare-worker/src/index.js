import { DurableObject } from 'cloudflare:workers'

const NPM_REGEX = /^[A-Za-z0-9]{5,20}$/
const OTP_REGEX = /^\d{6}$/
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const OTP_TTL_SECONDS = 600
const OTP_TTL_MINUTES = Math.round(OTP_TTL_SECONDS / 60)
const RESEND_COOLDOWN_MS = 25 * 1000
const MAX_ATTEMPTS = 5
const SEND_WINDOW_MS = 6 * 60 * 60 * 1000
const MAX_SENDS_PER_WINDOW = 5

const DEFAULT_SENDER_EMAIL = 'noreply@pemira-fikui.my.id'
const DEFAULT_SENDER_NAME = 'PANITIA PEMIRA IKM FIK UI 2026'
const OTP_EMAIL_SUBJECT = 'Kode OTP PEMIRA IKM FIK UI 2026'

function isAllowedOrigin(origin, env) {
  if (!origin) return false
  if (env.ALLOWED_ORIGINS) {
    return env.ALLOWED_ORIGINS.split(',')
      .map((s) => s.trim())
      .includes(origin)
  }
  return (
    origin === 'https://pemira-fikui.my.id' ||
    origin === 'https://www.pemira-fikui.my.id' ||
    origin === 'https://permira-ui.web.app' ||
    origin === 'https://permira-ui.firebaseapp.com' ||
    /^https:\/\/permira-ui--[a-z0-9-]+\.web\.app$/i.test(origin) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
  )
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || ''
  const allowed = isAllowedOrigin(origin, env) ? origin : 'https://pemira-fikui.my.id'
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  }
}

function jsonResponse(request, env, status, success, message) {
  return new Response(JSON.stringify({ success, message }), {
    status,
    headers: {
      'Content-Type': 'application/json;charset=utf-8',
      ...corsHeaders(request, env),
    },
  })
}

function generateOtp() {
  const limit = 1000000
  const maxValid = Math.floor(0xffffffff / limit) * limit
  const buf = new Uint32Array(1)
  let val
  do {
    crypto.getRandomValues(buf)
    val = buf[0]
  } while (val >= maxValid)
  return String(val % limit).padStart(6, '0')
}

async function hashOtp(otp, npm, salt) {
  const data = new TextEncoder().encode(`${otp}:${npm}:${salt}`)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

function sanitizeDisplayName(raw) {
  return String(raw || 'Mahasiswa')
    .replace(/[<>&"']/g, '')
    .trim()
    .slice(0, 100) || 'Mahasiswa'
}

function buildHtml(nama, otp) {
  return `<html><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;background:#3D1203;font-family:Arial,Helvetica,sans-serif;"><div style="font-family:Arial,Helvetica,sans-serif;background:#3D1203;padding:32px 16px;"><div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;"><div style="background:#BA3D03;color:#ffffff;padding:20px 24px;font-size:20px;font-weight:bold;letter-spacing:1px;">PEMIRA IKM FIK UI 2026</div><div style="padding:28px 24px;color:#1F110B;"><p style="font-size:15px;margin:0 0 12px;">Halo <b>${nama}</b>,</p><p style="font-size:14px;color:#4A3B32;margin:0 0 20px;line-height:1.5;">Berikut adalah kode One-Time Password (OTP) resmi Anda untuk memverifikasi bilik suara:</p><div style="text-align:center;background:#FFF4E0;border:2px dashed #BA3D03;border-radius:12px;padding:18px 0;margin:20px 0;"><span style="font-size:38px;font-weight:bold;letter-spacing:10px;color:#3D1203;font-family:monospace;">${otp}</span></div><p style="font-size:12px;color:#856B5D;line-height:1.5;margin:16px 0 0;">Kode ini berlaku <b>${OTP_TTL_MINUTES} menit (${OTP_TTL_SECONDS} detik)</b> dan hanya dapat dipakai satu kali. <b>Jangan pernah membagikan kode ini kepada siapa pun</b>, termasuk pihak panitia.</p></div><div style="background:#F7F4F0;padding:14px 24px;text-align:center;font-size:11px;color:#856B5D;border-top:1px solid #ECE7E1;">PANITIA PEMIRA IKM FIK UI 2026 &bull; Sistem E-Voting Resmi</div></div></div></body></html>`
}

function getFirestoreBaseUrl(env) {
  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim()
  return projectId
    ? `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents`
    : ''
}

async function resolveVoterFromDpt(npm, idToken, env) {
  const baseUrl = getFirestoreBaseUrl(env)
  if (!baseUrl) {
    return { ok: false, status: 500, message: 'FIREBASE_PROJECT_ID belum dikonfigurasi.' }
  }

  const res = await fetch(`${baseUrl}/dpt/${encodeURIComponent(npm)}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${idToken}` },
  })

  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: 401, message: 'Sesi autentikasi tidak valid atau berakhir. Silakan masuk ulang.' }
  }
  if (res.status === 404) {
    return { ok: false, status: 404, message: 'NPM tidak terdaftar dalam DPT.' }
  }
  if (!res.ok) {
    return { ok: false, status: 502, message: `Gagal memverifikasi data pemilih di DPT (HTTP ${res.status}).` }
  }

  const doc = await res.json()
  const fields = doc.fields || {}
  if (fields.hasVoted?.booleanValue === true) {
    return { ok: false, status: 409, message: 'Hak suara untuk NPM ini sudah digunakan.' }
  }

  const email = String(fields.email?.stringValue || '').trim().toLowerCase()
  const nama = sanitizeDisplayName(fields.nama?.stringValue)

  if (!EMAIL_REGEX.test(email)) {
    return { ok: false, status: 400, message: 'Email pemilih di DPT tidak valid.' }
  }

  const allowedDomain = String(env.ALLOWED_EMAIL_DOMAIN || '').trim().toLowerCase()
  if (allowedDomain && email.split('@')[1] !== allowedDomain) {
    return { ok: false, status: 403, message: 'Domain email pemilih tidak diizinkan.' }
  }

  return { ok: true, email, nama }
}

/**
 * Verifikasi Admin Panitia: hanya admin sesuai firestore.rules (`allow list: if isAdmin()`)
 * yang diizinkan membaca daftar koleksi `dpt`.
 */
async function verifyAdminToken(idToken, env) {
  const baseUrl = getFirestoreBaseUrl(env)
  if (!baseUrl) {
    return { ok: false, status: 500, message: 'FIREBASE_PROJECT_ID belum dikonfigurasi.' }
  }

  const res = await fetch(`${baseUrl}/dpt?pageSize=1`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${idToken}` },
  })

  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: 403, message: 'Hanya Admin Panitia yang berhak mereset batas OTP.' }
  }
  if (!res.ok) {
    return { ok: false, status: 502, message: `Gagal memverifikasi otorisasi Admin (HTTP ${res.status}).` }
  }

  return { ok: true }
}

async function sendViaZoho({ toEmail, toName, otp, env }) {
  const rawKey = String(env.ZOHO_API_KEY || '').trim()
  if (!rawKey) {
    throw new Error('ZOHO_API_KEY belum diset di secret Cloudflare Worker.')
  }

  const authHeader = /^Zoho-enczapikey\s+/i.test(rawKey) ? rawKey : `Zoho-enczapikey ${rawKey}`
  const endpoint = String(env.ZOHO_API_URL || 'https://cpaas.zoho.com/v1.1/email').trim()
  const senderEmail = String(env.SENDER_EMAIL || DEFAULT_SENDER_EMAIL).trim()
  const senderName = String(env.SENDER_NAME || DEFAULT_SENDER_NAME).trim()

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: authHeader,
    },
    body: JSON.stringify({
      from: {
        address: senderEmail,
        name: senderName,
      },
      to: [
        {
          email_address: {
            address: toEmail,
            name: toName,
          },
        },
      ],
      subject: OTP_EMAIL_SUBJECT,
      htmlbody: buildHtml(toName, otp),
    }),
  })

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '')
    console.error('Zoho CPaaS error:', res.status, bodyText)
    throw new Error(`Zoho CPaaS HTTP ${res.status}`)
  }
}

function buildText(nama, otp) {
  return [
    `Halo ${nama},`,
    '',
    `Kode OTP PEMIRA IKM FIK UI 2026 Anda: ${otp}`,
    `Berlaku ${OTP_TTL_MINUTES} menit (${OTP_TTL_SECONDS} detik) dan hanya dapat dipakai satu kali.`,
    'Jangan pernah membagikan kode ini kepada siapa pun, termasuk pihak panitia.',
  ].join('\n')
}

function extractApiErrorDetail(parsed) {
  if (!parsed || typeof parsed !== 'object') return ''
  const parts = []
  if (typeof parsed.message === 'string' && parsed.message.trim()) {
    parts.push(parsed.message.trim())
  }
  if (typeof parsed.errors === 'string' && parsed.errors.trim()) {
    parts.push(parsed.errors.trim())
  } else if (parsed.errors && typeof parsed.errors === 'object') {
    const first = Object.entries(parsed.errors)
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
      .filter(Boolean)
      .slice(0, 2)
      .join('; ')
    if (first) parts.push(first)
  }
  if (parts.length === 0 && typeof parsed.code === 'string' && parsed.code.trim()) {
    parts.push(parsed.code.trim())
  }
  return parts.join(' - ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140)
}

async function readApiResponse(res) {
  const rawBody = await res.text().catch(() => '')
  let parsed
  try {
    parsed = rawBody ? JSON.parse(rawBody) : null
  } catch {
    parsed = null
  }
  return { rawBody, parsed }
}

async function sendViaMailketing({ toEmail, toName, otp, env }) {
  const token = String(env.MAILKETING_API_TOKEN || '')
    .trim()
    .replace(/^Bearer\s+/i, '')
    .trim()
  const endpoint = String(env.MAILKETING_API_URL || 'https://api.mailketing.co.id/api/v2/send').trim()
  const senderEmail = String(env.SENDER_EMAIL || DEFAULT_SENDER_EMAIL).trim()
  const senderName = String(env.SENDER_NAME || DEFAULT_SENDER_NAME).trim()

  if (!token) {
    throw new Error('MAILKETING_API_TOKEN belum dikonfigurasi')
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      from_name: senderName,
      from_email: senderEmail,
      subject: OTP_EMAIL_SUBJECT,
      recipient: toEmail,
      content: buildHtml(toName, otp),
    }),
  })

  const { rawBody, parsed } = await readApiResponse(res)
  if (!res.ok || parsed?.success === false) {
    console.error('Mailketing API error:', res.status, rawBody)
    const detail = extractApiErrorDetail(parsed)
    throw new Error(`Mailketing HTTP ${res.status}${detail ? `: ${detail}` : ''}`)
  }
}

async function sendViaBrevo({ toEmail, toName, otp, env }) {
  const apiKey = String(env.BREVO_API_KEY || '').trim()
  const endpoint = String(env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email').trim()
  const senderEmail = String(env.SENDER_EMAIL || DEFAULT_SENDER_EMAIL).trim()
  const senderName = String(env.SENDER_NAME || DEFAULT_SENDER_NAME).trim()

  if (!apiKey) {
    throw new Error('BREVO_API_KEY belum dikonfigurasi')
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'api-key': apiKey,
    },
    body: JSON.stringify({
      sender: {
        name: senderName,
        email: senderEmail,
      },
      to: [
        {
          email: toEmail,
          name: toName,
        },
      ],
      subject: OTP_EMAIL_SUBJECT,
      htmlContent: buildHtml(toName, otp),
      textContent: buildText(toName, otp),
    }),
  })

  if (!res.ok) {
    const { rawBody, parsed } = await readApiResponse(res)
    console.error('Brevo API error:', res.status, rawBody)
    const detail = extractApiErrorDetail(parsed)
    throw new Error(`Brevo HTTP ${res.status}${detail ? `: ${detail}` : ''}`)
  }
}

const MAIL_PROVIDERS = {
  BREVO: { key: 'BREVO', label: 'Brevo', send: sendViaBrevo },
  MAILKETING: { key: 'MAILKETING', label: 'Mailketing', send: sendViaMailketing },
  ZOHO: { key: 'ZOHO', label: 'Zoho CPaaS', send: sendViaZoho },
}

const BREVO_QUOTA_DO_NAME = '__brevo_daily_quota__'

function resolveMailProvider(env) {
  const key = String(env.MAIL_PROVIDER || 'BREVO').trim().toUpperCase()
  return MAIL_PROVIDERS[key] || MAIL_PROVIDERS.BREVO
}

function resolveFallbackProvider(env, primaryKey) {
  const key = String(env.MAIL_FALLBACK_PROVIDER || '').trim().toUpperCase()
  if (!key || key === primaryKey) return null
  return MAIL_PROVIDERS[key] || null
}

function getBrevoDailyLimit(env) {
  const parsed = Number.parseInt(String(env.BREVO_DAILY_LIMIT ?? '280').trim(), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function isQuotaError(err) {
  const msg = String(err?.message || '').toLowerCase()
  return (
    msg.includes('http 402') ||
    msg.includes('http 429') ||
    msg.includes('credit') ||
    msg.includes('quota') ||
    msg.includes('limit')
  )
}

async function sendOtpEmail({ toEmail, toName, otp, env }) {
  const primary = resolveMailProvider(env)
  const fallback = resolveFallbackProvider(env, primary.key)
  const brevoLimit = primary.key === 'BREVO' ? getBrevoDailyLimit(env) : 0
  const dayKey = new Date().toISOString().slice(0, 10)
  const quotaStub =
    brevoLimit > 0 ? env.OTP_SESSIONS.get(env.OTP_SESSIONS.idFromName(BREVO_QUOTA_DO_NAME)) : null

  let primarySkipped = false
  let reservedBrevo = false

  if (quotaStub) {
    const quota = await quotaStub.reserveDailyQuota({ dayKey, limit: brevoLimit })
    if (quota.allowed) {
      reservedBrevo = true
    } else {
      primarySkipped = true
      console.warn(
        `Batas harian ${primary.label} (${brevoLimit}) tercapai, beralih ke ${fallback?.label || 'tidak ada'}.`,
      )
    }
  }

  if (!primarySkipped) {
    try {
      await primary.send({ toEmail, toName, otp, env })
      return primary.key
    } catch (primaryErr) {
      if (quotaStub && reservedBrevo) {
        if (isQuotaError(primaryErr)) {
          await quotaStub.exhaustDailyQuota({ dayKey, limit: brevoLimit }).catch(() => {})
        } else {
          await quotaStub.releaseDailyQuota({ dayKey }).catch(() => {})
        }
      }
      if (!fallback) throw primaryErr
      console.warn(`${primary.label} gagal (${primaryErr.message}), fallback ke ${fallback.label}...`)
      try {
        await fallback.send({ toEmail, toName, otp, env })
        return fallback.key
      } catch (fallbackErr) {
        throw new Error(`${primary.label} (${primaryErr.message}); ${fallback.label} (${fallbackErr.message})`, {
          cause: fallbackErr,
        })
      }
    }
  }

  if (!fallback) {
    throw new Error(`Kuota harian ${primary.label} (${brevoLimit}) habis dan fallback belum diaktifkan`)
  }

  await fallback.send({ toEmail, toName, otp, env })
  return fallback.key
}

/**
 * Durable Object per NPM: menjamin eksekusi berurutan (anti race-condition)
 * untuk cooldown kirim ulang, batas percobaan salah, dan sekali pakai (one-time use).
 */
export class OtpSession extends DurableObject {
  async prepareSend({ hash, salt }) {
    const now = Date.now()
    const current = (await this.ctx.storage.get('session')) || {}

    if (current.cooldownUntil && now < current.cooldownUntil) {
      return {
        ok: false,
        status: 429,
        message: 'Mohon tunggu beberapa detik sebelum meminta kode baru.',
      }
    }

    let sendCount = 1
    let sendWindowStart = now
    if (current.sendWindowStart && now - current.sendWindowStart < SEND_WINDOW_MS) {
      const prevCount = Number(current.sendCount) || 0
      if (prevCount >= MAX_SENDS_PER_WINDOW) {
        return {
          ok: false,
          status: 429,
          message: 'Batas permintaan kode OTP untuk NPM ini tercapai. Hubungi Panitia.',
        }
      }
      sendCount = prevCount + 1
      sendWindowStart = current.sendWindowStart
    }

    await this.ctx.storage.put('session', {
      hash,
      salt,
      attempts: 0,
      expiresAt: now + OTP_TTL_SECONDS * 1000,
      cooldownUntil: now + RESEND_COOLDOWN_MS,
      sendCount,
      sendWindowStart,
    })
    await this.ctx.storage.setAlarm(now + SEND_WINDOW_MS)

    return { ok: true }
  }

  async rollbackSend(salt) {
    const current = await this.ctx.storage.get('session')
    if (!current || current.salt !== salt) return
    await this.ctx.storage.put('session', {
      sendCount: Math.max(0, (Number(current.sendCount) || 1) - 1),
      sendWindowStart: current.sendWindowStart || Date.now(),
    })
  }

  async verifyOtp({ npm, inputOtp }) {
    const current = await this.ctx.storage.get('session')
    if (!current || !current.hash) {
      return {
        ok: false,
        status: 400,
        message: 'Kode OTP sudah kedaluwarsa atau belum diminta. Silakan minta kode baru.',
      }
    }

    if (Date.now() > current.expiresAt) {
      await this.ctx.storage.put('session', {
        sendCount: current.sendCount || 0,
        sendWindowStart: current.sendWindowStart || Date.now(),
      })
      return { ok: false, status: 400, message: 'Kode OTP sudah kedaluwarsa. Kirim ulang kode.' }
    }

    if ((current.attempts || 0) >= MAX_ATTEMPTS) {
      await this.ctx.storage.put('session', {
        sendCount: current.sendCount || 0,
        sendWindowStart: current.sendWindowStart || Date.now(),
      })
      return { ok: false, status: 400, message: 'Terlalu banyak percobaan salah. Minta kode OTP baru.' }
    }

    const inputHash = await hashOtp(inputOtp, npm, current.salt)
    if (!safeEqual(inputHash, current.hash)) {
      const nextAttempts = (current.attempts || 0) + 1
      if (nextAttempts >= MAX_ATTEMPTS) {
        await this.ctx.storage.put('session', {
          sendCount: current.sendCount || 0,
          sendWindowStart: current.sendWindowStart || Date.now(),
        })
        return { ok: false, status: 400, message: 'Terlalu banyak percobaan salah. Minta kode OTP baru.' }
      }
      await this.ctx.storage.put('session', { ...current, attempts: nextAttempts })
      return {
        ok: false,
        status: 400,
        message: `Kode OTP salah. Sisa percobaan: ${MAX_ATTEMPTS - nextAttempts}.`,
      }
    }

    // Sukses verifikasi: hapus hash agar one-time use, tetap simpan counter 6 jam
    await this.ctx.storage.put('session', {
      sendCount: current.sendCount || 0,
      sendWindowStart: current.sendWindowStart || Date.now(),
    })
    return { ok: true, status: 200, message: 'Verifikasi berhasil.' }
  }

  async alarm() {
    await this.ctx.storage.deleteAll()
  }

  async resetLimit() {
    await this.ctx.storage.deleteAll()
    return { ok: true }
  }

  async reserveDailyQuota({ dayKey, limit }) {
    const current = await this.ctx.storage.get('quota')
    const count = current && current.dayKey === dayKey ? Number(current.count) || 0 : 0
    if (count >= limit) {
      return { allowed: false, count }
    }
    const nextCount = count + 1
    await this.ctx.storage.put('quota', { dayKey, count: nextCount })
    await this.ctx.storage.setAlarm(Date.now() + 48 * 60 * 60 * 1000)
    return { allowed: true, count: nextCount }
  }

  async releaseDailyQuota({ dayKey }) {
    const current = await this.ctx.storage.get('quota')
    if (!current || current.dayKey !== dayKey) return
    const nextCount = Math.max(0, (Number(current.count) || 1) - 1)
    await this.ctx.storage.put('quota', { dayKey, count: nextCount })
  }

  async exhaustDailyQuota({ dayKey, limit }) {
    await this.ctx.storage.put('quota', { dayKey, count: limit })
    await this.ctx.storage.setAlarm(Date.now() + 48 * 60 * 60 * 1000)
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) })
    }

    if (request.method === 'GET') {
      const primary = resolveMailProvider(env)
      const fallback = resolveFallbackProvider(env, primary.key)
      const brevoLimit = primary.key === 'BREVO' ? getBrevoDailyLimit(env) : 0
      const mode = fallback
        ? `${primary.label}${brevoLimit > 0 ? ` (maks ${brevoLimit}/hari)` : ''} -> fallback ${fallback.label}`
        : primary.label
      return jsonResponse(request, env, 200, true, `PEMIRA IKM FIK UI 2026 OTP service aktif (Cloudflare + ${mode}).`)
    }

    if (request.method !== 'POST') {
      return jsonResponse(request, env, 405, false, 'Metode HTTP tidak diizinkan.')
    }

    let body
    try {
      body = await request.json()
    } catch {
      return jsonResponse(request, env, 400, false, 'Payload JSON tidak valid.')
    }

    const action = body?.action
    const npm = String(body?.npm || '').trim()
    const idToken = String(body?.idToken || '').trim()

    if (!NPM_REGEX.test(npm)) {
      return jsonResponse(request, env, 400, false, 'NPM tidak valid.')
    }
    if (!idToken) {
      return jsonResponse(request, env, 401, false, 'Sesi autentikasi tidak ditemukan. Silakan masuk ulang.')
    }

    const stub = env.OTP_SESSIONS.get(env.OTP_SESSIONS.idFromName(npm))

    if (action === 'send') {
      const voter = await resolveVoterFromDpt(npm, idToken, env)
      if (!voter.ok) {
        return jsonResponse(request, env, voter.status, false, voter.message)
      }

      const otp = generateOtp()
      const salt = crypto.randomUUID()
      const hash = await hashOtp(otp, npm, salt)

      const gate = await stub.prepareSend({ hash, salt })
      if (!gate.ok) {
        return jsonResponse(request, env, gate.status, false, gate.message)
      }

      try {
        await sendOtpEmail({ toEmail: voter.email, toName: voter.nama, otp, env })
      } catch (err) {
        console.error('Gagal kirim OTP:', err)
        await stub.rollbackSend(salt)
        const reason = String(err?.message || '')
          .replace(/<[^>]*>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 140)
        const suffix = reason ? ` (${reason})` : ''
        return jsonResponse(
          request,
          env,
          502,
          false,
          `Gagal mengirim email OTP${suffix}. Silakan coba lagi atau hubungi Panitia.`,
        )
      }

      return jsonResponse(request, env, 200, true, 'Kode OTP telah dikirim.')
    }

    if (action === 'verify') {
      const inputOtp = String(body?.otp || '').replace(/\D/g, '')
      if (!OTP_REGEX.test(inputOtp)) {
        return jsonResponse(request, env, 400, false, 'Kode OTP harus 6 digit.')
      }

      const result = await stub.verifyOtp({ npm, inputOtp })
      return jsonResponse(request, env, result.status, result.ok, result.message)
    }

    if (action === 'reset') {
      const auth = await verifyAdminToken(idToken, env)
      if (!auth.ok) {
        return jsonResponse(request, env, auth.status, false, auth.message)
      }

      await stub.resetLimit()
      return jsonResponse(request, env, 200, true, `Batas pengiriman OTP untuk NPM ${npm} telah direset.`)
    }

    return jsonResponse(request, env, 400, false, 'Aksi tidak dikenali.')
  },
}
