"""Copies WhatsApp chat history from an iPhone backup into Whatsapp Central.

Reads the iPhone WhatsApp databases (ChatStorage.sqlite, LID.sqlite) and the media
files of an unencrypted iPhone backup, and writes chats and messages in the shape
Whatsapp Central stores them (server/store.js). Never changes the backup.

Two outputs:
  --db <app.db> --media <media dir>   writes straight into a Whatsapp Central database
                                      (the app must be closed)
  --emit <file.jsonl>                 writes one JSON object per line, for the phone's
                                      import route

Existing rows win: a message already stored (same id in the same account) is skipped,
and a chat keeps its name, state and newest message.

Prints counts only, never names, numbers or text.
"""
import argparse
import base64
import glob
import json
import os
import shutil
import sqlite3
import sys

APPLE_EPOCH = 978307200
DOMAIN = 'AppDomainGroup-group.net.whatsapp.WhatsApp.shared'

# server/wa.js EXT: the file name the server looks for is <id>.<EXT[mime] or bin>.
EXT = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
    'video/mp4': 'mp4', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
    'application/pdf': 'pdf',
}
MIME_BY_SUFFIX = {
    'jpg': 'image/jpeg', 'jpeg': 'image/jpeg', 'png': 'image/png', 'webp': 'image/webp',
    'gif': 'image/gif', 'mp4': 'video/mp4', 'mov': 'video/mp4', 'm4v': 'video/mp4',
    'opus': 'audio/ogg; codecs=opus', 'ogg': 'audio/ogg', 'm4a': 'audio/mp4', 'mp3': 'audio/mpeg',
    'aac': 'audio/mp4', 'pdf': 'application/pdf',
}
# iPhone message types this app shows. Others (group notices, calls, reactions,
# polls and newer kinds) are skipped.
KIND = {0: 'text', 7: 'text', 1: 'image', 2: 'video', 3: 'audio', 4: 'contact',
        5: 'location', 8: 'document', 11: 'video', 15: 'sticker', 14: 'deleted'}


def safe_id(msg_id):
    return ''.join(ch for ch in msg_id if ch.isalnum() or ch in '_-')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ios', required=True, help='folder with ChatStorage.sqlite and LID.sqlite')
    ap.add_argument('--backup', required=True, help='the iPhone backup folder (with Manifest.db)')
    ap.add_argument('--account', required=True, help='Whatsapp Central account id')
    ap.add_argument('--db')
    ap.add_argument('--media')
    ap.add_argument('--emit')
    ap.add_argument('--existing', help='JSON list of {id, send_jid} already on the target (with --emit)')
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()

    ios = sqlite3.connect(f"file:{os.path.join(a.ios, 'ChatStorage.sqlite')}?mode=ro", uri=True)
    lid = sqlite3.connect(f"file:{os.path.join(a.ios, 'LID.sqlite')}?mode=ro", uri=True)
    man = sqlite3.connect(f"file:{os.path.join(a.backup, 'Manifest.db')}?mode=ro", uri=True)

    pn_of_lid, lid_of_pn = {}, {}
    for l, p in lid.execute('SELECT ZLID, ZPHONENUMBER FROM ZWAPHONENUMBERLIDPAIR WHERE ZLID IS NOT NULL AND ZPHONENUMBER IS NOT NULL'):
        l = l if '@' in l else l + '@lid'
        p = p if '@' in p else p + '@s.whatsapp.net'
        pn_of_lid[l] = p
        lid_of_pn[p] = l

    def backup_file(local_path):
        if not local_path:
            return None
        rel = local_path if local_path.startswith('Message/') else 'Message/' + local_path.lstrip('/')
        r = man.execute('SELECT fileID FROM Files WHERE domain = ? AND relativePath = ?', (DOMAIN, rel)).fetchone()
        if not r:
            return None
        p = os.path.join(a.backup, r[0][:2], r[0])
        return p if os.path.isfile(p) else None

    # Chats already on the target: id -> send_jid, and every jid form -> id.
    target = None
    existing = {}
    if a.db:
        target = sqlite3.connect(a.db, timeout=30)
        for cid, send in target.execute('SELECT id, send_jid FROM chats WHERE account = ?', (a.account,)):
            existing[cid] = send or cid
    elif a.existing:
        for c in json.load(open(a.existing)):
            existing[c['id']] = c.get('send_jid') or c['id']
    form_to_id = {}
    for cid, send in existing.items():
        for f in (cid, send, pn_of_lid.get(cid), lid_of_pn.get(cid), pn_of_lid.get(send), lid_of_pn.get(send)):
            if f:
                form_to_id.setdefault(f, cid)

    def chat_id_for(jid):
        if jid in form_to_id:
            return form_to_id[jid], existing.get(form_to_id[jid], jid)
        if jid.endswith('@lid') and jid in pn_of_lid:
            return pn_of_lid[jid], jid  # stored under the number, sent to the lid like the phone does
        return jid, jid

    members = {}
    for pk, jid, cname, first in ios.execute('SELECT Z_PK, ZMEMBERJID, ZCONTACTNAME, ZFIRSTNAME FROM ZWAGROUPMEMBER'):
        members[pk] = (jid, cname or first or '')

    known_ids = set()
    if target is not None:
        known_ids = {r[0] for r in target.execute('SELECT id FROM messages WHERE account = ?', (a.account,))}

    out = open(a.emit, 'w') if a.emit else None
    stats = {'chats seen': 0, 'chats new': 0, 'messages read': 0, 'messages new': 0, 'skipped kind': 0,
             'skipped known': 0, 'skipped no id': 0, 'media copied': 0, 'media missing': 0, 'thumbs': 0}
    os.makedirs(a.media, exist_ok=True) if (a.media and not a.dry_run) else None

    sessions = ios.execute("""SELECT Z_PK, ZCONTACTJID, ZPARTNERNAME, ZARCHIVED FROM ZWACHATSESSION
        WHERE ZCONTACTJID LIKE '%@s.whatsapp.net' OR ZCONTACTJID LIKE '%@lid' OR ZCONTACTJID LIKE '%@g.us'""").fetchall()
    for spk, jid, partner, archived in sessions:
        stats['chats seen'] += 1
        cid, send = chat_id_for(jid)
        is_group = 1 if cid.endswith('@g.us') else 0
        rows = ios.execute("""SELECT m.ZSTANZAID, m.ZISFROMME, m.ZMESSAGETYPE, m.ZMESSAGEDATE, m.ZTEXT, m.ZPUSHNAME,
                m.ZGROUPMEMBER, m.ZFROMJID, i.ZMEDIALOCALPATH, i.ZTHUMBNAILLOCALPATH, i.ZTITLE, i.ZVCARDNAME
            FROM ZWAMESSAGE m LEFT JOIN ZWAMEDIAITEM i ON i.Z_PK = m.ZMEDIAITEM
            WHERE m.ZCHATSESSION = ? ORDER BY m.ZMESSAGEDATE""", (spk,)).fetchall()
        msgs = []
        for sid, from_me, mtype, mdate, text, push, gm, from_jid, mpath, tpath, title, vcard in rows:
            stats['messages read'] += 1
            kind = KIND.get(mtype)
            if not kind:
                stats['skipped kind'] += 1
                continue
            if not sid:
                stats['skipped no id'] += 1
                continue
            if sid in known_ids:
                stats['skipped known'] += 1
                continue
            known_ids.add(sid)
            ts = int((mdate or 0) + APPLE_EPOCH)
            sender, sender_name, participant = None, '', None
            if not from_me:
                if is_group:
                    mj, mname = members.get(gm, (from_jid, ''))
                    participant = mj
                    sender = pn_of_lid.get(mj, mj) if mj else None
                    sender_name = mname or push or ''
                else:
                    sender = cid
            m = {'id': sid, 'from_me': 1 if from_me else 0, 'sender': sender, 'sender_name': sender_name,
                 'ts': ts, 'kind': kind, 'text': text or '', 'thumb': None, 'mime': None, 'file_name': None,
                 'deleted': 0}
            if kind == 'deleted':
                m.update(kind='text', text='', deleted=1)
            elif kind == 'contact':
                m['text'] = vcard or title or ''
            elif kind == 'location':
                m['text'] = title or ''
            elif kind in ('image', 'video', 'audio', 'document', 'sticker'):
                if kind in ('image', 'video'):
                    m['text'] = title or text or ''
                if kind == 'document':
                    m['text'] = ''
                    m['file_name'] = title or os.path.basename(mpath or '') or 'file'
                src = backup_file(mpath)
                suffix = (os.path.splitext(mpath or '')[1][1:] or '').lower()
                m['mime'] = MIME_BY_SUFFIX.get(suffix, 'application/octet-stream')
                if kind == 'sticker':
                    m['mime'] = 'image/webp'
                if src:
                    m['_file'] = src
                else:
                    stats['media missing'] += 1
                th = backup_file(tpath)
                if th and kind in ('image', 'video'):
                    b = base64.b64encode(open(th, 'rb').read()).decode()
                    if len(b) < 60000 and open(th, 'rb').read(3) == b'\xff\xd8\xff':
                        m['thumb'] = b
                        stats['thumbs'] += 1
            key = {'remoteJid': send, 'fromMe': bool(from_me), 'id': sid}
            if participant:
                key['participant'] = participant
            m['raw'] = json.dumps({'key': key, 'messageTimestamp': ts})
            msgs.append(m)
        if not msgs and cid in existing:
            continue
        last = msgs[-1] if msgs else None
        chat = {'id': cid, 'send_jid': send, 'name': partner or '', 'is_group': is_group,
                'archived': 1 if archived else 0, 'last_ts': last['ts'] if last else 0,
                'last_text': (last['text'] if last and last['kind'] == 'text' else '') if last else '',
                'last_from_me': last['from_me'] if last else 0}
        if cid not in existing:
            stats['chats new'] += 1
        stats['messages new'] += len(msgs)
        if out:
            out.write(json.dumps({'chat': chat, 'messages': [{k: v for k, v in x.items() if k != '_file'} | ({'file': x['_file']} if '_file' in x else {}) for x in msgs]}) + '\n')
        if target is not None and not a.dry_run:
            write_chat(target, a.account, chat, cid in existing)
            for x in msgs:
                target.execute("""INSERT INTO messages (account, chat_id, id, from_me, sender, sender_name, ts, kind, text,
                        thumb, mime, file_name, deleted, raw) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT (account, chat_id, id) DO NOTHING""",
                               (a.account, cid, x['id'], x['from_me'], x['sender'], x['sender_name'], x['ts'], x['kind'],
                                x['text'], x['thumb'], x['mime'], x['file_name'], x['deleted'], x['raw']))
                if '_file' in x and a.media:
                    base = (x['mime'] or '').split(';')[0].strip()
                    dest = os.path.join(a.media, f"{safe_id(x['id'])}.{EXT.get(base, 'bin')}")
                    if not os.path.exists(dest):
                        shutil.copyfile(x['_file'], dest)
                    stats['media copied'] += 1
    if target is not None and not a.dry_run:
        target.commit()
    if out:
        out.close()
    print(json.dumps(stats))


def write_chat(db, account, c, exists):
    if not exists:
        db.execute("""INSERT OR IGNORE INTO chats (account, id, send_jid, name, is_group, archived, unread, last_ts,
                last_text, last_from_me, seen_ts) VALUES (?,?,?,?,?,?,0,?,?,?,?)""",
                   (account, c['id'], c['send_jid'], c['name'], c['is_group'], c['archived'], c['last_ts'],
                    c['last_text'], c['last_from_me'], c['last_ts']))
        return
    # An existing chat keeps its state; it only gets a name if it has none, and a
    # newest message if the imported one is newer.
    db.execute("UPDATE chats SET name = ? WHERE account = ? AND id = ? AND (name IS NULL OR name = '')",
               (c['name'], account, c['id']))
    db.execute("""UPDATE chats SET last_ts = ?, last_text = ?, last_from_me = ?, seen_ts = MAX(seen_ts, ?)
        WHERE account = ? AND id = ? AND last_ts < ?""",
               (c['last_ts'], c['last_text'], c['last_from_me'], c['last_ts'], account, c['id'], c['last_ts']))


if __name__ == '__main__':
    main()
