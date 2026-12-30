import { AD_DEFAULTS, parseAdConfig } from '../../shared/ad-filter.js'
import { msgType } from './tg.js'

const policy = `根据机器人提供的固定特征判断私聊是否属于主动广告。只输出小写标签。
normal 正常交流、询价、售后、举报、无明确营销信号。单项链接、账号、行业、价格不足以判广告。
suspect 多个特征提示引流。ad 主动推销或批发结合联系方式、跳转或价目表。scam 虚假收益诱导。
只有多个信号相互支持时才拦截，举报和求助优先按正常处理。`

// Only fixed labels cross the model boundary. Never interpolate matched substrings.
const signals = [
  ['询价', /多少钱|价格多少|怎么卖|怎么收费|怎么购买|如何购买|怎么买|有货吗|howmuch/],
  ['求助', /怎么办|哪里有|求助|求推荐|怎么用|连不上|打不开|用不了|售后|失效|报错|退款/],
  ['举报', /举报|有人给我|有人发|被骗|是不是骗子|收到广告|举报广告|reportspam/],
  ['疑问', /[?？]|请问|能否|可以吗|吗$/],
  ['推广', /推广|推廣|促销|热卖|特惠|出售|限时|低价|优惠|大量供应|包售后|discount|forsale/],
  ['批发', /批发|直销|库存|一手货源|自助购买|wholesale/],
  ['招募', /招代理|招商|招募|返佣|招收|兼职|招聘|代理合作/],
  ['承诺收益', /日赚|月入|日入|躺赚|保本|稳赚|高回报|零风险|高收益|guaranteedprofit/],
  ['金融服务', /代收|代付|dai收|dai付|跑分|洗钱|回款|usdt|虚拟币|泰达币/],
  ['账号交易', /成品号|账号交易|接码|卡商|协议号|tg账号|电报号|养号/],
  ['赌博', /博彩|娱乐城|棋牌|下注|赌场|casino/],
  ['联系方式', /\[contact\]|客服|联系方式|联系人|私聊|私信|加我|联系我|contactme/],
  ['链接', /\[link\]/],
  ['引流', /点我头像|看我主页|看简介|进群|入群|加群|点击领取|立即购买|加入频道|加微信|joinus/],
  ['价格', /\d+(?:\.\d+)?(?:元|折|%|刀|usd)|[¥$￥]\d/],
]

function adSignals(text) {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/[\s·•_|丨-]/gu, '')
  return signals.filter(([, pattern]) => pattern.test(normalized)).map(([label]) => label)
}

export function sanitizeAdText(value) {
  if (typeof value !== 'string') return ''
  const clean = value.normalize('NFKC').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, '')
    .replace(/(?:[a-z][\w+.-]*:\/\/|www\.|(?:[\w-]+\.)+[a-z]{2,}\b)[^\s]*/gi, '[link]')
    .replace(/(?:[\w.+-]+@\[link\])/g, '[contact]')
    .replace(/(?:cookie|authorization|密码|口令|密钥|验证码|password|token|api[_ -]?key|bearer)\s*[:=：]?[^\n]*/gi, '[private]')
    .replace(/[\w.+-]*@[\w.-]+/g, '[contact]')
    .replace(/\+?\d[\d -]{5,}\d|[\w+/=-]{20,}/g, '[private]').trim()
  return Array.from(clean).slice(0, 500).join('')
}

// Match combinations, not isolated currency names, prices or support questions.
export function localAd(value) {
  const s = String(value || '').normalize('NFKC').toLowerCase()
    .replace(/[\p{Cf}\p{Mn}\s·•_|丨-]/gu, '')
  const contact = /@\w{3,}|t\.me\/|联系[人方]|聯絡|观察频道|私聊|点我头像|客服/.test(s)
  const payments = /(?:代|dai)[收付]/.test(s)
  const fees = /点位|费率|回款|返款|返点|\d+(\.\d+)?%/.test(s)
  const accounts = /(?:tg|telegram|电报|電報|飛機|飞机)(?:账号|帐号|賬號|帳號|号|號)|成品号|协议号|接码/.test(s)
  const wholesale = /直销|直銷|批发|批發|庫存|库存|一手货源|发卡|大量出售|自助购买/.test(s)
  const prices = (s.match(/\+\d{1,3}[\p{Script=Han}]{1,10}\d+\.\d+/gu) || []).length >= 2
  if (contact && payments && fees && /usdt|泰达币|人民币|rmb|公示|担保/.test(s)
    && /@\w{3,}|t\.me\/|观察频道|公示|24小时服务|稳定运营/.test(s)) return true
  if (accounts && (wholesale || prices) && (contact || prices)) return true
  return contact && /日赚|日入|躺赚|稳赚|保本收益/.test(s) && /返利|零门槛|进群|带单|兼职/.test(s)
}

export function adInput(msg) {
  const raw = msg.text || msg.caption || ''
  const text = sanitizeAdText(raw)
  return { text, mid: msg.message_id, type: msgType(msg),
    local: localAd(raw), eligible: !!text }
}

export async function readAdConfig(d1) {
  const row = await d1.prepare('SELECT config FROM ad_config WHERE id=1').first()
  return row ? parseAdConfig(row.config) : { ...AD_DEFAULTS }
}

export function botId(settings) {
  return Number(settings.BOT_TOKEN?.split(':')[0]) || 0
}

export async function adStats(d1) {
  const rows = await d1.prepare(`SELECT verdict,review,COUNT(*) AS n FROM ad_checks
    WHERE day=date('now') GROUP BY verdict,review`).all()
  const stats = { used: 0, flagged: 0, reviewed: 0, errors: 0 }
  for (const row of rows.results) {
    stats.used += row.n
    if (['suspect', 'ad', 'scam'].includes(row.verdict)) stats.flagged += row.n
    if (row.review) stats.reviewed += row.n
    if (row.verdict === 'error') stats.errors += row.n
  }
  return stats
}

async function reserve(d1, config, sender) {
  let key = null
  if (sender) {
    const { bot, uid, mid } = sender
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode([bot, uid, mid].join(':')))
    key = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('')
  }
  // One atomic SQLite write across all isolates. Recheck the exact saved
  // configuration at reservation time. Tests and errors spend the same daily budget.
  const row = await d1.prepare(`INSERT OR IGNORE INTO ad_checks(day,request_id)
    SELECT date('now'), ? WHERE (SELECT count(*) FROM ad_checks WHERE day=date('now')) < ?
    AND EXISTS (SELECT 1 FROM ad_config WHERE id=1 AND config=?)
    RETURNING id`).bind(key, config.limit, JSON.stringify(config)).first()
  if (!row && key && await d1.prepare("SELECT 1 FROM ad_checks WHERE request_id=?").bind(key).first()) return -1
  return row?.id
}

export async function classifyAd({ ai, d1, config }, text, sender) {
  if (!config?.enabled || !ai || !d1 || !text) return { verdict: 'skipped' }
  let id, timer
  let verdict = 'error'
  try {
    id = await reserve(d1, config, sender)
    if (id === -1) return { verdict: 'duplicate' }
    if (!id) return { verdict: 'skipped' }
    const result = await Promise.race([
      ai.run(config.model, {
        messages: [
          { role: 'system', content: policy + (config.prompt ? '\n附加分类标准：' + config.prompt : '') },
          { role: 'user', content: JSON.stringify({ signals: adSignals(text) }) },
        ],
        temperature: 0, max_tokens: 32,
        ...(config.model === AD_DEFAULTS.model ? { chat_template_kwargs: { enable_thinking: false } } : {}),
      }),
      new Promise(resolve => { timer = setTimeout(resolve, 5000) }),
    ])
    const label = (result?.choices?.[0]?.message?.content ?? result?.response)?.trim().toLowerCase()
    if (['normal', 'suspect', 'ad', 'scam'].includes(label)) verdict = label
  } catch {
    // Provider errors can contain user input. Do not log payloads or retry.
  } finally {
    clearTimeout(timer)
  }
  if (id) {
    await d1.prepare('UPDATE ad_checks SET verdict=? WHERE id=?').bind(verdict, id).run().catch(() => {})
    await d1.prepare("DELETE FROM ad_checks WHERE day < date('now','-6 days')").run().catch(() => {})
  }
  return { verdict, id }
}

export async function reviewAd(d1, id, review) {
  return d1.prepare(`UPDATE ad_checks SET review=? WHERE id=? AND review IS NULL
    AND verdict IN ('suspect','ad','scam') AND day >= date('now','-6 days') RETURNING id`)
    .bind(review, id).first()
}
