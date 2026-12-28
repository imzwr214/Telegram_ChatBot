import { adInput, botId, classifyAd, consentState, readAdConfig, reviewAd, setConsent } from './ad-filter.js'

export async function adContext(env, settings) {
  const bot = botId(settings)
  if (!env.verifiedWebhook || !env.D1 || !bot) return null
  const config = await readAdConfig(env.D1).catch(() => null)
  return { d1: env.D1, bot, config, ai: env.AI, active: !!(env.AI && config?.enabled) }
}

export async function privacyNotice({ tg, ads, t }, uid, automatic = false) {
  if (!ads) return
  const state = await consentState(ads.d1, ads.bot, uid)
  if (automatic && state) return
  const kb = []
  if (ads.active && state?.choice !== 'yes') kb.push([{ text: t('ads.allow'), callback_data: 'ads:yes' }])
  kb.push([{ text: t('ads.deny'), callback_data: 'ads:no' }])
  const result = await tg.sendMsg({
    chatId: uid, kb,
    text: t('ads.notice') + '\n\n' + t(!ads.active ? 'ads.off' : state?.choice === 'yes' ? 'ads.yes' : 'ads.no'),
  })
  if (result?.ok && !state) {
    await ads.d1.prepare("INSERT OR IGNORE INTO ad_consent(bot_id,user_id,choice,since) VALUES(?,?,'asked',unixepoch())")
      .bind(ads.bot, uid).run()
  }
}

export async function handleAdCallback(q, { tg, ads, t }, isAdmin, groupId) {
  const uid = q.from.id
  const { chat, message_id: msgId } = q.message
  const answer = text => tg.answerCb({ id: q.id, text })
  if (!ads) return answer(t('ads.off'))
  const choice = /^ads:(yes|no)$/.exec(q.data)?.[1]
  if (choice && chat.type === 'private' && chat.id === uid) {
    if (!ads.active && choice === 'yes') return answer(t('ads.off'))
    await setConsent(ads.d1, ads.bot, uid, choice)
    await answer(t('ads.' + choice))
    return tg.editText({ chatId: uid, msgId, text: t('ads.' + choice), kb: [] })
  }
  const review = /^ads:review:(\d+):(normal|ad)$/.exec(q.data)
  if (!review || !isAdmin || chat.id !== groupId) return answer(t('cb.noPermission'))
  const recorded = await reviewAd(ads.d1, Number(review[1]), review[2])
  if (!recorded) return answer(t('ads.closed'))
  const text = t('ads.reviewed', { label: t('ads.' + review[2]) })
  await answer(text)
  return tg.editText({ chatId: groupId, msgId, text, kb: [] })
}

export async function pendingAdInput(ads, uid, msg) {
  if (!ads?.active) return null
  const state = await consentState(ads.d1, ads.bot, uid)
  return state?.choice === 'yes' && msg.date >= state.since ? adInput(msg) : null
}

// Decide before any admin topic or card can be created.
export async function holdAd({ tg, ads, t }, uid, input) {
  if (!ads?.active) return false
  const state = await consentState(ads.d1, ads.bot, uid)
  if (!state) await privacyNotice({ tg, ads, t }, uid, true)
  if (!input || state?.choice !== 'yes' || input.date < state.since) return false
  const { verdict, id } = await classifyAd(ads, input.text, {
    bot: ads.bot, uid, mid: input.mid, date: input.date,
  })
  if (verdict === 'duplicate') return true
  if (!['suspect', 'ad', 'scam'].includes(verdict)) return false
  await ads.d1.prepare(`INSERT OR IGNORE INTO ad_inbox
    (check_id,bot_id,user_id,message_id,preview,message_type,verdict) VALUES(?,?,?,?,?,?,?)`)
    .bind(id, ads.bot, uid, input.mid, input.text, input.type || 'text', verdict).run()
  return true
}
