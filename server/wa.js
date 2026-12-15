// Uma conta de WhatsApp ligada como "aparelho conectado" (o mesmo mecanismo do
// WhatsApp Web). As chaves de acesso ficam na pasta authDir, só neste Mac.
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import QRCode from 'qrcode'
import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  Browsers,
  fetchLatestWaWebVersion,
  downloadMediaMessage,
  assertMediaContent,
  jidNormalizedUser,
  extractSyncdPatches,
  decodeSyncdSnapshot,
  decodePatches,
  newLTHashState,
  S_WHATSAPP_NET,
} from 'baileys'
import { parseContent, rawOf, fromRaw, toSeconds } from './parse.js'
import { prettyNumber } from './hub.js'
import { noDiag } from './diag.js'

const debug = !!process.env.WC_DEBUG

// The event recorder (see diag.js). Set by the first account created.
let diagRef = noDiag
// Library warnings and errors are counted by their text. A few are recorded in
// full. Every number in the text becomes "#": some warnings carry a contact's
// phone number, and the same warning then counts under one name.
function note(level, a) {
  const text = a.filter((x) => typeof x === 'string').pop()
  if (!text) return
  const msg = text.replace(/\d+/g, '#')
  diagRef.count('-', `${level}: ${msg.slice(0, 70)}`)
  if (/failed to sync|app state|App state|giving up|keep alive|timed out/.test(msg)) {
    const o = a.find((x) => x && typeof x === 'object') || {}
    const err = String(o.error || o.err?.message || o.trace || '').replace(/\d{8,}/g, '<n>').slice(0, 100)
    diagRef.log('-', 'lib', { level, m: msg.slice(0, 100), name: o.name, code: o.statusCode, err: err || undefined })
  }
}
// Short text for the recorder: no long numbers (they could be phone numbers).
// Short numbers stay, since quotas and times in seconds are the point.
const brief = (v) => {
  let t = ''
  try {
    t = typeof v === 'string' ? v : JSON.stringify(v)
  } catch {}
  return String(t || '').replace(/\d{11,}/g, '<n>').slice(0, 400)
}
// Top-level stanza types this app or the library answers. Any other type is
// recorded, because an unanswered type makes the server hold messages back.
const KNOWN_TAGS = new Set([
  'iq', 'message', 'receipt', 'notification', 'ack', 'ib', 'success', 'failure',
  'stream:error', 'call', 'presence', 'chatstate', 'status', 'xmlstreamend',
])

// The WhatsApp Web version sent when connecting. WhatsApp refuses a version it
// considers too old (code 405, "client outdated"), so the version is read again
// from web.whatsapp.com before each connection. A version read in the last 10
// minutes is reused, so a reconnect soon after a read does not read it again.
// When the read fails (for example, while the network is down), the last version
// read from WhatsApp is used, and the next connection tries the read again.
// When its read fails, Baileys answers with the version built into it. That one
// is never kept: WhatsApp refuses it once it is old.
export function versionSource(read = fetchLatestWaWebVersion, now = Date.now) {
  let version = null
  let readAt = 0
  let refused = false
  return {
    async get() {
      if (version && !refused && now() - readAt < 10 * 60 * 1000) return version
      try {
        // A time limit, so that a slow web.whatsapp.com does not hold up the connection.
        const v = await read({ signal: AbortSignal.timeout(10000) })
        if (v?.isLatest && Array.isArray(v.version)) {
          version = v.version
          readAt = now()
          refused = false
        }
      } catch {}
      return version || undefined
    },
    // Minutes since the version in use was read from WhatsApp; null when none was
    // read, so Baileys' built-in version is sent.
    age() {
      return version ? Math.round((now() - readAt) / 60000) : null
    },
    // WhatsApp refused the version: the next connection reads it again.
    forget() {
      refused = true
    },
  }
}
const webVersion = versionSource()
const logger = {
  level: process.env.WC_TRACE_MATCH ? 'trace' : 'silent',
  child() {
    return logger
  },
  trace(...a) {
    // WC_TRACE_MATCH=text: print raw WhatsApp frames that contain this text, for diagnosis.
    const want = process.env.WC_TRACE_MATCH
    if (!want) return
    let line
    try {
      line = JSON.stringify(a)
    } catch {
      return
    }
    if (line.includes(want)) console.error('[wa trace]', line.slice(0, 600))
  },
  debug(...a) {
    // WC_TRACE=1: one line per event from the WhatsApp connection, for diagnosis.
    if (process.env.WC_TRACE) console.error('[wa debug]', JSON.stringify(a).slice(0, 300))
  },
  info() {},
  warn(...a) {
    note('warn', a)
    if (debug) console.warn('[wa]', ...a)
  },
  error(...a) {
    note('error', a)
    if (debug) console.error('[wa]', ...a)
  },
  fatal(...a) {
    console.error('[wa fatal]', ...a)
  },
}

const EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
  'application/pdf': 'pdf',
}

const skipJid = (jid) =>
  !jid || jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')

// Every chat's archive state as WhatsApp holds it now. WhatsApp keeps archive
// marks in its synced settings, in the group named "regular_low". This asks for
// the whole group: a full copy (snapshot) and the changes made after it. It only
// reads; the library's own sync progress is left as it is.
// Returns jid -> { archived, at }, where "at" is the time of the newest mark.
async function readArchiveStates(sock) {
  const getKey = async (keyId) => (await sock.authState.keys.get('app-state-sync-key', [keyId]))[keyId]
  const found = new Map()
  const take = (mutationMap) => {
    for (const m of Object.values(mutationMap)) {
      const [type, jid] = m.index || []
      const action = m.syncAction?.value?.archiveChatAction
      if (type !== 'archive' || !jid || !action) continue
      const at = toSeconds(m.syncAction.value.timestamp)
      const prev = found.get(jid)
      if (!prev || at >= prev.at) found.set(jid, { archived: !!action.archived, at })
    }
  }
  let state = null
  // A long list of changes comes in parts; 50 parts is far more than one account needs.
  for (let part = 0; part < 50; part++) {
    const res = await sock.query({
      tag: 'iq',
      attrs: { to: S_WHATSAPP_NET, xmlns: 'w:sync:app:state', type: 'set' },
      content: [{
        tag: 'sync',
        attrs: {},
        content: [{
          tag: 'collection',
          attrs: { name: 'regular_low', version: String(state ? state.version : 0), return_snapshot: String(!state) },
        }],
      }],
    })
    const got = (await extractSyncdPatches(res, {})).regular_low
    if (!got) break
    if (got.snapshot) {
      const r = await decodeSyncdSnapshot('regular_low', got.snapshot, getKey, undefined, false)
      state = r.state
      take(r.mutationMap)
    }
    if (!state) state = newLTHashState()
    if (got.patches.length) {
      const r = await decodePatches('regular_low', got.patches, state, getKey, {}, undefined, undefined, false)
      state = r.state
      take(r.mutationMap)
    }
    if (!got.hasMorePatches) break
  }
  return found
}

export class WaAccount {
  constructor({ id, dataDir, hub, store, onChange, diag }) {
    this.id = id
    this.hub = hub
    this.store = store
    this.diag = diag || noDiag
    diagRef = this.diag
    this.unknownTags = new Map()
    this.onChange = onChange
    this.authDir = path.join(dataDir, 'auth', id)
    this.mediaDir = path.join(dataDir, 'media', id)
    this.avatarDir = path.join(dataDir, 'avatars', id)
    this.avatarQueue = []
    this.avatarQueued = new Set()
    this.avatarBusy = false
    this.status = 'idle' // idle | connecting | qr | open | blocked | replaced
    this.qr = null
    this.me = null
    this.error = null
    this.sock = null
    this.starting = false
    this.retries = 0
    this.timer = null
    this.queue = Promise.resolve()
    this.lidCache = new Map()
    // When each chat's archive state last changed: sent from here or received from WhatsApp.
    this.archiveChangedAt = new Map() // chatId -> ms
    // Archive changes this app sent whose echo from the library has not come back yet.
    this.ownEchoes = new Map() // "chatId|archived" -> [ms]
    this.archiveCheckedAt = 0
    this.archiveTimer = null

    hub.setPusher(id, {
      archive: (chatId, archived, opts) => this.pushArchive(chatId, archived, opts),
      read: (chatId, count) => this.pushRead(chatId, count),
    })
  }

  view() {
    return {
      id: this.id,
      status: this.status,
      qr: this.qr,
      pairCode: this.pairCode || null,
      me: this.me,
      error: this.error,
    }
  }

  set(patch) {
    Object.assign(this, patch)
    this.onChange()
  }

  async isLinked() {
    try {
      const raw = await fs.readFile(path.join(this.authDir, 'creds.json'), 'utf8')
      const me = JSON.parse(raw).me
      if (me?.id && !this.me) this.me = prettyNumber(me.id)
      return !!me
    } catch {
      return false
    }
  }

  // Events are handled one at a time, in order. A step that never finishes would
  // block every message after it, so each step gets 60 seconds at most.
  enqueue(fn) {
    this.queue = this.queue
      .then(() => {
        let timer
        const limit = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('handler took over 60 s, skipped')), 60000)
        })
        return Promise.race([Promise.resolve().then(fn), limit]).finally(() => clearTimeout(timer))
      })
      .catch((e) => {
        if (debug || /over 60 s/.test(e?.message)) console.error(`[wa handler ${this.id}]`, e?.stack || e)
      })
  }

  async canon(jid, alt) {
    if (!jid) return null
    const j = jidNormalizedUser(jid)
    if (!j.endsWith('@lid')) return j
    if (alt && alt.endsWith('@s.whatsapp.net')) {
      const pn = jidNormalizedUser(alt)
      this.lidCache.set(j, pn)
      return pn
    }
    if (this.lidCache.has(j)) return this.lidCache.get(j)
    try {
      const pn = await this.sock?.signalRepository?.lidMapping?.getPNForLID(j)
      if (pn) {
        const n = jidNormalizedUser(pn)
        this.lidCache.set(j, n)
        return n
      }
    } catch {}
    return j
  }

  // phone: número só com dígitos para ligar por código em vez de QR code.
  async connect(phone) {
    if (process.env.WC_DEBUG_AVATAR) {
      const files = await fs.readdir(this.authDir).catch(() => [])
      console.log(`[avatar] tokens=${files.filter((f) => f.startsWith('tctoken')).length} files=${files.length}`)
    }
    if (phone !== undefined) {
      this.pairPhone = phone || null
      this.pairCode = null
    }
    // Called after a stop (for example, to switch between QR code and phone
    // number), connect starts the account again. When a connect that began
    // before the stop is still reading the keys and the version, that one goes on.
    this.stopped = false
    if (this.sock || this.starting) return
    this.starting = true
    clearTimeout(this.timer)
    try {
      await fs.mkdir(this.authDir, { recursive: true })
      const { state, saveCreds } = await useMultiFileAuthState(this.authDir)
      const version = await webVersion.get()
      // Disconnected or stopped while the keys and the version were being read:
      // no connection is opened. A Disconnect at that moment finds no connection
      // to close, so without this check the connection would open afterwards.
      if (this.stopped) return

      this.set({ status: 'connecting', error: null })
      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
        logger,
        // "Desktop" também no celular: com a identidade de navegador ("Chrome") o WhatsApp
        // não libera as fotos das pessoas, só as dos grupos.
        browser: Browsers.macOS('Desktop'),
        syncFullHistory: false,
        // false: o celular continua recebendo as notificações. WC_ONLINE=1 liga, para teste.
        markOnlineOnConnect: !!process.env.WC_ONLINE,
        generateHighQualityLinkPreview: false,
        getMessage: async (key) => {
          const row = this.store.findMessageById(this.id, key.id)
          return row?.raw ? fromRaw(row.raw).message : undefined
        },
      })
      this.sock = sock
      this.diag.log(this.id, 'conn', { s: 'connecting', versionAge: webVersion.age() })

      sock.ws.on('frame', (frame) => this.onFrame(sock, frame))
      sock.ws.on('CB:status', (node) => this.ackStatus(sock, node))
      // WhatsApp's limit on messages to new chats, when the server reports a change.
      sock.ev.on('message-capping.update', (p) => this.diag.log(this.id, 'newchat-cap', { info: brief(p) }))
      sock.ev.on('creds.update', saveCreds)
      sock.ev.on('connection.update', (u) => this.onConnection(sock, state, u))
      sock.ev.on('messaging-history.set', (h) => this.enqueue(() => this.onHistory(h)))
      sock.ev.on('messages.upsert', ({ messages, type }) => {
        this.diag.count(this.id, `upsert ${type}`, messages.length)
        if (debug) {
          for (const m of messages) {
            const c = m.message ? Object.keys(m.message).join(',') : '-'
            console.log(`[wa ${this.id}] upsert ${type} ${m.key?.remoteJid} stub=${m.messageStubType ?? ''} ${m.messageStubParameters?.[0] ?? ''} ${c}`)
          }
        }
        // "notify" = arrived while connected. "append" = WhatsApp held it and
        // delivered it after a reconnect; the hub decides whether it is still new.
        return this.enqueue(async () => {
          for (const m of messages) await this.onMessage(m, type === 'notify', type === 'append')
        })
      })
      sock.ev.on('messages.update', (updates) =>
        this.enqueue(async () => {
          for (const u of updates) await this.onMessageUpdate(u)
        })
      )
      // Read receipts of group messages. Only the user's own are used here:
      // they mean the user read the group on another device.
      sock.ev.on('message-receipt.update', (list) =>
        this.enqueue(async () => {
          for (const r of list || []) {
            if (!r?.receipt?.readTimestamp || !r.key?.remoteJid || !r.key.id || skipJid(r.key.remoteJid)) continue
            if (!this.isMe(sock, r.receipt.userJid)) continue
            this.readElsewhere(await this.canon(r.key.remoteJid, r.key.remoteJidAlt), r.key.id)
          }
        })
      )
      // Ligação chegando: o app do Mac abre a janela de ligações desse número.
      sock.ev.on('call', (list) => {
        for (const c of list || []) {
          if (c.status === 'offer') {
            this.hub.events.emit('event', { type: 'call', account: this.id, video: !!c.isVideo, group: !!c.isGroup })
          }
        }
      })
      sock.ev.on('messages.reaction', (list) =>
        this.enqueue(async () => {
          for (const r of list) await this.onReaction(r.key, r.reaction)
        })
      )
      sock.ev.on('chats.upsert', (chats) => this.enqueue(() => this.onChats(chats)))
      sock.ev.on('chats.update', (chats) => this.enqueue(() => this.onChats(chats)))
      sock.ev.on('contacts.upsert', (c) => this.enqueue(() => this.onContacts(c)))
      sock.ev.on('contacts.update', (c) => this.enqueue(() => this.onContacts(c)))
      sock.ev.on('groups.upsert', (g) => this.enqueue(() => this.onGroups(g)))
      sock.ev.on('groups.update', (g) => this.enqueue(() => this.onGroups(g)))
      sock.ev.on('lid-mapping.update', ({ lid, pn }) =>
        this.enqueue(() => {
          if (!lid || !pn) return
          const l = jidNormalizedUser(lid)
          const p = jidNormalizedUser(pn)
          this.lidCache.set(l, p)
          this.hub.mergeChat(this.id, l, p)
        })
      )
    } catch (e) {
      this.sock = null
      this.set({ status: 'idle', error: `Could not start: ${e.message}` })
    } finally {
      this.starting = false
    }
  }

  async onConnection(sock, state, { connection, lastDisconnect, qr, reachoutTimeLock }) {
    if (sock !== this.sock) return
    // WhatsApp's "reachout timelock": a restriction it puts on a number that
    // messages people it sees as strangers. One form removes every linked device.
    if (reachoutTimeLock) {
      this.diag.log(this.id, 'timelock', {
        active: !!reachoutTimeLock.isActive,
        type: reachoutTimeLock.enforcementType,
        ends: reachoutTimeLock.timeEnforcementEnds ? new Date(reachoutTimeLock.timeEnforcementEnds).toISOString() : undefined,
      })
    }
    if (qr) {
      if (this.pairPhone) {
        // Ligação por número: o WhatsApp devolve um código de 8 letras para digitar
        // no celular (Aparelhos conectados > Conectar com número de telefone).
        if (!this.pairCode) {
          try {
            const code = await sock.requestPairingCode(this.pairPhone)
            this.set({ status: 'code', pairCode: code, qr: null, error: null })
          } catch (e) {
            this.set({ status: 'idle', error: `Could not get a code: ${e.message}` })
          }
        }
      } else {
        const img = await QRCode.toDataURL(qr, { margin: 1, width: 320 })
        this.set({ status: 'qr', qr: img })
      }
    }
    if (connection === 'open') {
      this.retries = 0
      this.pairPhone = null
      this.pairCode = null
      this.diag.log(this.id, 'conn', { s: 'open' })
      // The number of this account, kept so that a later new login of the same
      // number can be matched to this account's chats (see mergeRelinked).
      const num = String(sock.user?.id || '').split('@')[0].split(':')[0]
      if (/^\d{8,}$/.test(num)) this.store.setSetting(`num:${this.id}`, num)
      // Ask WhatsApp whether this number is restricted and how much of its
      // new-chat quota is used. Both answers go to the recorder.
      setTimeout(() => {
        if (sock !== this.sock) return
        sock.fetchAccountReachoutTimelock?.().catch((e) => this.diag.log(this.id, 'timelock-query-failed', { err: brief(e?.message) }))
        sock.fetchNewChatMessageCap?.()
          .then((r) => this.diag.log(this.id, 'newchat-cap', { info: brief(r) }))
          .catch((e) => this.diag.log(this.id, 'newchat-cap-query-failed', { err: brief(e?.message) }))
      }, 8000)
      this.set({
        status: 'open',
        qr: null,
        error: null,
        me: prettyNumber(sock.user?.id || ''),
      })
      // Group names change rarely: reload them at most once an hour, not on every reconnect.
      if (Date.now() - (this.groupsAt || 0) > 3600 * 1000) {
        this.groupsAt = Date.now()
        this.enqueue(() => this.loadGroupNames())
      }
      // WhatsApp's archive marks: read again at most every 12 hours, 30 seconds
      // after connecting, once the messages held while offline have arrived.
      if (!this.archiveTimer && Date.now() - this.archiveCheckedAt > 12 * 3600 * 1000) {
        this.archiveTimer = setTimeout(() => {
          this.archiveTimer = null
          if (sock !== this.sock || this.status !== 'open') return
          this.archiveCheckedAt = Date.now()
          this.checkArchive(sock)
        }, 30000)
      }
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      this.sock = null
      const linked = !!state.creds.me
      // Why the connection ended. For a server stream error, the node it named
      // (for example the unanswered stanza: class, type and id).
      const why = lastDisconnect?.error?.data
      this.diag.log(this.id, 'conn', {
        s: 'close',
        code,
        m: String(lastDisconnect?.error?.message || '').slice(0, 60),
        node: why?.tag,
        ...(why?.attrs ? { class: why.attrs.class, type: why.attrs.type, id: why.attrs.id } : {}),
      })
      this.diag.flush()

      // WhatsApp refused the version as too old ("client outdated"): the next
      // connection reads the current version first.
      if (code === 405) webVersion.forget()

      if (code === DisconnectReason.loggedOut) {
        await fs.rm(this.authDir, { recursive: true, force: true })
        this.set({ status: 'idle', qr: null, me: null, error: 'This account was disconnected from the phone.' })
        return
      }
      if (code === DisconnectReason.forbidden) {
        this.set({ status: 'blocked', qr: null, error: 'WhatsApp refused this connection (code 403).' })
        return
      }
      if (code === DisconnectReason.connectionReplaced) {
        this.set({ status: 'replaced', qr: null, error: 'Another window opened this same session.' })
        return
      }
      if (this.stopped) {
        this.set({ status: 'idle', qr: null })
        return
      }
      if (!linked && code !== DisconnectReason.restartRequired) {
        // O QR code venceu sem ser lido. Para aqui até a pessoa pedir de novo.
        this.pairCode = null
        this.set({ status: 'idle', qr: null, error: 'The code expired.' })
        return
      }
      const wait = code === DisconnectReason.restartRequired ? 0 : Math.min(30000, 2000 * 2 ** this.retries++)
      this.set({ status: 'connecting', qr: null })
      this.timer = setTimeout(() => this.connect(), wait)
    }
  }

  async loadGroupNames() {
    try {
      const groups = await this.sock.groupFetchAllParticipating()
      this.hub.quietly(() => {
        for (const g of Object.values(groups)) {
          if (g?.id && g.subject) this.hub.chatInfo(this.id, g.id, { name: g.subject })
        }
      })
    } catch {}
  }

  async onHistory({ chats = [], contacts = [], messages = [], lidPnMappings = [] }) {
    for (const m of lidPnMappings) {
      if (m?.lid && m?.pn) this.lidCache.set(jidNormalizedUser(m.lid), jidNormalizedUser(m.pn))
    }
    const chatRows = []
    for (const c of chats) {
      if (skipJid(c.id)) continue
      const id = await this.canon(c.id, c.pnJid)
      chatRows.push({ id, c })
    }
    const msgRows = []
    const reactRows = []
    for (const m of messages) {
      const p = await this.translate(m)
      if (!p) continue
      msgRows.push(p)
      for (const r of m.reactions || []) {
        const who = await this.reactor(r.key, p.chatId)
        if (who && r.text) reactRows.push([p.chatId, p.id, who, r.text])
      }
    }
    this.hub.quietly(() => {
      this.saveContacts(contacts)
      for (const { id, c } of chatRows) {
        this.hub.chatInfo(this.id, id, {
          sendJid: jidNormalizedUser(c.id),
          name: c.name || undefined,
          archived: !!c.archived,
          unread: typeof c.unreadCount === 'number' ? c.unreadCount : undefined,
          markedUnread: c.unreadCount < 0 || c.markedAsUnread,
        })
      }
      for (const p of msgRows) this.hub.ingest(this.id, p, { live: false })
      for (const r of reactRows) this.hub.reaction(this.id, ...r)
    })
  }

  saveContacts(contacts) {
    for (const c of contacts) {
      for (const jid of [c.id, c.lid, c.phoneNumber]) {
        if (jid) this.hub.contact(this.id, jidNormalizedUser(jid), c.name, c.notify)
      }
    }
  }

  onContacts(contacts) {
    this.hub.quietly(() => this.saveContacts(contacts))
  }

  onGroups(groups) {
    for (const g of groups) {
      if (g?.id && g.subject) this.hub.chatInfo(this.id, g.id, { name: g.subject })
    }
  }

  async onChats(chats) {
    for (const c of chats) {
      if (skipJid(c.id)) continue
      const id = await this.canon(c.id, c.pnJid)
      const info = {}
      // This app's own archive change, sent back by the library, is skipped: it
      // is already here, and taken as a change made on the phone it would mark
      // the chat's messages as seen.
      if (typeof c.archived === 'boolean' && !this.takeEcho(id, c.archived)) {
        info.archived = c.archived
        this.archiveChangedAt.set(id, Date.now())
      }
      // Contagem positiva é ignorada: quem conta as novas é o próprio app.
      if (c.unreadCount === 0) info.unread = 0
      if (typeof c.unreadCount === 'number' && c.unreadCount < 0) info.markedUnread = true
      if (!Object.keys(info).length) continue
      if (!this.store.getChat(this.id, id)) continue
      this.hub.chatInfo(this.id, id, info)
    }
  }

  async translate(m) {
    const key = m?.key
    if (!key?.remoteJid || !key.id || skipJid(key.remoteJid)) return null
    const parsed = parseContent(m)
    if (!parsed) return null
    const chatId = await this.canon(key.remoteJid, key.remoteJidAlt)
    const isGroup = chatId.endsWith('@g.us')
    let sender = null
    if (!key.fromMe) sender = isGroup ? await this.canon(key.participant, key.participantAlt) : chatId
    const special = ['revoke', 'edit', 'reaction'].includes(parsed.kind)
    return {
      ...parsed,
      chatId,
      sendJid: jidNormalizedUser(key.remoteJid),
      id: key.id,
      fromMe: !!key.fromMe,
      sender,
      pushName: m.pushName || '',
      ts: toSeconds(m.messageTimestamp) || Math.floor(Date.now() / 1000),
      raw: special ? null : rawOf(m),
    }
  }

  // Quem reagiu, a partir da chave da própria reação.
  async reactor(key, chatId) {
    if (!key) return null
    if (key.fromMe) return 'me'
    if (chatId.endsWith('@g.us')) return this.canon(key.participant, key.participantAlt)
    return chatId
  }

  async onReaction(targetKey, reaction) {
    if (!targetKey?.remoteJid || !targetKey.id || skipJid(targetKey.remoteJid)) return
    const chatId = await this.canon(targetKey.remoteJid, targetKey.remoteJidAlt)
    const who = await this.reactor(reaction?.key, chatId)
    if (who) this.hub.reaction(this.id, chatId, targetKey.id, who, reaction.text || '')
  }

  async react(chatId, msgId, emoji) {
    if (!this.sock || this.status !== 'open') throw new Error('Account is offline.')
    const row = this.store.getMessage(this.id, chatId, msgId)
    if (!row?.raw) throw new Error('Message not found.')
    // Clicar no mesmo emoji de novo remove a reação.
    const next = this.store.getReaction(this.id, chatId, msgId, 'me') === emoji ? '' : emoji
    await this.sock.sendMessage(this.jidFor(chatId), { react: { text: next, key: fromRaw(row.raw).key } })
    this.hub.reaction(this.id, chatId, msgId, 'me', next)
  }

  // Foto de perfil: baixa uma vez, guarda no Mac e confere de novo a cada 7 dias.
  avatarFile(chatId) {
    const name = crypto.createHash('sha1').update(chatId).digest('hex')
    return path.join(this.avatarDir, `${name}.jpg`)
  }

  wantAvatar(chatId) {
    if (this.status !== 'open' || this.avatarQueued.has(chatId)) return
    const chat = this.store.getChat(this.id, chatId)
    if (!chat || Date.now() / 1000 - chat.avatar_checked < 7 * 86400) return
    this.avatarQueued.add(chatId)
    this.avatarQueue.push(chatId)
    this.pumpAvatars()
  }

  // Procura a foto pelos dois nomes que o WhatsApp dá a cada pessoa (o número e o
  // identificador interno "lid"), em tamanho pequeno e depois grande.
  async pictureUrl(chatId) {
    const send = this.jidFor(chatId)
    const ids = [send, chatId]
    try {
      const map = this.sock.signalRepository?.lidMapping
      for (const j of [send, chatId]) {
        if (j.endsWith('@s.whatsapp.net')) ids.push(await map?.getLIDForPN(j))
        if (j.endsWith('@lid')) ids.push(await map?.getPNForLID(j))
      }
    } catch {}
    const unique = [...new Set(ids.filter(Boolean).map((j) => jidNormalizedUser(j)))]
    let last = null
    for (const type of ['preview', 'image']) {
      for (const jid of unique) {
        try {
          const url = await this.sock.profilePictureUrl(jid, type)
          if (url) {
            if (process.env.WC_DEBUG_AVATAR) console.log(`[avatar] ok ${jid.split('@')[1]} ${type}`)
            return url
          }
        } catch (e) {
          last = e
        }
      }
    }
    if (last && process.env.WC_DEBUG_AVATAR) {
      const lids = unique.filter((j) => j.endsWith('@lid'))
      const tok = lids.length ? await this.sock.authState.keys.get('tctoken', lids).catch(() => ({})) : {}
      const has = lids.some((l) => tok?.[l]?.token?.length)
      console.log(`[avatar] fail kinds=${unique.map((j) => j.split('@')[1]).join('+')} lid=${lids.length > 0} token=${has} err=${last?.message}`)
    }
    if (last) throw last
    return undefined
  }

  async pumpAvatars() {
    if (this.avatarBusy) return
    this.avatarBusy = true
    try {
      while (this.avatarQueue.length && this.sock && this.status === 'open') {
        const chatId = this.avatarQueue.shift()
        const now = Math.floor(Date.now() / 1000)
        let saved = 0
        let retry = false // falha passageira: tenta de novo em 10 minutos
        let pause = 400
        try {
          const url = await this.pictureUrl(chatId)
          const host = url ? new URL(url).hostname : ''
          if (url && url.startsWith('https://') && host.endsWith('.whatsapp.net')) {
            const res = await fetch(url)
            if (!res.ok) throw new Error(`photo download answered ${res.status}`)
            await fs.mkdir(this.avatarDir, { recursive: true })
            await fs.writeFile(this.avatarFile(chatId), Buffer.from(await res.arrayBuffer()))
            saved = now
          }
        } catch (e) {
          // "item-not-found" = sem foto; "not-authorized" = a pessoa esconde a foto. Vale por 7 dias.
          // Qualquer outro erro é passageiro (rede, WhatsApp pedindo para ir mais devagar).
          const code = e?.output?.statusCode ?? e?.data
          const final = code === 404 || code === 401 || /item-not-found|not-authorized/.test(e?.message || '')
          if (!final) {
            retry = true
            console.error(`[avatar] ${code ?? ''} ${e?.message || e}`)
            if (/rate|429/i.test(`${code} ${e?.message}`)) pause = 30000
          }
        }
        const checked = retry ? now - 7 * 86400 + 600 : now
        this.store.patchChat(this.id, chatId, { avatar: saved, avatar_checked: checked })
        this.avatarQueued.delete(chatId)
        if (saved) this.hub.chatChanged(this.id, chatId)
        await new Promise((r) => setTimeout(r, pause))
      }
    } finally {
      this.avatarBusy = false
    }
  }

  async onMessage(m, live, offline) {
    const p = await this.translate(m)
    if (!p) return
    const fresh = this.hub.ingest(this.id, p, { live, offline })
    if (fresh && offline) this.diag.count(this.id, 'late message shown as new')
  }

  // Every frame from the server passes here. Only counts and a few facts are
  // recorded (see diag.js): no text and no phone numbers.
  onFrame(sock, frame) {
    if (sock !== this.sock || !frame || frame instanceof Uint8Array || !frame.tag) return
    this.lastFrameAt = Date.now()
    const { tag, attrs = {}, content } = frame
    this.diag.count(this.id, `rx ${tag}`)
    if (attrs.offline) this.diag.count(this.id, 'rx offline')
    // Kinds of server notices (device list changes, settings sync and so on),
    // counted by type. They show what came before an unlink.
    if (tag === 'notification' && attrs.type) this.diag.count(this.id, `notice ${String(attrs.type).slice(0, 30)}`)
    // Account notices ("mex"). The restriction notice is recorded as the server
    // sent it, because the library replaces kinds it does not know with DEFAULT.
    if (tag === 'notification' && attrs.type === 'mex' && Array.isArray(content)) {
      const up = content.find((c) => c?.tag === 'update')
      const op = up?.attrs?.op_name
      if (op) this.diag.count(this.id, `mex ${String(op).slice(0, 50)}`)
      if (op && /Timelock|Capping/i.test(op)) {
        let raw = ''
        try {
          raw = Buffer.from(up.content).toString()
        } catch {}
        this.diag.log(this.id, 'account-notice', { op, raw: brief(raw) })
      }
    }
    if (!KNOWN_TAGS.has(tag)) {
      const n = (this.unknownTags.get(tag) || 0) + 1
      this.unknownTags.set(tag, n)
      if (n <= 5) {
        const child = Array.isArray(content) ? content[0]?.tag : undefined
        this.diag.log(this.id, 'unknown-stanza', { tag, keys: Object.keys(attrs).join(','), type: attrs.type, child })
      }
    }
    // How many held items the server has for this device, by kind, and when it
    // finished delivering them.
    if (tag === 'ib' && Array.isArray(content)) {
      for (const c of content) {
        if (c?.tag === 'offline_preview' || c?.tag === 'offline') this.diag.log(this.id, c.tag, { ...c.attrs })
        else if (c?.tag) this.diag.count(this.id, `ib ${String(c.tag).slice(0, 30)}`)
      }
    }
  }

  // Called when the phone screen turns on or the app window comes to the front:
  // test the connection now. Alone, the library notices a dead connection only
  // at its next 30-second tick, so the inbox could stay stale for half a minute
  // after the phone wakes.
  // A healthy connection answers the ping and nothing else happens. A new
  // connection is made only when two pings in a row get no answer, or when the
  // app was already disconnected and waiting to retry.
  async wake() {
    if (this.stopped) return
    if (!this.sock && !this.starting && this.status === 'connecting') {
      clearTimeout(this.timer)
      this.diag.log(this.id, 'wake', { did: 'retry now' })
      this.connect()
      return
    }
    const sock = this.sock
    if (!sock || this.status !== 'open' || this.probing) return
    if (Date.now() - (this.lastFrameAt || 0) < 5000) return // the server spoke in the last 5 seconds
    this.probing = true
    try {
      for (let i = 1; i <= 2; i++) {
        if (await this.ping(sock, 4000)) {
          this.diag.count(this.id, 'wake ping answered')
          return
        }
        if (sock !== this.sock) return
        this.diag.log(this.id, 'ping-miss', { n: i })
      }
      this.restart('no answer to 2 pings after wake')
    } finally {
      this.probing = false
    }
  }

  async ping(sock, ms) {
    try {
      const res = await sock.query(
        { tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }] },
        ms
      )
      return !!res
    } catch {
      return false
    }
  }

  // Replace a connection that no longer answers. Events of the old socket are
  // ignored from here on (onConnection compares with this.sock).
  restart(reason) {
    const old = this.sock
    if (!old) return
    this.diag.log(this.id, 'restart', { reason })
    this.sock = null
    Promise.resolve()
      .then(() => old.end(new Error(reason)))
      .catch(() => {})
    this.set({ status: 'connecting', qr: null })
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.connect(), 500)
  }

  // WhatsApp now sends contacts' status posts ("stories") as a top-level <status>
  // stanza. Baileys 7.0.0-rc14 has no handler for it and never answers. The server
  // then holds back new messages for this device and closes the connection about
  // 50 minutes later (WhiskeySockets/Baileys#2858). This app does not show status
  // posts, so it answers each one with a plain ack, as whatsmeow does.
  ackStatus(sock, node) {
    const a = node?.attrs || {}
    if (!a.id || !a.from) return
    const attrs = { id: a.id, to: a.from, class: 'status' }
    if (a.participant) attrs.participant = a.participant
    if (a.recipient) attrs.recipient = a.recipient
    if (a.type) attrs.type = a.type
    this.diag.count(this.id, 'status acked')
    sock.sendNode({ tag: 'ack', attrs }).catch((e) => {
      this.diag.log(this.id, 'status-ack-failed', { err: String(e?.message || e).slice(0, 80) })
    })
  }

  async onMessageUpdate({ key, update }) {
    if (!key?.remoteJid || !key.id || !update || skipJid(key.remoteJid)) return
    const chatId = await this.canon(key.remoteJid, key.remoteJidAlt)
    // "Read" (4) or "played" (5) for a message the other person sent can only come
    // from the user's own devices: the chat was read somewhere else.
    if (update.status === 4 || update.status === 5) this.readElsewhere(chatId, key.id)
    if (update.message === null) {
      this.hub.ingest(this.id, { kind: 'revoke', chatId, targetId: key.id }, { live: true })
    } else if (update.message?.editedMessage?.message) {
      const p = parseContent({ message: update.message.editedMessage.message })
      if (p && typeof p.text === 'string') {
        this.hub.ingest(this.id, { kind: 'edit', chatId, targetId: key.id, text: p.text }, { live: true })
      }
    }
  }

  isMe(sock, jid) {
    if (!jid) return false
    const user = (j) => String(j || '').split('@')[0].split(':')[0]
    const u = user(jid)
    return !!u && (u === user(sock.user?.id) || u === user(sock.user?.lid))
  }

  // A read receipt arrived for a message stored here. When that message came
  // from the other person, the user read the chat on another device.
  readElsewhere(chatId, msgId) {
    const row = this.store.getMessage(this.id, chatId, msgId)
    if (!row || row.from_me) return
    this.diag.count(this.id, 'read on another device')
    this.hub.readElsewhere(this.id, chatId, row.ts)
  }

  jidFor(chatId) {
    return this.store.getChat(this.id, chatId)?.send_jid || chatId
  }

  // Número de telefone (só dígitos) de uma conversa individual, para abrir no WhatsApp Web.
  async phoneFor(chatId) {
    for (const j of [chatId, this.jidFor(chatId)]) {
      if (j.endsWith('@s.whatsapp.net')) return j.split('@')[0].split(':')[0]
      if (j.endsWith('@lid')) {
        const pn = await this.sock?.signalRepository?.lidMapping?.getPNForLID(j).catch(() => null)
        if (pn) return pn.split('@')[0].split(':')[0]
      }
    }
    return null
  }

  mediaPath(msgId, mime) {
    const ext = EXT[(mime || '').split(';')[0].trim()] || 'bin'
    return path.join(this.mediaDir, `${msgId.replace(/[^A-Za-z0-9_-]/g, '')}.${ext}`)
  }

  // Envia uma foto (kind "image") ou uma mensagem de voz (kind "audio", já em OGG/Opus).
  async sendMedia(chatId, { kind, buffer, mime, caption, seconds, waveform }) {
    if (!this.sock || this.status !== 'open') throw new Error('Account is offline.')
    let content
    if (kind === 'image') {
      content = { image: buffer, mimetype: mime, ...(caption ? { caption } : {}) }
    } else if (kind === 'audio') {
      content = {
        audio: buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true, // aparece como mensagem de voz, não como arquivo de áudio
        seconds: Math.max(1, Math.round(seconds || 1)),
        ...(waveform ? { waveform } : {}),
      }
    } else {
      throw new Error('Unsupported file type.')
    }
    const sent = await this.sock.sendMessage(this.jidFor(chatId), content)
    if (!sent) return
    // Guarda o arquivo aqui para a tela mostrar sem baixar de novo do WhatsApp.
    await fs.mkdir(this.mediaDir, { recursive: true })
    await fs.writeFile(this.mediaPath(sent.key.id, content.mimetype), buffer).catch(() => {})
    this.enqueue(() => this.onMessage(sent, false))
  }

  async send(chatId, text) {
    if (!this.sock || this.status !== 'open') throw new Error('Account is offline.')
    const sent = await this.sock.sendMessage(this.jidFor(chatId), { text })
    if (sent) this.enqueue(() => this.onMessage(sent, false))
  }

  // Resolves to true when WhatsApp took the change. Resolves to false when the
  // chat has no message WhatsApp can name it by (its newest message came from
  // the iPhone import): such a change stays in this app only. Throws when the
  // account is offline or WhatsApp refused the change.
  async pushArchive(chatId, archived) {
    // Recorded first: the archive check leaves alone a chat whose change may
    // still be on its way (see applyArchiveMarks).
    this.archiveChangedAt.set(chatId, Date.now())
    if (!this.sock || this.status !== 'open') throw new Error('Account is offline.')
    const last = this.store.lastMessage(this.id, chatId)
    if (!last?.raw) return false
    const { key, messageTimestamp } = fromRaw(last.raw)
    const jid = this.jidFor(chatId)
    // Recorded with its result: this is the only change this app writes into
    // WhatsApp's own synced settings, and the time helps explain a later unlink.
    const kind = jid.endsWith('@g.us') ? 'group' : jid.endsWith('@lid') ? 'lid' : 'pn'
    // The library sends a change it made back as an event; onChats skips that echo.
    this.expectEcho(chatId, archived)
    try {
      await this.sock.chatModify({ archive: archived, lastMessages: [{ key, messageTimestamp }] }, jid)
      this.archiveChangedAt.set(chatId, Date.now())
      this.diag.log(this.id, 'archive-push', { archived: !!archived, jid: kind, ok: true })
      return true
    } catch (e) {
      // A change WhatsApp did not take is not sent back.
      this.takeEcho(chatId, archived)
      this.diag.log(this.id, 'archive-push', { archived: !!archived, jid: kind, ok: false, err: String(e?.message || e).slice(0, 80) })
      throw e
    }
  }

  expectEcho(chatId, archived) {
    const key = `${chatId}|${!!archived}`
    this.ownEchoes.set(key, [...(this.ownEchoes.get(key) || []), Date.now()])
  }

  // True (and the echo is used up) when this app sent this change in the last minute.
  takeEcho(chatId, archived) {
    const key = `${chatId}|${!!archived}`
    const waiting = (this.ownEchoes.get(key) || []).filter((t) => Date.now() - t < 60000)
    const hit = waiting.length > 0
    if (hit) waiting.shift()
    if (waiting.length) this.ownEchoes.set(key, waiting)
    else this.ownEchoes.delete(key)
    return hit
  }

  // WhatsApp's archive marks, read again now and then, so that a chat is
  // archived here exactly when it is archived in WhatsApp. Changes made on the
  // phone arrive as events (onChats); this repairs any this app missed.
  async checkArchive(sock) {
    const started = Date.now()
    let states
    try {
      states = await readArchiveStates(sock)
    } catch (e) {
      // Try again at a reconnect about an hour from now.
      this.archiveCheckedAt = Date.now() - 11 * 3600 * 1000
      this.diag.log(this.id, 'archive-check', { ok: false, err: brief(e?.message) })
      return
    }
    // Matched to this app's chat ids before joining the event queue: thousands
    // of id lookups take seconds, and new messages wait while the queue is busy.
    const marks = await this.archiveMarksById(states)
    if (sock !== this.sock) {
      // Reconnected while reading: the next try comes about an hour from now.
      this.archiveCheckedAt = Date.now() - 11 * 3600 * 1000
      return
    }
    const readMs = Date.now() - started
    this.enqueue(() => this.applyArchiveMarks(marks, readMs))
  }

  // The newest mark of each chat, by this app's chat id: one chat can have
  // marks under its phone number and under its other WhatsApp id (lid).
  async archiveMarksById(states) {
    const newest = new Map()
    for (const [jid, s] of states) {
      if (skipJid(jid)) continue
      const id = await this.canon(jid)
      const prev = newest.get(id)
      if (!prev || s.at >= prev.at) newest.set(id, s)
    }
    return newest
  }

  applyArchiveMarks(marks, readMs) {
    const started = Date.now()
    const changes = []
    let skipped = 0
    for (const [id, s] of marks) {
      const chat = this.store.getChat(this.id, id)
      if (!chat || !!chat.archived === s.archived) continue
      // Left as it is here:
      // - a change sent, being sent or received in the last 5 minutes: the copy
      //   read above may be older than it;
      // - a chat whose newest message came from the iPhone import: this app
      //   cannot change it in WhatsApp, so its state here may be the user's
      //   own choice.
      const recent = Date.now() - (this.archiveChangedAt.get(id) || 0) < 5 * 60 * 1000
      if (recent || !this.store.lastMessage(this.id, id)?.raw) {
        skipped++
        continue
      }
      changes.push({ id, archived: s.archived })
    }
    if (changes.length) {
      this.hub.quietly(() => {
        for (const c of changes) this.hub.chatInfo(this.id, c.id, { archived: c.archived })
      })
    }
    const counts = {
      ok: true,
      marks: marks.size,
      archived: changes.filter((c) => c.archived).length,
      unarchived: changes.filter((c) => !c.archived).length,
      skipped,
      readMs,
      applyMs: Date.now() - started,
    }
    this.diag.log(this.id, 'archive-check', counts)
    console.log(`[wa archive-check ${this.id}]`, JSON.stringify(counts))
  }

  async pushRead(chatId, count) {
    if (!this.sock || this.status !== 'open') return
    const raws = this.store.recentIncomingRaw(this.id, chatId, Math.min(count, 50))
    const keys = raws.map((r) => fromRaw(r).key)
    if (keys.length) await this.sock.readMessages(keys)
  }

  async media(chatId, msgId) {
    const row = this.store.getMessage(this.id, chatId, msgId)
    if (!row?.raw) return null
    const mime = (row.mime || 'application/octet-stream').split(';')[0].trim()
    const file = this.mediaPath(msgId, mime)
    try {
      await fs.access(file)
    } catch {
      if (!this.sock) return null
      let msg = fromRaw(row.raw)
      // A chave da mídia pode vir como texto. O pedido de reenvio ao celular
      // só funciona com a chave em bytes.
      try {
        const content = assertMediaContent(msg.message)
        if (typeof content.mediaKey === 'string') content.mediaKey = Buffer.from(content.mediaKey, 'base64')
      } catch {}
      let buf
      try {
        buf = await downloadMediaMessage(msg, 'buffer', {}, { logger })
      } catch (e) {
        // Mídia antiga vence no servidor do WhatsApp (erros 404, 410 e 403).
        // Nesse caso o app pede ao celular para enviar o arquivo de novo.
        const code = e?.output?.statusCode ?? e?.status
        if (![403, 404, 410].includes(code) || this.status !== 'open') throw e
        msg = await Promise.race([
          this.sock.updateMediaMessage(msg),
          new Promise((_, no) => setTimeout(() => no(new Error('phone did not answer')), 25000)),
        ])
        buf = await downloadMediaMessage(msg, 'buffer', {}, { logger })
        this.store.patchMessage(this.id, chatId, msgId, { raw: rawOf(msg) })
      }
      await fs.mkdir(this.mediaDir, { recursive: true })
      await fs.writeFile(file, buf)
    }
    return { file, mime, fileName: row.file_name }
  }

  // Desliga a conta neste Mac e apaga as chaves e as conversas dela daqui.
  async logout() {
    this.stopped = true
    clearTimeout(this.timer)
    try {
      await this.sock?.logout()
    } catch {}
    try {
      this.sock?.end?.(undefined)
    } catch {}
    this.sock = null
    await fs.rm(this.authDir, { recursive: true, force: true })
    await fs.rm(this.mediaDir, { recursive: true, force: true })
    await fs.rm(this.avatarDir, { recursive: true, force: true })
    this.store.wipeAccount(this.id)
    this.set({ status: 'idle', qr: null, me: null, error: null })
    this.hub.events.emit('event', { type: 'reload' })
  }

  // Desiste de uma conta que nunca chegou a ser ligada (QR code não lido).
  async discard() {
    await this.stop()
    await fs.rm(this.authDir, { recursive: true, force: true })
  }

  async stop() {
    this.stopped = true
    clearTimeout(this.timer)
    try {
      this.sock?.end?.(undefined)
    } catch {}
    this.sock = null
  }
}
