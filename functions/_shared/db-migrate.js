// Server-side, authenticated KV -> D1 cutover. Values never leave the app.
import { DEFAULT_SETTINGS } from './db-settings.js'

const PAUSE = '__KV_MIGRATION_PAUSE_UNTIL'
const WAIT_MS = 65_000
const LEASE_MS = 5 * 60_000
const tables = ['users','thread_map','messages','recent_convs','whitelist','admin_edit_mappings','web_users']
const countSql = 'SELECT ' + tables.map(t => `(SELECT COUNT(*) FROM ${t}) AS ${t}`).join(',') +
  ',(SELECT COUNT(*) FROM users WHERE is_verified=1) AS verified,(SELECT COUNT(*) FROM users WHERE is_blocked=1) AS blocked,(SELECT COUNT(*) FROM users WHERE is_permanent_block=1) AS permanent_blocked'

const flag = v => v === true || v === 1 || v === '1' ? 1 : 0
const str = v => v == null ? null : String(v)
const id = v => {
  const n = Number(v)
  if (!Number.isSafeInteger(n) || n === 0) throw new Error('Invalid numeric identifier in stored data')
  return n
}
const nullableId = v => v == null || v === '' ? null : id(v)

async function snapshot(kv) {
  const prefixes = ['setting:','user:','msg:','recent:','whitelist:','editmap:','webuser:']
  const keys = []
  let cursor
  do {
    const page = await kv.list({ limit: 1000, ...(cursor ? { cursor } : {}) })
    keys.push(...page.keys.map(k=>k.name).filter(k=>prefixes.some(p=>k.startsWith(p))))
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
  const values = new Map()
  for (let i=0;i<keys.length;i+=100) {
    const batch = await kv.get(keys.slice(i,i+100), { type:'text', cacheTtl:30 })
    for (const [k,v] of batch) {
      if (v == null) throw new Error('KV snapshot changed; retry after traffic settles')
      values.set(k,v)
    }
  }
  if (values.size !== keys.length) throw new Error('Incomplete KV snapshot')
  const group = prefix => [...values].filter(([k])=>k.startsWith(prefix)).map(([k,v])=> {
    try { return [k,JSON.parse(v)] } catch { throw new Error('Invalid stored '+prefix+' record; migration stopped') }
  })
  const settings = {...DEFAULT_SETTINGS}
  for (const [k,v] of values) if (k.startsWith('setting:')) settings[k.slice(8)] = v
  if (!settings.BOT_TOKEN || !settings.WEBHOOK_URL) throw new Error('Required bot configuration is missing; migration stopped')
  settings.ACTIVE_DB = 'kv'
  const users = group('user:').map(([k,u])=>({
    user_id:id(u.user_id),username:str(u.username),first_name:str(u.first_name),last_name:str(u.last_name),language_code:str(u.language_code),
    thread_id:nullableId(u.thread_id),is_verified:flag(u.is_verified),is_blocked:flag(u.is_blocked),is_permanent_block:flag(u.is_permanent_block),
    block_reason:str(u.block_reason),blocked_by:str(u.blocked_by),created_at:str(u.created_at)
  }))
  const thread_map = users.filter(u=>u.thread_id!=null).map(u=>({thread_id:u.thread_id,user_id:u.user_id}))
  if (new Set(thread_map.map(u=>u.thread_id)).size!==thread_map.length) throw new Error('Duplicate thread mapping; migration stopped')
  const messages = group('msg:').map(([k,m])=>({
    id:String(m.id),user_id:id(m.user_id),direction:str(m.direction),content:m.content==null?'':String(m.content),
    message_type:str(m.message_type)||'text',telegram_message_id:nullableId(m.telegram_message_id),created_at:str(m.created_at)
  }))
  const recent_convs = group('recent:').map(([k,u])=>({user_id:id(u.user_id),last_message:str(u.last_message)||'',last_direction:str(u.last_direction)||'incoming',last_at:str(u.last_at)}))
  const whitelist = group('whitelist:').map(([k,u])=>({user_id:id(u.user_id),reason:str(u.reason)||'',added_by:str(u.added_by)||'',created_at:str(u.created_at)}))
  const admin_edit_mappings = group('editmap:').map(([k,m])=>({
    id:String(m.admin_group_id)+':'+id(m.admin_message_id),admin_group_id:String(m.admin_group_id),admin_thread_id:nullableId(m.admin_thread_id),
    admin_message_id:id(m.admin_message_id),target_user_id:id(m.target_user_id),copied_user_message_id:id(m.copied_user_message_id),
    message_type:str(m.message_type)||'other',created_at:str(m.created_at)
  }))
  // The username key is the canonical login record. Stale ID-only indexes must not become new accounts.
  const web_users = group('webuser:').map(([k,u])=>{
    if (!u.id || !u.username || !u.password_hash || k!=='webuser:'+String(u.username).toLowerCase()) throw new Error('Invalid canonical web account; migration stopped')
    return {id:String(u.id),username:String(u.username),password_hash:String(u.password_hash),totp_secret:str(u.totp_secret),totp_enabled:flag(u.totp_enabled),is_admin:flag(u.is_admin),created_at:str(u.created_at)}
  })
  if (new Set(web_users.map(u=>u.id)).size!==web_users.length) throw new Error('Duplicate web account ID; migration stopped')
  return {settings:Object.entries(settings).map(([key,value])=>({key,value:String(value)})),users,thread_map,messages,recent_convs,whitelist,admin_edit_mappings,web_users}
}

function insertStatements(d1, name, rows) {
  if (!rows.length) return []
  const cols=Object.keys(rows[0])
  const sql=`INSERT ${name==='settings'?'OR REPLACE ':''}INTO ${name}(${cols.join(',')}) SELECT ${cols.map(c=>`json_extract(value,'$.${c}')`).join(',')} FROM json_each(?)`
  const stmts=[]
  for(let i=0;i<rows.length;i+=80) stmts.push(d1.prepare(sql).bind(JSON.stringify(rows.slice(i,i+80))))
  return stmts
}

export async function migrateKvToD1(kv,d1,authenticatedUserId,{waitMs=WAIT_MS}={}) {
  const now=Date.now(), expires=String(now+LEASE_MS)
  const active = await d1.prepare("SELECT value FROM settings WHERE key='ACTIVE_DB'").first()
  if (active?.value && active.value!=='kv') throw new Error('D1 is already active; migration refused')
  const existing = await d1.prepare(countSql).first()
  if (tables.some(t=>Number(existing[t])!==0)) throw new Error('D1 already contains business data; no data was overwritten')
  const acquired = await d1.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(settings.value AS INTEGER)<=? RETURNING value").bind(PAUSE,expires,now).first()
  if (acquired?.value!==expires) throw new Error('Another migration is in progress')
  let imported=false, activated=false, markerChanged=false, firstMarker=null
  try {
    firstMarker=await kv.get('config:active_db')
    // The 503 gate makes Telegram retry new requests; allow outstanding requests and KV caches to drain.
    await new Promise(resolve=>setTimeout(resolve,waitMs))
    const data=await snapshot(kv)
    if (!data.web_users.some(u=>u.id===String(authenticatedUserId)&&u.is_admin===1)) throw new Error('Sign in with a current administrator account before migrating')
    const counts=Object.fromEntries(tables.map(t=>[t,data[t].length]))
    counts.verified=data.users.filter(u=>u.is_verified===1).length
    counts.blocked=data.users.filter(u=>u.is_blocked===1).length
    counts.permanent_blocked=data.users.filter(u=>u.is_permanent_block===1).length
    await d1.batch(Object.entries(data).flatMap(([table,rows])=>insertStatements(d1,table,rows)))
    imported=true
    const got=await d1.prepare(countSql).first()
    if (Object.keys(counts).some(k=>Number(got[k])!==counts[k])) throw new Error('Migration verification failed; original KV remains active')
    if (Date.now()+15_000>=Number(expires)) throw new Error('Migration lease expired; retry')
    // KV remains intact. Only the routing pointer changes. D1 wins while it is healthy.
    await kv.put('config:active_db','d1')
    markerChanged=true
    await d1.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('ACTIVE_DB','d1')").run()
    activated=true
    // Legacy pointer is best-effort and must not undo a successful cutover.
    try { await kv.put('setting:ACTIVE_DB','d1') } catch {}
    return counts
  } catch (error) {
    // Never delete copied records, even if activation returned an ambiguous error.
    // If D1's marker is confirmed still KV, restore the KV routing pointer.
    if (!activated && markerChanged) {
      try {
        const latest = await d1.prepare("SELECT value FROM settings WHERE key='ACTIVE_DB'").first()
        if (latest?.value==='kv') {
          if (firstMarker==null) await kv.delete('config:active_db'); else await kv.put('config:active_db',firstMarker)
        }
      } catch {}
    }
    throw new Error('KV to D1 migration did not complete. Original KV retained. '+
      (imported?'Copied D1 data was also retained for safe inspection. ':'')+
      (error?.message?.startsWith('D1_ERROR')?'Database operation failed.':String(error?.message||'Migration error')))
  } finally {
    await d1.prepare('DELETE FROM settings WHERE key=? AND value=?').bind(PAUSE,expires).run().catch(()=>{})
  }
}
