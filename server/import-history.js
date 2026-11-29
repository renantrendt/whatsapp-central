// Copies old chat history into this app's database, for example the history of an
// iPhone backup converted on the Mac (the phone's database can only be written by
// this app). Existing rows win: a message already stored is kept as it is, and a chat
// keeps its name, state and newest message. Nothing is sent to WhatsApp.
import fs from 'node:fs/promises'
import path from 'node:path'

const EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
  'application/pdf': 'pdf',
}
const KINDS = new Set(['text', 'image', 'video', 'audio', 'contact', 'location', 'document', 'sticker'])
const ACCOUNT = /^[a-z0-9]{3,40}$/
const CHAT = /^[0-9A-Za-z.:_-]{1,80}@(s\.whatsapp\.net|lid|g\.us)$/
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : null)
const int = (v) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0)
const safeId = (id) => String(id).replace(/[^A-Za-z0-9_-]/g, '')

export function importHistory(store, hub, { account, chat, messages }) {
  if (!ACCOUNT.test(String(account)) || !chat || !CHAT.test(String(chat.id))) throw new Error('bad import')
  if (!Array.isArray(messages) || messages.length > 5000) throw new Error('bad import')
  const db = store.db
  const send = CHAT.test(String(chat.send_jid)) ? chat.send_jid : chat.id
  const isGroup = chat.id.endsWith('@g.us') ? 1 : 0
  const known = db.prepare('SELECT 1 FROM messages WHERE account = ? AND id = ? LIMIT 1')
  const insert = db.prepare(`INSERT INTO messages (account, chat_id, id, from_me, sender, sender_name, ts, kind, text,
      thumb, mime, file_name, deleted, raw) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT (account, chat_id, id) DO NOTHING`)
  let added = 0
  let last = null
  hub.quietly(() => {
    const exists = !!db.prepare('SELECT 1 FROM chats WHERE account = ? AND id = ?').get(account, chat.id)
    for (const m of messages) {
      const id = str(m.id, 80)
      if (!id || !KINDS.has(m.kind) || known.get(account, id)) continue
      const ts = int(m.ts)
      const r = insert.run(account, chat.id, id, m.from_me ? 1 : 0, str(m.sender, 80), str(m.sender_name, 200), ts,
        m.kind, str(m.text, 65536) || '', str(m.thumb, 60000), str(m.mime, 100), str(m.file_name, 300),
        m.deleted ? 1 : 0, str(m.raw, 2000))
      added += r.changes
      if (r.changes && (!last || ts >= last.ts)) last = { ts, text: m.kind === 'text' ? str(m.text, 2000) || '' : '', fromMe: m.from_me ? 1 : 0 }
    }
    if (!exists) {
      if (!last) return
      db.prepare(`INSERT OR IGNORE INTO chats (account, id, send_jid, name, is_group, archived, unread, last_ts,
          last_text, last_from_me, seen_ts) VALUES (?,?,?,?,?,?,0,?,?,?,?)`)
        .run(account, chat.id, send, str(chat.name, 200) || '', isGroup, chat.archived ? 1 : 0, last.ts, last.text, last.fromMe, last.ts)
    } else {
      db.prepare("UPDATE chats SET name = ? WHERE account = ? AND id = ? AND (name IS NULL OR name = '')")
        .run(str(chat.name, 200) || '', account, chat.id)
      if (last) {
        db.prepare(`UPDATE chats SET last_ts = ?, last_text = ?, last_from_me = ?, seen_ts = MAX(seen_ts, ?)
            WHERE account = ? AND id = ? AND last_ts < ?`)
          .run(last.ts, last.text, last.fromMe, last.ts, account, chat.id, last.ts)
      }
    }
  })
  return { added }
}

// The file of an imported photo, video, voice message or document. Only for a message
// already in the database, saved under the name the media route looks for.
export async function importMedia(store, dataDir, { account, id, buffer }) {
  if (!ACCOUNT.test(String(account)) || !id || !buffer?.length) throw new Error('bad import')
  const row = store.db.prepare('SELECT mime FROM messages WHERE account = ? AND id = ? LIMIT 1').get(account, String(id))
  if (!row) throw new Error('unknown message')
  const base = (row.mime || '').split(';')[0].trim()
  const dir = path.join(dataDir, 'media', account)
  const file = path.join(dir, `${safeId(id)}.${EXT[base] || 'bin'}`)
  await fs.mkdir(dir, { recursive: true })
  try {
    await fs.access(file)
    return { saved: false }
  } catch {}
  await fs.writeFile(file, buffer)
  return { saved: true }
}

// A media file already on disk for this message, in any account's media folder.
export async function savedMedia(store, dataDir, account, chatId, id) {
  if (!id) return null
  const row = store.db.prepare('SELECT mime, file_name FROM messages WHERE account = ? AND chat_id = ? AND id = ?')
    .get(String(account), String(chatId), String(id))
  if (!row) return null
  const mime = (row.mime || 'application/octet-stream').split(';')[0].trim()
  const name = `${safeId(id)}.${EXT[mime] || 'bin'}`
  const root = path.join(dataDir, 'media')
  const dirs = await fs.readdir(root).catch(() => [])
  for (const d of [String(account), ...dirs]) {
    if (!ACCOUNT.test(d)) continue
    const file = path.join(root, d, name)
    if (await fs.stat(file).then((st) => st.isFile()).catch(() => false)) return { file, mime, fileName: row.file_name }
  }
  return null
}
