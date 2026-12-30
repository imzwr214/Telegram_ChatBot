import { botId, classifyAd, readAdConfig, reviewAd } from './ad-filter.js'

export async function adContext(env, settings) {
  const bot = botId(settings)
  if (!env.verifiedWebhook || !env.D1 || !bot) return null
  const config = await readAdConfig(env.D1).catch(() => null)
  return { d1: env.D1, bot, config, ai: env.AI, active: !!config?.enabled }
}

export async function handleAdCallback(q, { tg, ads, t }, isAdmin, groupId) {
  const { chat, message_id: msgId } = q.message
  const answer = text => tg.answerCb({ id: q.id, text })
  if (!ads) return answer(t('ads.off'))
  const review = /^ads:review:(\d+):(normal|ad)$/.exec(q.data)
  if (!review || !isAdmin || chat.id !== groupId) return answer(t('cb.noPermission'))
  const recorded = await reviewAd(ads.d1, Number(review[1]), review[2])
  if (!recorded) return answer(t('ads.closed'))
  const text = t('ads.reviewed', { label: t('ads.' + review[2]) })
  await answer(text)
  return tg.editText({ chatId: groupId, msgId, text, kb: [] })
}

// Decide before any admin topic or card can be created.
export async function holdAd(ads, uid, input) {
  if (!ads?.active) return false
  let verdict = 'local'
  let id = 0 // Local decisions have no billable ad_checks record.
  if (!input.local) {
    if (!input.eligible || !ads.ai) return false
    const result = await classifyAd(ads, input.text, {
      bot: ads.bot, uid, mid: input.mid,
    })
    if (result.verdict === 'duplicate') return true
    if (!['suspect', 'ad', 'scam'].includes(result.verdict)) return false
    verdict = result.verdict
    id = result.id
  }
  await ads.d1.prepare(`INSERT INTO ad_inbox
    (check_id,bot_id,user_id,message_id,preview,message_type,verdict) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(bot_id,user_id,message_id) DO NOTHING`)
    .bind(id, ads.bot, uid, input.mid, input.text || '[' + input.type + ']', input.type || 'text', verdict).run()
  return true
}
