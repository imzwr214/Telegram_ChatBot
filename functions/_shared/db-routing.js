import { DEFAULT_SETTINGS } from './db-settings.js'

const AUTO_REPAIR_INTERVAL_MS = 10 * 60 * 1000
let localAutoRepairAt = 0

export async function resolveActiveDb({ kv, d1Store, hyperdriveStore }) {
  // Prefer Hyperdrive marker when Hyperdrive is bound (strongly consistent).
  if (hyperdriveStore) {
    try {
      await hyperdriveStore.initSchema()
      const fromHyperdrive = await hyperdriveStore.getSetting('ACTIVE_DB')
      if (fromHyperdrive === 'kv' || fromHyperdrive === 'd1' || fromHyperdrive === 'hyperdrive') return fromHyperdrive
    } catch (e) {
      console.error('resolve active db from Hyperdrive failed:', e)
    }
  }

  // Prefer D1 marker when D1 is bound (strongly consistent).
  if (d1Store) {
    try {
      await d1Store.initSchema()
      const fromD1 = await d1Store.getSetting('ACTIVE_DB')
      if (fromD1 === 'kv' || fromD1 === 'd1' || fromD1 === 'hyperdrive') return fromD1
    } catch (e) {
      console.error('resolve active db from D1 failed:', e)
    }
  }

  // Fallback to KV marker (legacy / no D1 / no Hyperdrive).
  const fromKv = await kv.get('config:active_db')
  if (fromKv === 'kv' || fromKv === 'd1' || fromKv === 'hyperdrive') return fromKv

  return 'kv'
}

export async function autoRepairDb({ kv, kvStore, d1Store, hyperdriveStore }, force = false) {
  const now = Date.now()
  if (!force && now - localAutoRepairAt < 60000) return
  localAutoRepairAt = now

  try {
    const active = await resolveActiveDb({ kv, d1Store, hyperdriveStore })
    const store = active === 'd1' ? d1Store : active === 'hyperdrive' ? hyperdriveStore : kvStore
    if (!store) throw new Error('Active database is not bound')
    const marker = '__AUTO_REPAIR_LAST'
    const last = active === 'kv' ? await kv.get('db:auto_repair:last') : await store.getSetting(marker)
    if (!force && last && now - Number(last) < AUTO_REPAIR_INTERVAL_MS) return

    if (d1Store) {
      await d1Store.initSchema()
    }

    // Initialize Hyperdrive schema
    if (hyperdriveStore) {
      await hyperdriveStore.initSchema()
    }

    const settings = Object.entries(DEFAULT_SETTINGS).filter(([key]) => key !== 'ACTIVE_DB')
    if (active === 'kv') {
      const current = await kv.get(settings.map(([key]) => `setting:${key}`), { type: 'text' })
      for (const [key, defVal] of settings) {
        if (current.get(`setting:${key}`) == null) await kvStore.setSetting(key, defVal)
      }
    } else if (active === 'd1') {
      const existing = new Set((await d1Store.all('SELECT key FROM settings')).map(r => r.key))
      for (const [key, defVal] of settings) if (!existing.has(key)) await d1Store.setSetting(key, defVal)
    } else {
      for (const [key, defVal] of settings) if (await store.getSetting(key) === null) await store.setSetting(key, defVal)
    }

    if (active === 'd1') {
      await d1Store.exec('UPDATE users SET is_verified=COALESCE(is_verified,0), is_blocked=COALESCE(is_blocked,0), is_permanent_block=COALESCE(is_permanent_block,0) WHERE is_verified IS NULL OR is_blocked IS NULL OR is_permanent_block IS NULL')
      await d1Store.exec('DELETE FROM thread_map WHERE NOT EXISTS (SELECT 1 FROM users WHERE users.user_id=thread_map.user_id AND users.thread_id=thread_map.thread_id)')
      await d1Store.exec('INSERT INTO thread_map(thread_id,user_id) SELECT u.thread_id,u.user_id FROM users u WHERE u.thread_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM thread_map t WHERE t.thread_id=u.thread_id AND t.user_id=u.user_id) ON CONFLICT(thread_id) DO UPDATE SET user_id=excluded.user_id')
    }

    // Hyperdrive: ensure data consistency
    if (active === 'hyperdrive') {
      if (hyperdriveStore.dbType === 'postgres') {
        await hyperdriveStore.exec(
          "UPDATE users SET is_verified=COALESCE(is_verified,0), is_blocked=COALESCE(is_blocked,0), is_permanent_block=COALESCE(is_permanent_block,0) WHERE is_verified IS NULL OR is_blocked IS NULL OR is_permanent_block IS NULL",
        )
        await hyperdriveStore.exec('DELETE FROM thread_map WHERE user_id NOT IN (SELECT user_id FROM users)')
        await hyperdriveStore.exec(
          'INSERT INTO thread_map(thread_id,user_id) SELECT thread_id,user_id FROM users WHERE thread_id IS NOT NULL ON CONFLICT(thread_id) DO UPDATE SET user_id=EXCLUDED.user_id',
        )
      } else {
        // MySQL variant
        await hyperdriveStore.exec(
          "UPDATE users SET is_verified=COALESCE(is_verified,0), is_blocked=COALESCE(is_blocked,0), is_permanent_block=COALESCE(is_permanent_block,0)",
        )
        await hyperdriveStore.exec('DELETE FROM thread_map WHERE user_id NOT IN (SELECT user_id FROM users)')
        await hyperdriveStore.exec(
          'INSERT INTO thread_map(thread_id,user_id) SELECT thread_id,user_id FROM users WHERE thread_id IS NOT NULL ON DUPLICATE KEY UPDATE user_id=VALUES(user_id)',
        )
      }
    }

    if (active === 'kv') {
      const users = await kvStore.getAllUsersRaw()
      const expected = new Map(users.filter(u => u?.thread_id).map(u => [`thread:${u.thread_id}`, String(u.user_id)]))
      const keys = [...expected.keys()]
      for (let i = 0; i < keys.length; i += 100) {
        const current = await kv.get(keys.slice(i, i + 100), { type: 'text' })
        for (const [key, value] of current) if (value !== expected.get(key)) await kv.put(key, expected.get(key))
      }
    }

    if (active === 'kv') await kv.put('db:auto_repair:last', String(now), { expirationTtl: 86400 })
    else await store.setSetting(marker, String(now))
  } catch (e) {
    console.error('autoRepair:', e)
  }
}

export async function switchDbStore({ kv, kvStore, d1Store, hyperdriveStore }, target) {
  if (target !== 'kv' && target !== 'd1' && target !== 'hyperdrive') throw new Error('Invalid target')
  if ((target === 'd1') && !d1Store) throw new Error('D1 not bound')
  if (target === 'hyperdrive' && !hyperdriveStore) throw new Error('Hyperdrive not bound')

  // Keep KV marker for backward compatibility.
  await kv.put('config:active_db', target)

  // Keep settings marker in KV store too.
  await kvStore.setSetting('ACTIVE_DB', target).catch(() => {})

  // Keep settings marker in D1 as source-of-truth when available.
  if (d1Store) {
    await d1Store.initSchema()
    await d1Store.setSetting('ACTIVE_DB', target)
  }

  // Keep settings marker in Hyperdrive as source-of-truth when available.
  if (hyperdriveStore) {
    await hyperdriveStore.initSchema()
    await hyperdriveStore.setSetting('ACTIVE_DB', target)
  }
}

export async function syncDbData({ kvStore, d1Store, hyperdriveStore }, from, to) {
  const src = from === 'kv' ? kvStore : (from === 'd1' ? d1Store : hyperdriveStore)
  const dst = to === 'kv' ? kvStore : (to === 'd1' ? d1Store : hyperdriveStore)
  if (!src || !dst) throw new Error('Store not available')

  if (to === 'd1') await d1Store.initSchema()
  if (to === 'hyperdrive') await hyperdriveStore.initSchema()

  // Settings
  const settings = await src.getAllSettings()
  for (const [k, v] of Object.entries(settings)) await dst.setSetting(k, v)

  // Users
  for (const u of await src.getAllUsersRaw()) {
    if (to === 'd1') {
      // A migration must preserve verification and moderation state.
      await d1Store.exec(
        `INSERT INTO users(user_id,username,first_name,last_name,language_code,thread_id,is_verified,is_blocked,is_permanent_block,block_reason,blocked_by,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(user_id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name,last_name=excluded.last_name,
           language_code=excluded.language_code,thread_id=excluded.thread_id,is_verified=excluded.is_verified,is_blocked=excluded.is_blocked,
           is_permanent_block=excluded.is_permanent_block,block_reason=excluded.block_reason,blocked_by=excluded.blocked_by,created_at=excluded.created_at`,
        u.user_id, u.username ?? null, u.first_name ?? null, u.last_name ?? null, u.language_code ?? null,
        u.thread_id ?? null, Number(u.is_verified) ? 1 : 0, Number(u.is_blocked) ? 1 : 0,
        Number(u.is_permanent_block) ? 1 : 0, u.block_reason ?? null, u.blocked_by ?? null, u.created_at || new Date().toISOString(),
      )
      if (u.thread_id) await d1Store.exec('INSERT OR REPLACE INTO thread_map(thread_id,user_id) VALUES(?,?)', u.thread_id, u.user_id)
    } else await dst.upsertUser(u)
  }

  // Whitelist
  const wl = await src.getWhitelistRaw()
  for (const e of wl) {
    if (to === 'd1') {
      await d1Store.exec(
        'INSERT OR REPLACE INTO whitelist(user_id,reason,added_by,created_at) VALUES(?,?,?,?)',
        e.user_id, e.reason || '', e.added_by || '', e.created_at || new Date().toISOString(),
      )
    } else if (to === 'hyperdrive') {
      await hyperdriveStore.exec(
        'INSERT INTO whitelist(user_id,reason,added_by,created_at) VALUES($1,$2,$3,$4) ON CONFLICT(user_id) DO UPDATE SET reason=EXCLUDED.reason,added_by=EXCLUDED.added_by,created_at=EXCLUDED.created_at',
        e.user_id, e.reason || '', e.added_by || '', e.created_at || new Date().toISOString(),
      )
    } else {
      await kvStore.kv.put(`whitelist:${e.user_id}`, JSON.stringify({
        user_id: e.user_id,
        reason: e.reason || '',
        added_by: e.added_by || '',
        created_at: e.created_at || new Date().toISOString(),
      }))
    }
  }

  // Messages
  const msgs = await src.getAllMsgsRaw()
  if (to === 'd1') {
    for (const m of msgs) {
      await d1Store.exec(
        `INSERT OR IGNORE INTO messages(id,user_id,direction,content,message_type,telegram_message_id,created_at)
         VALUES(?,?,?,?,?,?,?)`,
        m.id, m.user_id, m.direction, m.content || '', m.message_type || 'text',
        m.telegram_message_id || null, m.created_at || new Date().toISOString(),
      )
    }
  } else if (to === 'hyperdrive') {
    for (const m of msgs) {
      await hyperdriveStore.exec(
        `INSERT INTO messages(id,user_id,direction,content,message_type,telegram_message_id,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO NOTHING`,
        m.id, m.user_id, m.direction, m.content || '', m.message_type || 'text',
        m.telegram_message_id || null, m.created_at || new Date().toISOString(),
      )
    }
  } else {
    for (const m of msgs) {
      await kvStore.kv.put(`msg:${m.user_id}:${m.id}`, JSON.stringify({
        id: m.id,
        user_id: m.user_id,
        direction: m.direction,
        content: m.content || '',
        message_type: m.message_type || 'text',
        telegram_message_id: m.telegram_message_id || null,
        created_at: m.created_at || new Date().toISOString(),
      }))
    }
  }

  const recent = await src.getAllRecentRaw()
  if (to === 'd1') {
    for (const r of recent) {
      await d1Store.exec(
        'INSERT OR REPLACE INTO recent_convs(user_id,last_message,last_direction,last_at) VALUES(?,?,?,?)',
        r.user_id, r.last_message || '', r.last_direction || 'incoming', r.last_at || new Date().toISOString(),
      )
    }
  } else if (to === 'hyperdrive') {
    for (const r of recent) {
      await hyperdriveStore.exec(
        'INSERT INTO recent_convs(user_id,last_message,last_direction,last_at) VALUES($1,$2,$3,$4) ON CONFLICT(user_id) DO UPDATE SET last_message=EXCLUDED.last_message,last_direction=EXCLUDED.last_direction,last_at=EXCLUDED.last_at',
        r.user_id, r.last_message || '', r.last_direction || 'incoming', r.last_at || new Date().toISOString(),
      )
    }
  } else {
    for (const r of recent) {
      await kvStore.kv.put(`recent:${r.user_id}`, JSON.stringify({
        user_id: r.user_id,
        last_message: r.last_message || '',
        last_direction: r.last_direction || 'incoming',
        last_at: r.last_at || new Date().toISOString(),
      }))
    }
  }

  const editMappings = typeof src.getAllAdminEditMappingsRaw === 'function'
    ? await src.getAllAdminEditMappingsRaw()
    : []
  if (typeof dst.saveAdminEditMapping === 'function') {
    for (const item of editMappings || []) {
      await dst.saveAdminEditMapping({
        admin_group_id: item.admin_group_id,
        admin_thread_id: item.admin_thread_id,
        admin_message_id: item.admin_message_id,
        target_user_id: item.target_user_id,
        copied_user_message_id: item.copied_user_message_id,
        message_type: item.message_type || 'other',
        created_at: item.created_at || new Date().toISOString(),
      })
    }
  }

  // Web users
  const wu = await src.getAllWebUsersRaw()
  if (to === 'd1') {
    for (const u of wu) {
      await d1Store.exec(
        `INSERT OR REPLACE INTO web_users(id,username,password_hash,totp_secret,totp_enabled,is_admin,created_at)
         VALUES(?,?,?,?,?,?,?)`,
        u.id, u.username, u.password_hash,
        u.totp_secret || null, u.totp_enabled ? 1 : 0,
        u.is_admin ? 1 : 0, u.created_at || new Date().toISOString(),
      )
    }
  } else if (to === 'hyperdrive') {
    for (const u of wu) {
      await hyperdriveStore.exec(
        `INSERT INTO web_users(id,username,password_hash,totp_secret,totp_enabled,is_admin,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET
           username=EXCLUDED.username,
           password_hash=EXCLUDED.password_hash,
           totp_secret=EXCLUDED.totp_secret,
           totp_enabled=EXCLUDED.totp_enabled,
           is_admin=EXCLUDED.is_admin`,
        u.id, u.username, u.password_hash,
        u.totp_secret || null, u.totp_enabled ? 1 : 0,
        u.is_admin ? 1 : 0, u.created_at || new Date().toISOString(),
      )
    }
  } else {
    for (const u of wu) {
      await kvStore.kv.put(`webuser:${u.username.toLowerCase()}`, JSON.stringify(u))
      await kvStore.kv.put(`webuser_id:${u.id}`, JSON.stringify(u))
    }
  }
}
