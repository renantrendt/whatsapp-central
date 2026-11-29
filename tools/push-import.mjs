// Sends an import file made by ios_import.py --emit to a Whatsapp Central server:
// one chat per request, then each media file. Prints counts only.
// Usage: node push-import.mjs <file.jsonl> <account> <port> [token]
//   Without a token, the cookie comes from GET / (like the app's own screen).
import fs from 'node:fs'
import http from 'node:http'
import readline from 'node:readline'

const [file, account, port, token] = process.argv.slice(2)
const HOST = `127.0.0.1:${port === '4329' ? 4319 : port}`
function req(method, path, body, headers = {}) {
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: Number(port), path, method, headers: { Host: HOST, ...headers } }, (x) => {
      const parts = []
      x.on('data', (d) => parts.push(d))
      x.on('end', () => res({ status: x.statusCode, headers: x.headers, body: Buffer.concat(parts).toString() }))
    })
    r.on('error', rej)
    r.setTimeout(120000, () => r.destroy(new Error('timeout')))
    if (body) r.write(body)
    r.end()
  })
}
let cookie = token ? `wc=${token}` : null
if (!cookie) {
  const pg = await req('GET', '/')
  cookie = 'wc=' + /wc=([a-f0-9]+)/.exec(String(pg.headers['set-cookie']))[1]
}
const stats = { chats: 0, added: 0, media: 0, mediaSaved: 0, errors: 0 }
const rl = readline.createInterface({ input: fs.createReadStream(file) })
for await (const line of rl) {
  if (!line.trim()) continue
  const { chat, messages } = JSON.parse(line)
  const files = messages.filter((m) => m.file)
  const body = JSON.stringify({ account, chat, messages: messages.map(({ file, ...m }) => m) })
  const r = await req('POST', '/api/import-history', body, { cookie, 'content-type': 'application/json' })
  if (r.status !== 200) {
    stats.errors++
    if (stats.errors < 4) console.log('import error', r.status, r.body.slice(0, 120))
    continue
  }
  stats.chats++
  stats.added += JSON.parse(r.body).added
  for (const m of files) {
    const buf = fs.readFileSync(m.file)
    const q = `/api/import-media?account=${encodeURIComponent(account)}&id=${encodeURIComponent(m.id)}`
    const mr = await req('POST', q, buf, { cookie, 'content-type': 'application/octet-stream' })
    if (mr.status === 200) {
      stats.media++
      if (JSON.parse(mr.body).saved) stats.mediaSaved++
    } else {
      stats.errors++
      if (stats.errors < 4) console.log('media error', mr.status, mr.body.slice(0, 120))
    }
  }
}
console.log(JSON.stringify(stats))
