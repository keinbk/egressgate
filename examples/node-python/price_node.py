#!/usr/bin/env python3
# Узел-не-агент: считает цены по нашему прайсу.
#
# Внутри нет ни LLM, ни агента — только арифметика из прайса и протокол шлюза.
# Смысл узла: показать, что нодой может быть любой процесс.
#
#   python price_node.py --task T1 --gen 1 --worker py-prices-1 \
#       --box buyer --reply est --prices data/prices.json --out result.json
#
# Что делает:
#   1. забирает старейший файл из своего ящика (share take) и сверяет sha256;
#   2. читает запрос {items: [{name, qty}]} и ищет позиции в прайсе;
#   3. считает розницу и нашу цену = розница − скидка прайса;
#   4. кладёт результат в ящик заказчика (share done);
#   5. аренду НЕ закрывает: пока аренда жива, шлюз может засвидетельствовать
#      происхождение (узел + задача + поколение), а закрывает её релиз после
#      выпуска. Узел не выдаёт себе разрешение — и не объявляет задачу закрытой.
#
# Чего узел НЕ делает: не выдумывает цены. Позиции, которых нет в прайсе,
# уходят в missing с причиной — пусть закупщик ищет, а не догадка в смете.
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from decimal import Decimal, ROUND_HALF_UP

# Windows-консоль по умолчанию cp1251: без этого вывод с «→» падает
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')


def money(value):
    return float(Decimal(str(value)).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP))


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


class Tools:
    """Протокол узла — это CLI шлюза. Никакой особой библиотеки пока нет."""

    def __init__(self, root, node='node'):
        self.root = root
        self.node = node

    def run(self, tool, *args):
        cmd = [self.node, os.path.join(self.root, 'tools', tool)] + [str(a) for a in args]
        p = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', errors='replace')
        return p.returncode, ((p.stdout or '') + (p.stderr or '')).strip()

    def json_line(self, tool, *args):
        _, out = self.run(tool, *args)
        for line in reversed([x for x in out.splitlines() if x.strip()]):
            try:
                return json.loads(line)
            except Exception:
                continue
        return None


def load_request(path):
    with open(path, encoding='utf-8') as f:
        data = json.load(f)
    if isinstance(data, list):
        data = {'items': data}
    items = []
    for raw in data.get('items') or []:
        if isinstance(raw, str):
            items.append({'name': raw, 'qty': 1})
        else:
            items.append({'name': str(raw.get('name') or ''), 'qty': float(raw.get('qty') or 1)})
    return data, items


def load_prices(path):
    with open(path, encoding='utf-8') as f:
        book = json.load(f)
    note = str(book.get('note') or '')
    date = (re.search(r'(\d{2}\.\d{2}\.\d{4})', note) or [None, None])[1]
    return book, note, date


def lookup(book, name):
    needle = name.lower().strip()
    for row in book.get('matches') or []:
        key = str(row.get('match') or '').lower().strip()
        if key and key in needle:
            return row
    return None


def main():
    ap = argparse.ArgumentParser(description='узел цен: прайс → позиции → результат')
    ap.add_argument('--root', required=True, help='корень проекта (там tools/)')
    ap.add_argument('--worker', required=True, help='id узла')
    ap.add_argument('--box', default='buyer', help='ящик, откуда берём запрос')
    ap.add_argument('--reply', default='est', help='ящик, куда кладём результат')
    ap.add_argument('--prices', required=True, help='прайс с источниками (json)')
    ap.add_argument('--task', default='', help='id задачи в аренде')
    ap.add_argument('--gen', default='', help='поколение аренды')
    ap.add_argument('--out', required=True, help='куда записать результат')
    ap.add_argument('--node', default='node', help='путь к node')
    args = ap.parse_args()

    tools = Tools(args.root, args.node)

    taken = tools.json_line('share.js', 'take', '--box', args.box, '--worker', args.worker)
    if not taken or not taken.get('path'):
        print('нет файла в ящике ' + args.box)
        return 1
    request_path = taken['path'] if os.path.isabs(taken['path']) else os.path.join(args.root, taken['path'])
    real_sha = sha256(request_path)
    if taken.get('sha256') and taken['sha256'] != real_sha:
        tools.run('share.js', 'fail', taken['id'], '--why', 'sha256 не совпал')
        print('ОТКАЗ: файл изменился по дороге (sha не совпал)')
        return 2
    print('взял запрос: ' + str(taken.get('name')) + ' · sha ' + real_sha[:12])

    payload, items = load_request(request_path)
    book, note, date = load_prices(args.prices)
    discount = Decimal(str(book.get('discount') or 0))

    positions, missing = [], []
    retail_sum = Decimal('0')
    our_sum = Decimal('0')
    for item in items:
        row = lookup(book, item['name'])
        if not row:
            missing.append({'name': item['name'], 'qty': item['qty'], 'why': 'в прайсе нет — цену не выдумываю'})
            continue
        retail = Decimal(str(row.get('mat') or 0))
        our = retail * (Decimal('1') - discount)
        qty = Decimal(str(item['qty']))
        retail_sum += retail * qty
        our_sum += our * qty
        positions.append({
            'name': item['name'],
            'qty': float(qty),
            'matched': row.get('match'),
            'retail': money(retail),
            'our': money(our),
            'sum_retail': money(retail * qty),
            'sum_our': money(our * qty),
            'source': note,
            'date': date,
        })

    result = {
        'ok': bool(positions),
        'kind': 'price_lookup',
        'node': args.worker,
        'task': args.task,
        'gen': args.gen,
        'input': {'file': os.path.basename(request_path), 'sha256': real_sha, 'note': payload.get('note', '')},
        'prices': {
            'file': os.path.basename(args.prices),
            'note': note,
            'date': date,
            'discount': float(discount),
            'sha256': sha256(args.prices),
        },
        'positions': positions,
        'missing': missing,
        'totals': {
            'retail': money(retail_sum),
            'our': money(our_sum),
            'discount_total': money(retail_sum - our_sum),
        },
    }

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, 'w', encoding='utf-8') as f:
        json.dump(result, f, ensure_ascii=False, indent=1)

    base = os.path.splitext(os.path.basename(request_path))[0]
    code, out = tools.run('share.js', 'done', taken['id'], '--to', args.reply,
                          '--name', 'result-' + base + '.json', '--result', args.out)
    print('результат в ящик ' + args.reply + ': ' + ('да' if code == 0 else out[:80]))

    # аренду держим до выпуска: сертификат должен видеть живую аренду этого узла
    if args.task and args.gen:
        print('аренда жива: ' + args.task + ' поколение ' + args.gen
              + ' — закрывает релиз после выпуска, а не узел')

    print('позиций: %d · без цены: %d · розница %.2f · наша %.2f' % (
        len(positions), len(missing), money(retail_sum), money(our_sum)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
