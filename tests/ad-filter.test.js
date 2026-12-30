import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { AD_DEFAULTS, AD_MODELS } from '../shared/ad-filter.js'
import { D1_SCHEMA } from '../functions/_shared/db-d1.js'
import { handleInbox } from '../functions/_shared/ad-inbox.js'
import { DB } from '../functions/_shared/db.js'
import { onRequest } from '../functions/api/[[path]].js'
import { processUpdate } from '../functions/_shared/bot.js'
import { TG } from '../functions/_shared/tg.js'
import { adStats, classifyAd, localAd, readAdConfig, sanitizeAdText, setConsent } from '../functions/_shared/ad-filter.js'
import { handleAdSettings } from '../functions/_shared/ad-settings.js'

function fixture(t) {
  const sql = new DatabaseSync(':memory:')
  sql.exec(D1_SCHEMA)
  t.after(() => sql.close())
  const d1 = {
    async batch(statements) { return Promise.all(statements.map(s => s.run())) },
    prepare(query) {
      const stmt = sql.prepare(query)
      let args = []
      return {
        bind(...params) { args = params; return this },
        async first() { return stmt.get(...args) },
        async run() { return stmt.run(...args) },
        async all() { return { results: stmt.all(...args) } },
      }
    },
  }
  const calls = [], telegram = [], store = new Map()
  const ai = { async run(model, input) { calls.push({ model, input }); return { choices: [{ message: { content: 'ad' } }] } } }
  const config = { ...AD_DEFAULTS, enabled: true }
  const enable = (c = config) => sql.prepare('INSERT OR REPLACE INTO ad_config VALUES(1,?)').run(JSON.stringify(c))
  const settings = {
    // The process-wide limiter sees the same synthetic sender across all fixtures.
    MAX_MESSAGES_PER_MINUTE: '500',
    BOT_TOKEN: String(42), WEBHOOK_SECRET: crypto.randomUUID(), ADMIN_IDS: '17', FORUM_GROUP_ID: '-51',
    VERIFICATION_ENABLED: 'true', WHITELIST_ENABLED: 'true', CAPTCHA_TYPE: 'math',
  }
  const user = { thread_id: 33, is_verified: 1 }
  const db = {
    getAllSettings: async () => settings, upsertUser: async () => {}, getUser: async () => user,
    isWhitelisted: async () => false, addMsg: async () => {},
    getVerify: async () => store.get('verify'),
    setVerify: async (_, v) => store.set('verify', { ...v, expires_at: Date.now() + 60000 }),
    delVerify: async () => store.delete('verify'), setUserVerified: async () => { user.is_verified = 1 },
  }
  const env = {
    D1: d1, AI: ai, _db: db, verifiedWebhook: true,
    KV: { get: async k => store.get(k), put: async (k, v) => store.set(k, v), delete: async k => store.delete(k) },
  }
  t.mock.method(TG.prototype, 'call', async (method, body) => {
    telegram.push({ method, body })
    return { ok: true, result: { message_id: 980 + telegram.length } }
  })
  const chat = { id: 11, type: 'private' }
  const from = { id: 11, username: 'DO_NOT_SEND' }
  let n = 0
  const msg = (text, extra) => processUpdate({ message: {
    message_id: ++n, chat, from, text, date: Math.floor(Date.now()/1000), ...extra,
  } }, env)
  const cb = (data, uid = 11, target = chat) => processUpdate({ callback_query: {
    id: String(++n), data, from: { id: uid }, message: { chat: target, message_id: n },
  } }, env)
  const api = async (method, body, auth = true) => {
    const request = new Request('https://example.org/api/ad-filter', {
      method, body: JSON.stringify(body), headers: auth ? { Authorization: 'Bearer ' + crypto.randomUUID() } : {},
    })
    return handleAdSettings(request, env, db, k => k)
  }
  const inbox = async (action, id = 1, admin = 1) => handleInbox(new Request('https://example.org/api/ad-inbox', {
    method: action ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + crypto.randomUUID() },
    body: action ? JSON.stringify({ action, id }) : undefined,
  }), env, db, { is_admin: admin, id: 17 }, k => k)
  return { inbox, ai, d1, sql, db, env, api, msg, cb, telegram, user, store, settings, config, enable, calls }
}

test('default off, admin endpoint validates costs, allowed models, cap, test and disable', async t => {
  const f = fixture(t)
  const { api, config, d1, calls } = f
  assert.deepEqual(await readAdConfig(d1), AD_DEFAULTS)
  assert.equal((await (await api('GET')).json()).ready, true)
  await f.msg('test')
  assert.equal((await api('POST', { text: 'test', acknowledgeCost: true })).status, 400)
  assert.equal((await api('PUT', { config }, false)).status, 403)
  assert.equal((await api('PUT', { config })).status, 400)
  for (const v of [{ limit: 501 }, { limit: 0 }, { model: 'custom' }, { enabled: 'true' }, { prompt: 'a'.repeat(301) }]) {
    assert.equal((await api('PUT', { config: { ...config, ...v }, acknowledgeCost: true })).status, 400)
  }
  assert.equal(calls.length, 0)
  config.model = Object.keys(AD_MODELS)[1]
  config.prompt = 'shop'
  assert.equal((await api('PUT', { config, acknowledgeCost: true })).status, 200)
  assert.equal((await (await api('POST', { text: 'sample', acknowledgeCost: true })).json()).verdict, 'ad')
  assert.equal(calls[0].model, config.model)
  assert.match(calls[0].input.messages[0].content, /shop/)
  assert.equal((await api('PUT', { config: AD_DEFAULTS })).status, 200)
  await f.msg('test again')
  assert.equal(calls.length, 1)
})

test('daily cap holds under concurrent calls, deduplication, revocation, midnight and stale config', async t => {
  const { ai, d1, sql, config, enable, calls } = fixture(t)
  config.limit = 4
  enable()
  const ctx = { ai, d1, config }
  const sender = { bot: 42, uid: 11, mid: 1, date: Math.floor(Date.now()/1000) + 2 }
  await setConsent(d1, 42, 11, 'yes')
  await Promise.all(Array.from({ length: 5 }, () => classifyAd(ctx, 'test', sender)))
  assert.equal(calls.length, 1)
  await setConsent(d1, 42, 11, 'no')
  await classifyAd(ctx, 'test', { ...sender, mid: 2 })
  assert.equal(calls.length, 1)
  await Promise.all(Array.from({ length: 10 }, () => classifyAd(ctx, 'test')))
  assert.equal(calls.length, 4)
  assert.equal((await adStats(d1)).used, 4)
  sql.exec("UPDATE ad_checks SET day=date('now','-1 day')")
  await classifyAd(ctx, 'after midnight')
  enable(AD_DEFAULTS)
  await classifyAd(ctx, 'disabled')
  assert.equal(calls.length, 5)
})

test('ordinary message, masking, consent, withdrawal and admin-only review', async t => {
  const { msg, cb, calls, telegram, enable, d1, inbox } = fixture(t)
  enable()
  await msg('/start')
  await msg('no consent')
  assert.equal(calls.length, 0)
  assert.equal(telegram.some(x => x.body.text?.includes('/privacy')), false)
  assert.equal(JSON.stringify(telegram).includes('ads:yes'), false)
  await msg('/privacy')
  assert.ok(telegram.some(x => x.body.text?.includes('/privacy')))
  assert.equal(telegram.at(-1).body.reply_markup.inline_keyboard.flat()[0].callback_data, 'ads:yes')
  await cb('ads:yes', 99)
  await msg('still no consent')
  assert.equal(calls.length, 0)
  await cb('ads:yes')
  await msg('广告 https://example.org/private @someone 13700000000')
  assert.equal(calls.length, 1)
  assert.doesNotMatch(JSON.stringify(calls[0]), /DO_NOT_SEND|example.org|someone|137000/)
  assert.equal(calls[0].input.max_tokens, 32)
  assert.equal(telegram.filter(x => x.method === 'copyMessage').length, 2)
  assert.equal((await inbox(null, 1, 0)).status, 403)
  assert.equal((await inbox('release', 1, 0)).status, 403)
  const { items } = await (await inbox()).json()
  assert.deepEqual(items.map(x => x.verdict), ['ad'])
  assert.doesNotMatch(items[0].preview, /example.org|someone|137000/)
  const results = await Promise.all([inbox('release', items[0].id), inbox('release', items[0].id)])
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
  assert.equal((await adStats(d1)).reviewed, 1)
  await cb('ads:no')
  await msg('withdrawn')
  assert.equal(calls.length, 1)
  assert.equal(telegram.filter(x => x.method === 'copyMessage').length, 4)
})

test('first message is checked only after verification, caption only, never media', async t => {
  const { enable, cb, msg, user, calls, store, telegram } = fixture(t)
  enable()
  user.is_verified = 0
  await cb('ads:yes')
  user.thread_id = null
  await msg(undefined, { photo: [{ file_id: 'FILE' }], caption: '推广 @example' })
  assert.equal(calls.length, 0)
  assert.doesNotMatch(store.get('pending:11'), /example|FILE/)
  await cb('v:' + store.get('verify').answer)
  assert.equal(calls.length, 1)
  assert.equal(telegram.filter(x => x.body.chat_id === -51).length, 0)
  assert.match(calls[0].input.messages[1].content, /推广/)
  assert.ok(!store.has('pending:11'))
})

test('verification without consent never prompts or invokes AI', async t => {
  const { enable, cb, msg, user, calls, store, telegram, sql } = fixture(t)
  enable()
  user.is_verified = 0
  await msg('hello')
  await cb('v:' + store.get('verify').answer)
  assert.equal(calls.length, 0)
  assert.equal(sql.prepare('SELECT count(*) AS n FROM ad_consent').get().n, 0)
  assert.equal(JSON.stringify(telegram).includes('ads:yes'), false)
  assert.equal(telegram.filter(x => x.method === 'copyMessage').length, 1)
  assert.equal(sql.prepare('SELECT count(*) AS n FROM ad_inbox').get().n, 0)
})

test('verification cannot reopen consent, including revoked pending messages', async t => {
  const { enable, cb, msg, user, calls, store } = fixture(t)
  enable()
  user.is_verified = 0
  await cb('ads:yes')
  await msg('推广')
  await cb('ads:no')
  await cb('v:' + store.get('verify').answer)
  assert.equal(calls.length, 0)
})

test('whitelist does not skip screening, indirect inputs and missing AI do not invoke the provider', async t => {
  const { enable, cb, msg, calls, settings, db, env } = fixture(t)
  enable()
  await cb('ads:yes')
  db.isWhitelisted = async () => true
  await msg('whitelisted')
  assert.equal(calls.length, 1)
  db.isWhitelisted = async () => false
  settings.MESSAGE_FILTER_RULES = JSON.stringify([{ type: 'text', value: 'blocked' }])
  await msg('blocked')
  await msg('ignored', { forward_origin: {} })
  await msg(undefined, { photo: [] })
  env.verifiedWebhook = false
  await msg('no webhook secret')
  env.verifiedWebhook = true
  env.AI = null
  await msg('no AI')
  assert.equal(calls.length, 1)
})

test('provider failure and malformed output do not suppress ordinary messages', async t => {
  const { enable, cb, msg, ai, telegram, d1 } = fixture(t)
  enable()
  await cb('ads:yes')
  ai.run = async () => { throw new Error('mock') }
  await msg('error')
  ai.run = async () => ({ response: 'ad <unexpected>' })
  await msg('invalid')
  ai.run = async () => ({ response: 'normal' })
  await msg('normal')
  assert.equal(telegram.filter(x => x.method === 'copyMessage').length, 3)
  assert.equal((await d1.prepare('SELECT count(*) AS n FROM ad_inbox').first()).n, 0)
  assert.deepEqual(await adStats(d1), { used: 3, flagged: 0, reviewed: 0, errors: 2 })
  assert.equal(Array.from(sanitizeAdText('字'.repeat(700))).length, 500)
})

test('timeout is counted and never retried', async t => {
  const { d1, config, enable } = fixture(t)
  enable()
  let tries = 0
  const ai = { run() { tries++; return new Promise(() => {}) } }
  const result = await classifyAd({ ai, d1, config }, 'slow')
  assert.equal(result.verdict, 'error')
  assert.equal(tries, 1)
  assert.equal((await adStats(d1)).used, 1)
})

test('settings route rejects unauthenticated and non-admin requests before reading AI config', async t => {
  const { env, store, calls } = fixture(t)
  for (const method of ['ensureDefaultAdmin', 'autoRepair', 'getSetting']) {
    t.mock.method(DB.prototype, method, async () => null)
  }
  t.mock.method(DB.prototype, 'getWebUserById', async () => ({ is_admin: 0 }))
  const url = 'https://example.org/api/ad-filter'
  const session = crypto.randomUUID()
  store.set('sess:' + session, JSON.stringify({ userId: 77, exp: Date.now() + 60000 }))
  for (const method of ['GET', 'PUT', 'POST']) {
    const request = new Request(url, { method })
    assert.equal((await onRequest({ request, env })).status, 401)
    request.headers.set('Authorization', 'Bearer ' + session)
    assert.equal((await onRequest({ request, env })).status, 403)
  }
  assert.equal(calls.length, 0)
})

test('failed verified copy does not report success', async t => {
  const { enable, cb, msg, user, ai, store, telegram } = fixture(t)
  enable()
  await cb('ads:yes')
  ai.run = async () => ({ response: 'normal' })
  user.is_verified = 0
  await msg('promotion')
  t.mock.method(TG.prototype, 'copyMsg', async () => ({ ok: false }))
  await cb('v:' + store.get('verify').answer)
  assert.equal(TG.prototype.copyMsg.mock.callCount(), 1)
  assert.equal(telegram.at(-1).body.chat_id, 11)
  assert.match(telegram.at(-1).body.text, /失败/)
})

test('all positive verdicts go to the inbox without any group interaction, including new users', async t => {
  const { ai, enable, cb, msg, telegram, user, inbox } = fixture(t)
  enable()
  user.thread_id = null
  await cb('ads:yes')
  for (const label of ['suspect', 'scam', 'ad']) {
    ai.run = async () => ({ response: label })
    await msg('sample')
  }
  assert.deepEqual((await (await inbox()).json()).items.map(x => x.verdict), ['ad', 'scam', 'suspect'])
  assert.equal(telegram.filter(x => x.body.chat_id === -51).length, 0)
})

test('review actions are scoped, silent and retain the row on failure', async t => {
  const { enable, cb, msg, telegram, inbox, db, settings } = fixture(t)
  enable()
  await cb('ads:yes')
  for (let i = 0; i < 3; i++) await msg('sample')
  const events = []
  db.blockUser = async uid => events.push(['block', uid])
  db.addToWhitelist = async uid => events.push(['allow', uid])
  settings.ADMIN_IDS = '11,17'
  assert.equal((await inbox('block')).status, 403)
  settings.ADMIN_IDS = '17'
  settings.WHITELIST_ENABLED = 'false'
  assert.equal((await inbox('allow', 2)).status, 409)
  settings.WHITELIST_ENABLED = 'true'
  assert.equal((await inbox('delete', 3)).status, 200)
  assert.equal((await inbox('allow', 2)).status, 200)
  assert.equal((await inbox('block')).status, 200)
  assert.deepEqual(events, [['allow', 11], ['block', 11]])
  assert.equal((await (await inbox()).json()).items.length, 0)
  assert.equal(telegram.filter(x => x.body.chat_id === -51).length, 0)
})

test('failed release retains entry and a different bot cannot see it', async t => {
  const { enable, cb, msg, inbox, settings } = fixture(t)
  enable()
  await cb('ads:yes')
  await msg('sample')
  t.mock.method(TG.prototype, 'copyMsg', async () => ({ ok: false }))
  assert.equal((await inbox('release')).status, 502)
  assert.equal((await (await inbox()).json()).items.length, 1)
  settings.BOT_TOKEN = String(43)
  assert.equal((await (await inbox()).json()).items.length, 0)
  assert.equal((await inbox('release')).status, 409)
})

test('a new sender only creates a topic upon explicit release', async t => {
  const { enable, cb, msg, inbox, telegram, db, user } = fixture(t)
  enable()
  user.thread_id = null
  db.setUserThread = async (_, tid) => { user.thread_id = tid }
  t.mock.method(TG.prototype, 'createTopic', async () => ({ ok: true, result: { message_thread_id: 71 } }))
  await cb('ads:yes')
  await msg('sample')
  assert.equal(user.thread_id, null)
  assert.equal((await inbox('release')).status, 200)
  assert.equal(user.thread_id, 71)
  const copies = telegram.filter(x => x.method === 'copyMessage')
  assert.equal(copies.length, 1)
  assert.equal(copies[0].body.message_thread_id, 71)
  assert.equal(copies[0].body.from_chat_id, 11)
})

test('unconsented first-message payment spam stays silent across verification and later sends', async t => {
  const { enable, cb, msg, user, calls, store, telegram, inbox } = fixture(t)
  enable()
  user.thread_id = null
  user.is_verified = 0
  const promo = '公开公示100万 USDT｜值得信赖的d a i收dai付品牌\ndai收点位：5% 回款支持 RMB 联系人 @example'
  await msg(promo)
  await cb('v:' + store.get('verify').answer)
  await msg(promo.replaceAll('dai', '代'))
  await cb('ads:no')
  await msg(undefined, { caption: '全球TG账号，一手机房直销，百万库存 +62 印尼 0.27 +91 印度 0.23 客服 @example', photo: [{}] })
  const { items } = await (await inbox()).json()
  assert.deepEqual(items.map(x => x.verdict), ['local', 'local', 'local'])
  assert.equal(calls.length, 0)
  assert.equal(telegram.some(x => x.body.chat_id === -51), false)
  assert.equal(JSON.stringify(telegram).includes('ads:yes'), false)
  assert.equal((await inbox('delete', items[0].id)).status, 200)
})

test('individual currency names, quotations and service questions do not trigger local ad labels', () => {
  for (const text of ['VPS可以用USDT付款吗？', '我举报有人推销TG账号', '手续费5%吗？', '怎么联系售后？', '代理收不到消息']) {
    assert.equal(localAd(text), false)
  }
})

test('without consent or a provider, only locally matched ads are held, including whitelist traffic', async t => {
  const { enable, env, db, msg, calls, inbox, telegram, settings } = fixture(t)
  enable()
  env.AI = undefined
  db.isWhitelisted = async () => true
  const promo = '全球TG账号 一手直销 +62 印尼 0.27 +91 印度 0.23 购买 @example'
  await msg(promo)
  await msg('VPS 可以用 USDT 吗？')
  settings.VERIFICATION_ENABLED = 'false'
  db.isWhitelisted = async () => false
  await msg(promo, { forward_origin: {} })
  await msg('代收有手续费吗？')
  assert.equal(calls.length, 0)
  assert.deepEqual(telegram.filter(x => x.method === 'copyMessage').map(x => x.body.message_id), [2, 4])
  assert.deepEqual((await (await inbox()).json()).items.map(x => x.verdict), ['local', 'local'])
})

test('local ad matching covers text beyond the preview and does not bill a model call', async t => {
  const { enable, cb, msg, calls, inbox, telegram } = fixture(t)
  enable()
  await cb('ads:yes')
  await msg('字'.repeat(510) + '全球ＴＧ账\u200b号 批发 库存 @example')
  assert.equal(calls.length, 0)
  assert.equal((await (await inbox()).json()).items[0].verdict, 'local')
  assert.equal(telegram.some(x => x.body.chat_id === -51), false)
})
