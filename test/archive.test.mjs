// Tests for the archive rules: a chat is archived in this app exactly when it is
// archived in WhatsApp. Covers ingest and setArchived in server/hub.js and
// archiveMarksById and applyArchiveMarks in server/wa.js. Everything runs in
// memory: no WhatsApp connection and no real database.
//
// Run from the repo root: node test/archive.test.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore } from '../server/store.js'
import { createHub } from '../server/hub.js'
import { WaAccount } from '../server/wa.js'

let pass = 0
let fail = 0
const ok = (cond, name) => {
  if (cond) pass++
  else {
    fail++
    console.log('FAIL', name)
  }
}
const settle = () => new Promise((r) => setTimeout(r, 20))

const store = await openStore(':memory:')
const hub = createHub(store)
const now = Math.floor(Date.now() / 1000)

// A made-up account "a": archive() answers what the test sets and records each
// call. "during" runs once while a change is on its way to WhatsApp.
const calls = []
let answer = true
let during = null
hub.setPusher('a', {
  archive: async (chat, archived) => {
    calls.push({ chat, archived })
    if (during) {
      const run = during
      during = null
      run()
    }
    await new Promise((r) => setTimeout(r, 5))
    if (answer instanceof Error) throw answer
    return answer
  },
  read: async () => {},
})

let n = 0
const msg = (chatId, extra = {}) => ({
  chatId, sendJid: chatId, id: `m${++n}`, fromMe: false, sender: chatId, pushName: 'X',
  ts: now, kind: 'text', text: 'hi', raw: '{}', ...extra,
})
const archivedChat = (account, id) => {
  store.ensureChat(account, id, id)
  store.patchChat(account, id, { archived: 1, last_ts: now - 3600, seen_ts: now - 3600 })
  return id
}
const chat = (account, id) => store.getChat(account, id)

// 1. A live message in an archived chat: out of the archive here and in WhatsApp.
{
  const id = archivedChat('a', '1@s.whatsapp.net')
  calls.length = 0
  answer = true
  hub.ingest('a', msg(id), { live: true })
  await settle()
  ok(chat('a', id).archived === 0, 'live message: unarchived here')
  ok(chat('a', id).unread === 1, 'live message: counted as unread')
  ok(calls.length === 1 && calls[0].archived === false, 'live message: unarchive sent to WhatsApp')
}

// 2. WhatsApp did not take the unarchive: the chat goes back to the archive here.
for (const [label, a] of [['could not send', false], ['error', new Error('x')]]) {
  const id = archivedChat('a', `2${label.length}@s.whatsapp.net`)
  answer = a
  hub.ingest('a', msg(id), { live: true })
  await settle()
  ok(chat('a', id).archived === 1, `push ${label}: archived again here`)
  ok(chat('a', id).unread === 1, `push ${label}: still counted as unread`)
}

// 3. A late message over 10 minutes old: the chat stays archived, nothing is sent.
{
  const id = archivedChat('a', '3@s.whatsapp.net')
  calls.length = 0
  answer = true
  hub.ingest('a', msg(id, { ts: now - 1200 }), { offline: true })
  await settle()
  ok(chat('a', id).archived === 1, 'late message, 20 min: stays archived')
  ok(chat('a', id).unread === 1, 'late message, 20 min: counted as unread')
  ok(calls.length === 0, 'late message, 20 min: nothing sent')
}

// 4. A late message under 10 minutes old: out of the archive, like a live one.
{
  const id = archivedChat('a', '4@s.whatsapp.net')
  calls.length = 0
  answer = true
  hub.ingest('a', msg(id, { ts: now - 120 }), { offline: true })
  await settle()
  ok(chat('a', id).archived === 0, 'late message, 2 min: unarchived')
  ok(calls.length === 1, 'late message, 2 min: unarchive sent')
}

// 5. A message I sent does not take a chat out of the archive.
{
  const id = archivedChat('a', '5@s.whatsapp.net')
  calls.length = 0
  hub.ingest('a', msg(id, { fromMe: true }), { live: true })
  await settle()
  ok(chat('a', id).archived === 1, 'my own message: stays archived')
  ok(calls.length === 0, 'my own message: nothing sent')
}

// 6. Archive from the app's screen.
{
  // WhatsApp took it: archived here too.
  const sent = '61@s.whatsapp.net'
  store.ensureChat('a', sent, sent)
  calls.length = 0
  answer = true
  await hub.setArchived('a', sent, true)
  ok(chat('a', sent).archived === 1, 'screen archive, sent: archived here')
  ok(calls.length === 1 && calls[0].archived === true, 'screen archive, sent: sent to WhatsApp')

  // The account is offline: nothing changes here, and the screen gets the reason.
  const offline = '62@s.whatsapp.net'
  store.ensureChat('a', offline, offline)
  store.patchChat('a', offline, { unread: 2 })
  answer = new Error('Account is offline.')
  let error = null
  await hub.setArchived('a', offline, true).catch((e) => { error = e })
  ok(chat('a', offline).archived === 0, 'screen archive, offline: not archived here')
  ok(chat('a', offline).unread === 2, 'screen archive, offline: unread count kept')
  ok(/^Not archived: Account is offline/.test(error?.message || ''), 'screen archive, offline: reason for the screen')

  // A chat WhatsApp cannot be told about (newest message from the iPhone import): kept here.
  const imported = '63@s.whatsapp.net'
  store.ensureChat('a', imported, imported)
  answer = false
  await hub.setArchived('a', imported, true)
  ok(chat('a', imported).archived === 1, 'screen archive, imported chat: archived here only')

  // A message arrives while WhatsApp takes the archive: that message stays
  // unread and, like any new message in an archived chat, brings the chat back.
  const busy = '64@s.whatsapp.net'
  store.ensureChat('a', busy, busy)
  store.patchChat('a', busy, { last_ts: now - 60, unread: 3 })
  calls.length = 0
  answer = true
  during = () => hub.ingest('a', msg(busy), { live: true })
  await hub.setArchived('a', busy, true)
  await settle()
  ok(chat('a', busy).unread === 1, 'archive while a message arrives: that message stays unread')
  ok(chat('a', busy).archived === 0, 'archive while a message arrives: the chat comes back')
  ok(calls.map((c) => c.archived).join() === 'true,false', 'archive while a message arrives: archive, then unarchive sent')

  // The same, with the new message in the same second as the chat's newest one.
  const sameSecond = '66@s.whatsapp.net'
  store.ensureChat('a', sameSecond, sameSecond)
  store.patchChat('a', sameSecond, { last_ts: now, unread: 0 })
  answer = true
  during = () => hub.ingest('a', msg(sameSecond, { ts: now }), { live: true })
  await hub.setArchived('a', sameSecond, true)
  await settle()
  ok(chat('a', sameSecond).unread === 1, 'same-second message during archive: stays unread')
  ok(chat('a', sameSecond).archived === 0, 'same-second message during archive: the chat comes back')

  // Unarchive fails while a message arrives (the message's own unarchive fails too):
  // archived here as in WhatsApp, and the new message still counts as unread.
  const both = archivedChat('a', '65@s.whatsapp.net')
  answer = new Error('Connection Closed')
  during = () => hub.ingest('a', msg(both), { live: true })
  error = null
  await hub.setArchived('a', both, false).catch((e) => { error = e })
  await settle()
  ok(/^Not unarchived: Connection Closed/.test(error?.message || ''), 'unarchive fails: reason for the screen')
  ok(chat('a', both).archived === 1, 'unarchive fails: still archived, as in WhatsApp')
  ok(chat('a', both).unread === 1, 'unarchive fails: the new message still counts as unread')
}

// 7. The archive check: WhatsApp's marks correct the chats that differ.
{
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-archive-test-'))
  const acc = new WaAccount({ id: 'b', dataDir, hub, store, onChange: () => {} })
  const add = (id, archived, raw = '{}') => {
    store.ensureChat('b', id, id)
    store.patchChat('b', id, { archived: archived ? 1 : 0 })
    store.insertMessage({ account: 'b', chatId: id, id: `${id}-m`, fromMe: false, sender: id, ts: now, kind: 'text', text: 'x', raw })
    return id
  }
  const toArchive = add('71@s.whatsapp.net', false)
  const toUnarchive = add('72@s.whatsapp.net', true)
  const pushedNow = add('73@s.whatsapp.net', false)
  const imported = add('75@s.whatsapp.net', false, null)
  const same = add('76@s.whatsapp.net', true)
  const twoIds = add('77@s.whatsapp.net', true)
  acc.archiveChangedAt.set(pushedNow, Date.now())
  // The chat's other WhatsApp id (lid), already known: its newer mark wins.
  acc.lidCache.set('900@lid', twoIds)
  const states = new Map([
    [toArchive, { archived: true, at: 1 }],
    [toUnarchive, { archived: false, at: 1 }],
    [pushedNow, { archived: true, at: 1 }],
    [imported, { archived: true, at: 1 }],
    [same, { archived: true, at: 1 }],
    [twoIds, { archived: true, at: 100 }],
    ['900@lid', { archived: false, at: 200 }],
    ['unknown@s.whatsapp.net', { archived: true, at: 1 }],
  ])
  acc.applyArchiveMarks(await acc.archiveMarksById(states), 0)
  ok(chat('b', toArchive).archived === 1, 'check: archived in WhatsApp -> archived here')
  ok(chat('b', toUnarchive).archived === 0, 'check: unarchived in WhatsApp -> unarchived here')
  ok(chat('b', pushedNow).archived === 0, 'check: changed a moment ago -> left as it is')
  ok(chat('b', imported).archived === 0, 'check: newest message from the iPhone import -> left as it is')
  ok(chat('b', same).archived === 1, 'check: same in both -> unchanged')
  ok(chat('b', twoIds).archived === 0, 'check: newest mark of the two ids wins')
  ok(!chat('b', 'unknown@s.whatsapp.net'), 'check: a chat this app does not have is not created')
  fs.rmSync(dataDir, { recursive: true, force: true })
}

// 8. The library sends this app's own archive change back as an event. That echo
//    is skipped; the same change made on the phone is applied.
{
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-archive-test-'))
  const acc = new WaAccount({ id: 'd', dataDir, hub, store, onChange: () => {} })
  const id = '91@s.whatsapp.net'
  store.ensureChat('d', id, id)
  store.patchChat('d', id, { archived: 0, unread: 1, last_ts: now, seen_ts: now - 100 })
  acc.expectEcho(id, true)
  await acc.onChats([{ id, archived: true }])
  ok(chat('d', id).archived === 0, 'echo of own change: skipped')
  ok(chat('d', id).seen_ts === now - 100, 'echo of own change: messages not marked as seen')
  await acc.onChats([{ id, archived: true }])
  ok(chat('d', id).archived === 1, 'same change from the phone: applied')
  fs.rmSync(dataDir, { recursive: true, force: true })
}

// 9. An archive mark for a chat already archived here does not mark its messages as seen.
{
  const id = archivedChat('a', '10@s.whatsapp.net')
  store.patchChat('a', id, { last_ts: now, unread: 1 })
  hub.chatInfo('a', id, { archived: true })
  ok(chat('a', id).seen_ts === now - 3600, 'archive mark on an archived chat: seen time unchanged')
  ok(chat('a', id).unread === 1, 'archive mark on an archived chat: unread count kept')
}

// 10. pushArchive with the account offline: it throws, and the chat counts as
//     changed a moment ago, so the archive check leaves it alone for a while.
{
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-archive-test-'))
  const acc = new WaAccount({ id: 'c', dataDir, hub, store, onChange: () => {} })
  let error = null
  await acc.pushArchive('81@s.whatsapp.net', true).catch((e) => { error = e })
  ok(error?.message === 'Account is offline.', 'push while offline: throws')
  ok(acc.archiveChangedAt.has('81@s.whatsapp.net'), 'push while offline: chat counts as just changed')
  fs.rmSync(dataDir, { recursive: true, force: true })
}

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
