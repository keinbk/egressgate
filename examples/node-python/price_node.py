#!/usr/bin/env python3
# Узел-не-агент: считает цены по нашему прайсу. Через SDK контракта узла.
#
# Внутри нет ни LLM, ни агента — только прайс, арифметика и протокол шлюза.
# Смысл узла: показать, что нодой может быть любой процесс.
#
#   python price_node.py --task T1 --worker py-prices-1 \
#       --box buyer --reply est --prices data/prices.json --out result.json
#
# Что делает:
#   1. забирает старейший файл из своего ящика (Box.take) и сверяет sha256;
#   2. читает запрос {items: [{name, qty}]} и ищет позиции в прайсе;
#   3. считает розницу и нашу цену = розница − скидка прайса;
#   4. собирает конверт результата (Result) и кладёт его в ящик заказчика;
#   5. аренду НЕ закрывает: пока аренда жива, шлюз может засвидетельствовать
#      происхождение (узел + задача + поколение), а закрывает её релиз после
#      выпуска. Узел не выдаёт себе разрешение и не объявляет задачу закрытой.
#
# Чего узел НЕ делает: не выдумывает цены. Позиции, которых нет в прайсе,
# уходят в missing с причиной — пусть закупчик ищет, а не догадка в смете.
import argparse
import json
import os
import re
import sys
from decimal import Decimal, ROUND_HALF_UP

# Windows-консоль по умолчанию cp1251: без этого вывод с «→» падает
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')


def money(value):
    return float(Decimal(str(value)).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP))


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
    ap = argparse.ArgumentParser(description='узел цен: прайс → позиции → результат (через SDK)')
    ap.add_argument('--root', required=True, help='корень проекта (там tools/ и sdk/)')
    ap.add_argument('--worker', required=True, help='id узла')
    ap.add_argument('--box', default='buyer', help='ящик, откуда берём запрос')
    ap.add_argument('--reply', default='est', help='ящик, куда кладём результат')
    ap.add_argument('--prices', required=True, help='прайс с источниками (json)')
    ap.add_argument('--task', default='', help='id задачи в аренде')
    ap.add_argument('--gen', default='', help='поколение аренды (если задача не найдена в хабе)')
    ap.add_argument('--out', required=True, help='куда записать результат')
    ap.add_argument('--node', default='node', help='путь к node')
    args = ap.parse_args()

    sys.path.insert(0, os.path.join(args.root, 'sdk', 'python'))
    from egressgate_node import Box, Node, Refused, Result, sha256, utf8_stdout

    utf8_stdout()

    node = Node(args.worker, root=args.root, node=args.node)
    box = Box(args.box, root=args.root, worker=node.id, node=args.node)

    try:
        work = node.assigned(args.task) if args.task else {'gen': args.gen or '', 'owner': node.id}
    except Refused as e:
        print('ОТКАЗ [' + str(e.code) + '] ' + e.reason)
        return e.code or 3

    taken = box.take()
    if not taken:
        print('нет файла в ящике ' + args.box)
        return 1
    request_path = taken['path'] if os.path.isabs(taken['path']) else os.path.join(args.root, taken['path'])
    real_sha = sha256(request_path)
    if taken.get('sha256') and taken['sha256'] != real_sha:
        box.fail(taken['id'], 'sha256 не совпал')
        print('ОТКАЗ [2] файл изменился по дороге (sha не совпал)')
        return 2
    print('взял запрос: ' + str(taken.get('name')) + ' · sha ' + real_sha[:12])

    payload, items = load_request(request_path)
    book, note, date = load_prices(args.prices)
    discount = Decimal(str(book.get('discount') or 0))

    positions = []
    retail_sum = Decimal('0')
    our_sum = Decimal('0')
    result = Result(node.id, 'price_lookup', task=args.task, gen=work['gen'])
    result.attach_input(request_path)
    result.set('prices', {
        'file': os.path.basename(args.prices),
        'note': note,
        'date': date,
        'discount': float(discount),
    })

    for item in items:
        row = lookup(book, item['name'])
        if not row:
            result.miss(item['name'], 'в прайсе нет — цену не выдумываю', item['qty'])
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
            'client': {'coef': 1.1, 'unit': money(retail * Decimal('1.1'))},
            'our': money(our),
            'sum_retail': money(retail * qty),
            'sum_our': money(our * qty),
            'source': note,
            'date': date,
            'our_source': 'формула: розница − скидка прайса',
        })

    result.set('positions', positions)
    result.set('totals', {
        'retail': money(retail_sum),
        'our': money(our_sum),
        'discount_total': money(retail_sum - our_sum),
    })
    if payload.get('note'):
        result.set('request_note', payload.get('note'))
    if not positions:
        result.fail('ни одна позиция не нашлась в прайсе')

    out_path = result.write(args.out)
    base = os.path.splitext(os.path.basename(request_path))[0]

    # Квитанция считается ДО возврата файла в ящик: share done убирает вход в архив,
    # и после него хеш входа уже не посчитать. Порядок: работа → квитанция → ящик.
    rec_path = None
    if args.task and work['gen']:
        rec = node.receipt('price_lookup', request_path, out_path, lease=args.task, gen=work['gen'])
        rec_path = os.path.join(os.path.dirname(os.path.abspath(args.out)), 'receipt-' + base + '.json')
        with open(rec_path, 'w', encoding='utf-8') as f:
            json.dump(rec, f, ensure_ascii=False, indent=1)

    box.done(taken['id'], to=args.reply, name='result-' + base + '.json', result=out_path)
    print('результат в ящик ' + args.reply + ': да · конверт v1, sha входа ' + real_sha[:12])
    if rec_path:
        print('квитанция: ' + os.path.basename(rec_path) + ' · ' + str(rec.get('schema')) + ' · подписана: ' + str(rec.get('signed_by')))

    # аренду держим до выпуска: сертификат должен видеть живую аренду этого узла
    if args.task and work['gen']:
        print('аренда жива: ' + args.task + ' поколение ' + str(work['gen'])
              + ' — закрывает релиз после выпуска, а не узел')

    print('позиций: %d · без цены: %d · розница %.2f · наша %.2f' % (
        len(positions), len(result.data['missing']), money(retail_sum), money(our_sum)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
