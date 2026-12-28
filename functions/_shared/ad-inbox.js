import { err, j } from './auth.js'
import { getOrCreateThread, isProtectedAdminUid } from './bot.js'
import { botId } from './ad-filter.js'
import { createBotT } from './bot-i18n.js'
import { TG } from './tg.js'

export async function handleInbox(request, env, db, admin, t) {
  if (Number(admin.is_admin) !== 1) return err(t('auth.unauthorized'), 403)
  const d1 = env.D1
  const settings = await db.getAllSettings()
  const bot = botId(settings)
  if (!d1 || !bot) return err(t('ads.invalid'), 400)
  if (request.method === 'GET') {
    const before = Number(new URL(request.url).searchParams.get('before') || Number.MAX_SAFE_INTEGER)
    if (!Number.isSafeInteger(before) || before < 1) return err(t('ads.invalid'), 400)
    const { results } = await d1.prepare(`SELECT id,user_id,preview,verdict,created FROM ad_inbox
      WHERE bot_id=? AND id<? ORDER BY id DESC LIMIT 21`).bind(bot, before).all()
    const response = j({ items: results.slice(0, 20), more: results.length > 20 })
    response.headers.set('Cache-Control', 'private, no-store')
    return response
  }
  if (request.method !== 'POST' || !request.headers.get('Authorization')?.startsWith('Bearer ')) {
    return err(t('auth.unauthorized'), 403)
  }
  const { id, action } = await request.json().catch(() => null) || {}
  if (!Number.isSafeInteger(id) || !['release', 'block', 'allow', 'delete'].includes(action)) {
    return err(t('ads.invalid'), 400)
  }
  // Claim the row before any Telegram side effect. A second click cannot deliver twice.
  const row = await d1.prepare(`UPDATE ad_inbox SET busy_until=unixepoch()+120
    WHERE id=? AND bot_id=? AND busy_until<=unixepoch() RETURNING *`).bind(id, bot).first()
  if (!row) return err(t('inbox.busy'), 409)
  const uid = row.user_id
  let completed = false
  try {
    const user = action === 'delete' ? null : await db.getUser(uid)
    if (!user && action !== 'delete') return err(t('inbox.missing'), 409)
    if (action === 'block') {
      if (isProtectedAdminUid(uid, settings)) return err(t('auth.unauthorized'), 403)
      if (!user.is_blocked) await db.blockUser(uid, t('users.reason.webUi'), admin.id, false)
    } else if (action === 'allow') {
      if (user.is_blocked) return err(t('inbox.blocked'), 409)
      if (settings.WHITELIST_ENABLED !== 'true') return err(t('inbox.whitelist'), 409)
      if (!await db.isWhitelisted(uid)) await db.addToWhitelist(uid, t('users.reason.webUi'), admin.id)
    } else if (action === 'release') {
      if (user.is_blocked) return err(t('inbox.blocked'), 409)
      const groupId = Number(settings.FORUM_GROUP_ID)
      if (!Number.isSafeInteger(groupId) || groupId >= 0) return err(t('ads.invalid'), 400)
      const tg = new TG(settings.BOT_TOKEN)
      const tid = await getOrCreateThread(tg, db, { ...user, id: uid }, groupId, env.KV, createBotT(settings.BOT_LOCALE))
      if (!tid) return err(t('inbox.failed'), 502)
      const copy = await tg.copyMsg({ chatId: groupId, fromChatId: uid, msgId: row.message_id, threadId: tid })
      if (!copy.ok) return err(t('inbox.failed'), 502)
      await db.addMsg({ userId: uid, direction: 'incoming', content: row.preview,
        messageType: row.message_type, telegramMessageId: row.message_id }).catch(() => {})
    }
    const review = { release: 'normal', block: 'ad', allow: 'normal', delete: 'deleted' }[action]
    await d1.batch([
      d1.prepare('UPDATE ad_checks SET review=? WHERE id=?').bind(review, row.check_id),
      d1.prepare('DELETE FROM ad_inbox WHERE id=? AND bot_id=?').bind(id, bot),
    ])
    completed = true
    return j({ ok: true })
  } catch {
    return err(t('inbox.failed'), 502)
  } finally {
    if (!completed) await d1.prepare('UPDATE ad_inbox SET busy_until=0 WHERE id=? AND bot_id=?')
      .bind(id, bot).run().catch(() => {})
  }
}
