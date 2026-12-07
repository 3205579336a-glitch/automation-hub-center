/* global AbortSignal, Response, URL, fetch */
import { Buffer } from 'node:buffer'
import { createHash, timingSafeEqual } from 'node:crypto'
import process from 'node:process'
import { TextDecoder } from 'node:util'

const operations = new Set(['create-rfq', 'me12-batch', 'me01-source-list', 'me52n-project-ref',
  'apqp-plan-closure', 'apqp-date-management', 'mm02-sub-commodity', 'mpp-cancel'])
const codes = new Set(['SAP_SIGN_IN', 'SAP_TIMEOUT', 'SAP_PERMISSION', 'SAP_STATE', 'SAP_SAVE_UNVERIFIED',
  'INPUT_INVALID', 'RFQ_ROW_MATCH', 'RFQ_COMMODITY', 'RFQ_PART_VERSION', 'APQP_DASHBOARD', 'APQP_READ_ONLY',
  'PARTIAL_FAILURE', 'UNCLASSIFIED'])
const fields = new Set(['schemaVersion', 'eventId', 'appVersion', 'completedAt', 'operation', 'action',
  'status', 'durationMs', 'succeeded', 'failed', 'skipped', 'savedDateFields', 'errorCode'])
const maxBytes = 24 * 1024
const weekMs = 7 * 86_400_000

const reply = status => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
const int = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max

function enrolledWindowsId(header, proof, enrollments) {
  const token = /^Bearer ([A-Za-z0-9_-]{43,86})$/.exec(header ?? '')?.[1]
  if (!token || !/^[0-9a-f]{64}$/.test(proof ?? '')) return null
  const presented = createHash('sha256').update(token).digest()
  let matched = null, matchingEntries = 0
  for (const entry of (enrollments ?? '').split(',').slice(0, 150)) {
    const binding = /^([0-9a-f]{64}):([A-Z][A-Z0-9]{3,19})$/i.exec(entry.trim())
    if (binding && timingSafeEqual(presented, Buffer.from(binding[1], 'hex'))) {
      matchingEntries++
      const id = binding[2].toUpperCase()
      if (/[0-9]/.test(id)) matched = id
    }
  }
  if (!matched || matchingEntries !== 1) return null
  // Detect enrollment mistakes (correct token installed under a different
  // profile) without trusting a client-supplied ID or revealing it in headers.
  const expected = createHash('sha256').update(`pah/windows-binding/v1:${token}:${matched}`).digest()
  return timingSafeEqual(expected, Buffer.from(proof, 'hex')) ? matched : null
}

async function readLimitedJson(request) {
  if (Number(request.headers.get('content-length')) > maxBytes) return { code: 413 }
  if (!request.body) return { code: 400 }
  const reader = request.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let length = 0, text = ''
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      length += next.value.byteLength
      if (length > maxBytes) {
        void reader.cancel().catch(() => undefined)
        return { code: 413 }
      }
      text += decoder.decode(next.value, { stream: true })
    }
    return { value: JSON.parse(text + decoder.decode()) }
  } catch { return { code: 400 } }
  finally { reader.releaseLock() }
}

function rowFrom(event, now) {
  if (!event || Object.keys(event).length !== fields.size || Object.keys(event).some(key => !fields.has(key))) return null
  const { schemaVersion, eventId, appVersion, completedAt, operation, action, status,
    durationMs, succeeded, failed, skipped, savedDateFields, errorCode } = event
  if (schemaVersion !== 1 || typeof eventId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(eventId) ||
      typeof appVersion !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(appVersion) ||
      typeof completedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(completedAt) ||
      !Number.isFinite(Date.parse(completedAt)) || Date.parse(completedAt) > now + 300_000 ||
      !operations.has(operation) || !(operation === 'apqp-date-management' ? ['query', 'update'].includes(action) : action === 'run') ||
      !['Success', 'Partial', 'Failed', 'Cancelled'].includes(status) || !int(durationMs, weekMs) ||
      ![succeeded, failed, skipped, savedDateFields].every(n => int(n, 100_000)) ||
      savedDateFields > succeeded * 4 || (action !== 'update' && savedDateFields !== 0) ||
      (errorCode !== null && !codes.has(errorCode))) return null
  // It is safe to acknowledge an expired record: a delayed retry cannot resurrect it.
  if (Date.parse(completedAt) < now - weekMs) return false
  return { event_id: eventId.toLowerCase(), schema_version: schemaVersion, app_version: appVersion, completed_at: completedAt,
    operation, action, status, duration_ms: durationMs, succeeded, failed, skipped, saved_date_fields: savedDateFields, error_code: errorCode }
}

export async function ingest(request, env = process.env, fetcher = fetch, now = Date.now()) {
  if (request.method !== 'POST') return reply(405)
  const windowsId = enrolledWindowsId(request.headers.get('authorization'), request.headers.get('x-pah-enrollment-proof'),
    env.PAH_TELEMETRY_ENROLLMENTS)
  if (!windowsId) return reply(401)
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415)
  const input = await readLimitedJson(request)
  if (input.code) return reply(input.code)
  const value = input.value
  if (!value || Object.keys(value).length !== 1 || !Array.isArray(value.events) || value.events.length < 1 || value.events.length > 30) return reply(400)
  const mapped = value.events.map(event => rowFrom(event, now))
  if (mapped.includes(null)) return reply(400)
  const rows = [...new Map(mapped.filter(Boolean).map(row => [row.event_id, { ...row, windows_user_id: windowsId }])).values()]
  if (!rows.length) return reply(204)
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(env.SUPABASE_URL ?? '') ||
      !env.SUPABASE_SECRET_KEY?.startsWith('sb_secret_')) return reply(503)
  try {
    const url = new URL('/rest/v1/pah_usage_events?on_conflict=event_id', env.SUPABASE_URL)
    const response = await fetcher(url, { method: 'POST', signal: AbortSignal.timeout(3500), redirect: 'error',
      headers: { apikey: env.SUPABASE_SECRET_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify(rows) })
    return reply(response.ok ? 204 : 503)
  } catch { return reply(503) }
}

export default { fetch: request => ingest(request) }
