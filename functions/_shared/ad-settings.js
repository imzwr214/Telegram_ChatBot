import { AD_DEFAULTS, parseAdConfig } from '../../shared/ad-filter.js'
import { adStats, botId, classifyAd, readAdConfig, sanitizeAdText } from './ad-filter.js'
import { err, j } from './auth.js'

export async function handleAdSettings(request, env, db, t) {
  const { D1: d1, AI: ai } = env
  const invalid = () => err(t('ads.invalid'), 400)
  try {
    const settings = await db.getAllSettings()
    const ready = Boolean(ai && d1 && settings.WEBHOOK_SECRET && botId(settings))
    let config = d1 ? await readAdConfig(d1) : AD_DEFAULTS
    let verdict
    if (request.method !== 'GET') {
      // Explicit admin action only. Never enable via the generic settings form.
      if (!d1 || !request.headers.get('Authorization')?.startsWith('Bearer ')) {
        return err(t('auth.unauthorized'), 403)
      }
      const body = await request.json().catch(() => null)
      if (request.method === 'PUT') {
        try { config = parseAdConfig(body?.config) } catch { return invalid() }
        if (config.enabled && (!ready || body?.acknowledgeCost !== true)) return invalid()
        await d1.prepare('INSERT OR REPLACE INTO ad_config(id,config) VALUES(1,?)')
          .bind(JSON.stringify(config)).run()
      } else if (request.method === 'POST') {
        if (!ready || !config.enabled || body?.acknowledgeCost !== true) return invalid()
        const text = sanitizeAdText(body.text)
        if (!text) return invalid()
        const result = await classifyAd({ ai, d1, config }, text)
        verdict = result.verdict
      } else return err(t('ads.invalid'), 405)
    }
    return j({ config, ready, stats: d1 ? await adStats(d1) : null, verdict })
  } catch {
    return err(t('ads.failed'), 503)
  }
}
