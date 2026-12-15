// Tests for the WhatsApp Web version sent when connecting (versionSource in
// server/wa.js). WhatsApp refuses an old version with code 405, so the version
// must come from WhatsApp, never from Baileys' built-in fallback. The read from
// web.whatsapp.com is replaced by a fake, and so is the clock.
//
// Run from the repo root: node test/version.test.mjs
import { versionSource } from '../server/wa.js'

let pass = 0
let fail = 0
const ok = (cond, name) => {
  if (cond) pass++
  else {
    fail++
    console.log('FAIL', name)
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const BUILT_IN = [2, 3000, 1]
const CURRENT = [2, 3000, 5]
const NEWER = [2, 3000, 9]
const MIN = 60 * 1000

// What fetchLatestWaWebVersion answers: the version read from WhatsApp, or, when
// the read fails, its built-in version with isLatest false.
const good = (version) => ({ version, isLatest: true })
const failed = { version: BUILT_IN, isLatest: false, error: new Error('getaddrinfo ENOTFOUND web.whatsapp.com') }

// A fake read that gives the answers in order (an Error is thrown), and a clock.
function fake(answers) {
  const calls = []
  let t = 1_000_000
  return {
    calls,
    read: async (opts) => {
      calls.push(opts)
      const a = answers.shift()
      if (a instanceof Error) throw a
      return a
    },
    now: () => t,
    advance: (ms) => {
      t += ms
    },
  }
}

// A failed read is never kept. With no version read yet, get() gives nothing, so
// Baileys sends its built-in version on that attempt, and the next connection
// reads again.
{
  const f = fake([failed, good(CURRENT)])
  const v = versionSource(f.read, f.now)
  ok((await v.get()) === undefined, 'failed first read: no version is kept')
  ok(v.age() === null, 'failed first read: no age')
  ok(same(await v.get(), CURRENT), 'failed first read: the next connection reads again')
  ok(f.calls.length === 2, 'failed first read: two reads')
}

// A version read in the last 10 minutes is reused; after that it is read again.
{
  const f = fake([good(CURRENT), good(NEWER)])
  const v = versionSource(f.read, f.now)
  ok(same(await v.get(), CURRENT), 'first read')
  f.advance(9 * MIN)
  ok(same(await v.get(), CURRENT), 'after 9 minutes: reused')
  ok(f.calls.length === 1, 'after 9 minutes: no second read')
  ok(v.age() === 9, 'after 9 minutes: age is 9')
  f.advance(2 * MIN)
  ok(same(await v.get(), NEWER), 'after 11 minutes: read again')
  ok(f.calls.length === 2, 'after 11 minutes: second read')
  ok(v.age() === 0, 'after the new read: age is 0')
}

// A failed read after a good one: the last version read from WhatsApp is sent,
// never the built-in one, and the next connection tries the read again.
{
  const f = fake([good(CURRENT), failed, good(NEWER)])
  const v = versionSource(f.read, f.now)
  await v.get()
  f.advance(11 * MIN)
  ok(same(await v.get(), CURRENT), 'failed read: the last good version is sent')
  ok(v.age() === 11, 'failed read: age counts from the last good read')
  ok(same(await v.get(), NEWER), 'failed read: the next connection reads again')
  ok(f.calls.length === 3, 'failed read: three reads')
}

// A read that throws counts as a failed read.
{
  const f = fake([good(CURRENT), new Error('boom'), good(NEWER)])
  const v = versionSource(f.read, f.now)
  await v.get()
  f.advance(11 * MIN)
  ok(same(await v.get(), CURRENT), 'thrown read: the last good version is sent')
  ok(same(await v.get(), NEWER), 'thrown read: the next connection reads again')
}

// After WhatsApp refused the version (code 405), the next connection reads it
// again at once, even within 10 minutes. The new version is then reused.
{
  const f = fake([good(CURRENT), good(NEWER)])
  const v = versionSource(f.read, f.now)
  await v.get()
  v.forget()
  ok(same(await v.get(), NEWER), 'after a 405: read again at once')
  ok(same(await v.get(), NEWER), 'after a 405: the new version is reused')
  ok(f.calls.length === 2, 'after a 405: two reads in all')
}

// After a 405, a failed read still sends the last version read from WhatsApp,
// and the connection after that reads again.
{
  const f = fake([good(CURRENT), failed, good(NEWER)])
  const v = versionSource(f.read, f.now)
  await v.get()
  v.forget()
  ok(same(await v.get(), CURRENT), 'after a 405, failed read: the last good version is sent')
  ok(same(await v.get(), NEWER), 'after a 405, failed read: the next connection reads again')
}

// The read gets a time limit, so a slow web.whatsapp.com does not hold the connection.
{
  const f = fake([good(CURRENT)])
  const v = versionSource(f.read, f.now)
  await v.get()
  ok(f.calls[0]?.signal instanceof AbortSignal, 'the read gets an abort signal')
}

console.log(`${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
