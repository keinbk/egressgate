#!/usr/bin/env python3
"""Bridge an IMAP mailbox into the virtual office.

Reads only the configured folder in read-only mode and copies new act
attachments into the office share, then seeds requests. Does not mark messages
as read and does not send anything.
"""
import argparse
import base64
import email
import imaplib
import json
import os
import re
import subprocess
import sys
import time
from email.header import decode_header

HUB = os.environ.get('EGRESSGATE_DATA', '/var/lib/egress-office')
SHARE = os.environ.get('SHARE_DIR', '/srv/egress/office')
STATE = os.environ.get('OFFICE_MAIL_STATE', os.path.join(HUB, 'mail_source_state.json'))
BASE_DIR = os.path.join(SHARE, 'batch_input', 'mail')
SEED = os.environ.get('OFFICE_SEED', '/opt/egress-office/examples/office/seed.js')
NODE = os.environ.get('NODE_BIN', '/usr/bin/node')
FOLDER = os.environ.get('OFFICE_MAIL_FOLDER', 'INBOX')
IMAP_HOST = os.environ.get('OFFICE_IMAP_HOST', 'imap.mail.ru')

def mutf7(s):
    """Encode an IMAP mailbox name in modified UTF-7 (imaplib requires ASCII)."""
    out = []
    buf = []
    def flush():
        if buf:
            b = base64.b64encode(''.join(buf).encode('utf-16-be')).decode('ascii').rstrip('=')
            out.append('&' + b.replace('/', ',') + '-')
            buf.clear()
    for ch in s:
        o = ord(ch)
        if 0x20 <= o <= 0x7e:
            flush()
            out.append('&-' if ch == '&' else ch)
        else:
            buf.append(ch)
    flush()
    return ''.join(out)

def read_path(p, env):
    if os.environ.get(env):
        return os.environ[env].strip()
    with open(p, 'r', encoding='utf-8') as f:
        return f.read().strip()

def load_state():
    try:
        with open(STATE, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return {}

def save_state(st):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    with open(STATE, 'w', encoding='utf-8') as f:
        json.dump(st, f, ensure_ascii=False, indent=1)

def decoded(s):
    try:
        out = []
        for part, enc in decode_header(s or ''):
            if isinstance(part, bytes):
                out.append(part.decode(enc or 'utf-8', errors='replace'))
            else:
                out.append(part)
        return ''.join(out)
    except Exception:
        return str(s or '')

def safe_name(name):
    name = os.path.basename(name or 'act')
    return re.sub(r'[\\/:*?"<>|]+', '_', name)

def run_seed(rid, path):
    env = dict(os.environ, EGRESSGATE_DATA=HUB, SHARE_DIR=SHARE)
    p = subprocess.run([NODE, SEED, '--hub', HUB, '--id', rid, '--act', path],
                       capture_output=True, text=True, timeout=120, env=env)
    out = (p.stdout + p.stderr).strip().splitlines()
    return p.returncode, (out[0] if out else '')

def fetch_once(baseline=False):
    user = read_path('/etc/egress-office/mail_user.txt', 'MAIL_USER')
    password = read_path('/etc/egress-office/mail_pass.txt', 'MAIL_PASS')
    st = load_state()
    last = int(st.get('last_uid', 0))
    m = imaplib.IMAP4_SSL(IMAP_HOST, 993)
    m.login(user, password)
    oks, data = m.select('"' + mutf7(FOLDER) + '"', readonly=True)
    if oks != 'OK':
        raise RuntimeError('cannot select folder: ' + str(data))
    typ, dat = m.uid('search', None, 'ALL')
    uids = []
    if typ == 'OK' and dat and dat[0]:
        uids = [int(x) for x in dat[0].split()]
    now = max(uids) if uids else 0
    if baseline or last == 0:
        st['last_uid'] = now
        save_state(st)
        m.logout()
        return 0, 0, 0
    new = [u for u in sorted(uids) if u > last]
    os.makedirs(BASE_DIR, exist_ok=True)
    processed = 0
    seeds = 0
    for uid in new:
        typ, dat = m.uid('fetch', str(uid), '(BODY.PEEK[])')
        if typ != 'OK' or not dat:
            continue
        raw = None
        for item in dat:
            if isinstance(item, tuple) and len(item) >= 2:
                raw = item[1]
                break
        if not raw:
            continue
        msg = email.message_from_bytes(raw)
        subject = decoded(msg.get('Subject', ''))
        for i, part in enumerate(msg.walk()):
            if part.get_content_disposition() != 'attachment':
                continue
            fn = decoded(part.get_filename() or '')
            ext = os.path.splitext(fn)[1].lower()
            if ext not in ('.doc', '.docx', '.pdf'):
                continue
            if not re.search(r'акт|дефект|осмотр|смет', fn, re.I):
                continue
            payload = part.get_payload(decode=True)
            if not payload:
                continue
            rid = f'M{uid}-{i}'
            dst = os.path.join(BASE_DIR, rid + ext)
            with open(dst, 'wb') as f:
                f.write(payload)
            code, out = run_seed(rid, dst)
            processed += 1
            if code == 0:
                seeds += 1
            print(f'MAIL_ACT uid={uid} subject={subject!r} file={fn!r} seed={out!r}', flush=True)
        st['last_uid'] = uid
        save_state(st)
    m.logout()
    return len(new), processed, seeds

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--once', action='store_true')
    ap.add_argument('--baseline', action='store_true')
    a = ap.parse_args()
    if a.once or a.baseline:
        n, p, s = fetch_once(baseline=a.baseline)
        print(f'MAIL_DONE new={n} acts={p} seeds={s}')
        return 0
    while True:
        try:
            n, p, s = fetch_once()
            if n:
                print(f'MAIL_BATCH new={n} acts={p} seeds={s}', flush=True)
        except Exception as e:
            print('MAIL_ERR ' + str(e)[:200], flush=True)
        time.sleep(120)

if __name__ == '__main__':
    raise SystemExit(main())
