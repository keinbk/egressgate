#!/usr/bin/env python3
# Узел цен у поставщика B: API поставщика по артикулу и по названию.
#
#   python supplier_b_node.py --build-index              собрать местный указатель названий
#   python supplier_b_node.py --root . --worker sup-b-1 --box buyer --reply est \
#       --task T1 --gen 1 --out result.json [--index data/sup_b_index.json]
#
# Особенность поставщика: поиска по названию у него нет, есть только /finditem по
# артикулу производителя. Поэтому узел держит свой указатель из /position (название →
# код), а если в запросе есть артикул — идёт напрямую в /finditem.
#
# Что берёт: розничную цену (Retail_w_VAT) и, если есть, нашу закупочную
# (Personal_w_VAT — цена клиента со скидками). Единица сметы считается из UOM:
# «УП.25 м» → за метр, «УП.100 ШТ» → за штуку.
#
# Правила те же, что у узла поставщика A: цену не выдумываем, рядом ссылка на товар и время.
import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP

BASE = os.environ.get('SUP_B_API', 'https://example.invalid/rs')
# Креды берём только из окружения: RS_LOGIN / RS_PASS или файл по пути RS_AUTH_FILE.
# Путь к файлу задаёт владелец на своей машине — в публичный проект он не попадает.
STOCK = 96
PAUSE = 0.25  # лимит 150 запросов / 30 с


def money(value):
    return float(Decimal(str(value)).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP))


def now_iso():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def auth_header():
    login = os.environ.get('RS_LOGIN', '')
    password = os.environ.get('RS_PASS', '')
    auth_file = os.environ.get('RS_AUTH_FILE', '')
    if not login and auth_file and os.path.exists(auth_file):
        raw = open(auth_file, encoding='utf-8').read().strip()
        if ':' in raw:
            login, password = raw.split(':', 1)
    if not login or not password:
        raise SystemExit('нет доступа: задай RS_LOGIN / RS_PASS или RS_AUTH_FILE с файлом «логин:пароль»')
    import base64
    return 'Basic ' + base64.b64encode(('%s:%s' % (login, password)).encode()).decode()


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    headers = {'Authorization': auth_header(), 'Accept': 'application/json'}
    if data:
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read().decode('utf-8', errors='replace'))
    except urllib.error.HTTPError as e:
        return {'__error': 'HTTP %s: %s' % (e.code, e.read().decode('utf-8', errors='replace')[:160])}
    except Exception as e:
        return {'__error': type(e).__name__ + ': ' + str(e)[:120]}


# ── указатель названий ──────────────────────────────────────────────────────
def build_index(path, max_pages=40):
    out = {'built_at': now_iso(), 'stock': STOCK, 'rows_count': 0, 'items': []}
    page = 1
    while page <= max_pages:
        d = call('GET', '/position/%d/instock?page=%d&rows=1000' % (STOCK, page))
        if '__error' in d:
            print('ошибка страницы %d: %s' % (page, d['__error'][:120]))
            break
        items = d.get('items') or []
        for it in items:
            out['items'].append({
                'code': it.get('CODE'),
                'vendor': it.get('VENDOR_CODE'),
                'name': it.get('NAME'),
                'brand': it.get('BRAND'),
                'uom': it.get('UOM'),
            })
        meta = d.get('meta') or {}
        total = meta.get('rows_count') or 0
        last = meta.get('last_page') or page
        print('страница %d: +%d (всего %d из %d)' % (page, len(items), len(out['items']), total))
        if page >= last or not items:
            break
        page += 1
        time.sleep(PAUSE)
    out['rows_count'] = len(out['items'])
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False)
    print('указатель: %s · позиций %d' % (path, out['rows_count']))
    return out


# ── сопоставление названий ─────────────────────────────────────────────────
STOP = {'для', 'под', 'или', 'при', 'без', 'мм', 'см', 'шт', 'уп', 'и', 'в', 'на'}
PIECES = re.compile(r'[a-zа-я]+|[0-9]+(?:\.[0-9]+)?')


def tokens(value):
    """Слова для сравнения. «2х0,5» — это два числа (2 и 0.5), а не одно слово;
    «d16мм» — это d, 16 и мм. Букву «х» внутри слова (бухта, ПВХ) не трогаем."""
    s = str(value or '').lower().replace('ё', 'е').replace(',', '.')
    s = re.sub(r'(?<=\d)[хx](?=\d)', ' ', s)     # размер: 2х0.5 → 2 0.5
    s = re.sub(r'[^a-zа-я0-9.]+', ' ', s)
    out = []
    for piece in PIECES.findall(s):
        piece = piece.strip('.')
        if not piece or piece in STOP:
            continue
        out.append(piece)
    return out


def same(a, b):
    """Одно и то же слово с точностью до окончания: гофра / гофрированная."""
    if a == b:
        return True
    if any(ch.isdigit() for ch in a) or any(ch.isdigit() for ch in b):
        return False  # числа и сечения сравниваем строго: 2х0,5 ≠ 2х0,4
    if min(len(a), len(b)) < 4:
        return False
    return a[:4] == b[:4]


def index_match(index, query):
    """Ищем только полное совпадение по словам запроса.

    В каталоге 35 тысяч позиций, и «похожее» здесь опаснее, чем «не найдено»:
    цена чужого товара выглядит настоящей. Поэтому все значимые слова запроса
    должны найтись в названии, а числа — совпасть точно. Нет такого — нужен артикул.
    """
    q = tokens(query)
    if not q:
        return None, 0, 'пустой запрос'
    best, best_extra, ties = None, 10 ** 6, 0
    for it in index.get('items') or []:
        p = tokens(it.get('name'))
        if not p:
            continue
        if all(any(same(w, x) for x in p) for w in q):
            extra = len(p) - len(q)
            if extra < best_extra:
                best, best_extra, ties = it, extra, 1
            elif extra == best_extra:
                ties += 1
    if best is None:
        return None, 0, 'нет товара со всеми словами запроса — нужен артикул'
    if ties > 1:
        return None, 0, 'несколько похожих товаров — нужен артикул, чтобы не взять чужую цену'
    return best, max(1, len(q)), ''


# ── цена и единица ─────────────────────────────────────────────────────────
def prices_of(code):
    d = call('GET', '/price/' + urllib.parse.quote(str(code)))
    if '__error' in d:
        return d
    return d.get('Price') or {}


def residue_of(code):
    d = call('GET', '/residue/%d/%s' % (STOCK, urllib.parse.quote(str(code))))
    if '__error' in d:
        return {}
    return d


def per_unit(uom, value):
    """Сколько единиц сметы в упаковке и какая это единица."""
    u = str(uom or '').upper()
    m = re.search(r'(\d+(?:[.,]\d+)?)\s*(КМ|МЕТР|М|ШТ)', u)
    qty = Decimal(m.group(1).replace(',', '.')) if m else Decimal('1')
    unit = 'ед'
    if m:
        unit = {'КМ': 'м', 'МЕТР': 'м', 'М': 'м', 'ШТ': 'шт'}.get(m.group(2), 'ед')
        if m.group(2) == 'КМ':
            qty = qty * Decimal('1000')   # упаковка в километрах → метры
    elif 'ШТ' in u:
        unit = 'шт'
    elif 'М' in u:
        unit = 'м'
    if not u.startswith('УП') and 'УП' not in u:
        qty = Decimal('1')
    if qty <= 0:
        qty = Decimal('1')
    return unit, qty


def find_by_article(article):
    d = call('POST', '/finditem', {'vendorCode': str(article)})
    if '__error' in d:
        return None, d['__error']
    items = d.get('items') or []
    return (items[0] if items else None), ('' if items else 'не найдено по артикулу')


def main():
    ap = argparse.ArgumentParser(description='узел цен поставщика B (по артикулу и названию)')
    ap.add_argument('--build-index', action='store_true', help='собрать указатель названий')
    ap.add_argument('--root', default='.', help='корень проекта (tools/, sdk/)')
    ap.add_argument('--worker', default='sup-b-1')
    ap.add_argument('--box', default='buyer')
    ap.add_argument('--reply', default='est')
    ap.add_argument('--task', default='')
    ap.add_argument('--gen', default='')
    ap.add_argument('--out', default='result.json')
    ap.add_argument('--index', default='', help='путь к указателю (по умолчанию data/sup_b_index.json)')
    ap.add_argument('--discount', default='', help='скидка для формулы, если у поставщика нет нашей цены')
    ap.add_argument('--node', default='node', help='путь к node')
    args = ap.parse_args()

    # указатель поставщика лежит с проектом, а не в каталоге хаба: хаб — про задачи
    data_dir = os.path.join(args.root, 'data')
    index_path = args.index or os.environ.get('RS_INDEX') or os.path.join(data_dir, 'sup_b_index.json')

    if args.build_index:
        build_index(index_path)
        return 0

    sys.path.insert(0, os.path.join(args.root, 'sdk', 'python'))
    from egressgate_node import Box, Node, Refused, Result, sha256, utf8_stdout

    utf8_stdout()
    if not os.path.exists(index_path):
        print('нет указателя названий: ' + index_path)
        print('собери: python supplier_b_node.py --build-index')
        return 2
    with open(index_path, encoding='utf-8') as f:
        index = json.load(f)

    node = Node(args.worker, root=args.root, node=args.node)
    box = Box(args.box, root=args.root, worker=node.id, node=args.node)
    try:
        work = node.assigned(args.task) if args.task else {'gen': args.gen or ''}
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
        print('ОТКАЗ [2] файл изменился по дороге')
        return 2

    with open(request_path, encoding='utf-8') as f:
        payload = json.load(f)
    items = payload.get('items') or []
    if items and isinstance(items[0], str):
        items = [{'name': x, 'qty': 1} for x in items]

    fetched_at = now_iso()
    positions, missing = [], []
    retail_sum = Decimal('0')
    our_sum = Decimal('0')

    result = Result(node.id, 'price_lookup', task=args.task, gen=work['gen'])
    result.attach_input(request_path)
    result.set('prices', {'source': 'Поставщик B', 'api': BASE, 'stock': STOCK,
                          'date': fetched_at,
                          'our_rule': 'наша = Personal_w_VAT (цена клиента), если есть; иначе розница − скидка'})

    for item in items:
        name = str(item.get('name') or '')
        qty = Decimal(str(item.get('qty') or 1))
        article = str(item.get('article') or '').strip()
        found, why = (None, 'нужен артикул или название')
        if article:
            found, why = find_by_article(article)
        if not found:
            cand, score, why_idx = index_match(index, name)
            if cand and score > 0:
                found, why = cand, ''
            else:
                missing.append({'name': name, 'qty': float(qty), 'why': why_idx or 'нет цены — не выдумываю'})
                print('  ' + name + ' → нет цены (' + (why_idx or 'нет похожего') + ')')
                continue
        code = found.get('code') if 'code' in found else found.get('CODE')
        nm = found.get('name') if 'name' in found else found.get('NAME')
        vendor = found.get('vendorCode') if 'vendorCode' in found else found.get('VENDOR_CODE')
        uom = found.get('uom') if 'uom' in found else found.get('UOM')

        p = prices_of(code)
        time.sleep(PAUSE)
        if not p or '__error' in p:
            missing.append({'name': name, 'qty': float(qty), 'why': 'цены нет: ' + str((p or {}).get('__error') or 'пусто')})
            print('  ' + name + ' → цены нет')
            continue
        retail = p.get('Retail_w_VAT')
        personal = p.get('Personal_w_VAT')
        if not retail:
            missing.append({'name': name, 'qty': float(qty), 'why': 'у поставщика нет розничной цены — не выдумываю'})
            print('  ' + name + ' → нет розничной цены')
            continue
        unit, per_pack = per_unit(uom, retail)
        retail_unit = Decimal(str(retail)) / per_pack
        if personal:
            our_unit = Decimal(str(personal)) / per_pack
            our_source = 'Personal_w_VAT (наша закупка)'
        else:
            our_unit = retail_unit * (Decimal('1') - discount_value(args, data_dir))
            our_source = 'формула: розница − скидка'

        rest = residue_of(code)
        time.sleep(PAUSE)
        retail_sum += retail_unit * qty
        our_sum += our_unit * qty
        positions.append({
            'name': name,
            'qty': float(qty),
            'matched': nm or '',
            'article': str(vendor or ''),
            'code': str(code or ''),
            'unit': unit,
            'pack_uom': str(uom or ''),
            'pack_qty': float(per_pack),
            'pack_retail': money(Decimal(str(retail))),
            'pack_personal': money(Decimal(str(personal))) if personal else None,
            'retail': money(retail_unit),
            'client': {'coef': 1.1, 'unit': money(retail_unit * Decimal('1.1'))},
            'our': money(our_unit),
            'our_source': our_source,
            'sum_retail': money(retail_unit * qty),
            'sum_our': money(our_unit * qty),
            'stock': str(rest.get('Residue') or ''),
            'arrival': str((rest.get('partnerQuantityInfo') or {}).get('estimatedArrivalDate') or ''),
            'link': 'https://example.invalid/search?q=' + urllib.parse.quote(str(vendor or code or '')),
            'source': 'Поставщик B',
            'fetched_at': fetched_at,
        })
        print('  %s → %s · розница %.2f ₽/%s · наша %.2f (%s)' % (
            name, str(nm)[:45], money(retail_unit), unit, money(our_unit), our_source[:12]))

    result.set('positions', positions)
    result.set('missing', missing)
    result.set('totals', {'retail': money(retail_sum), 'our': money(our_sum),
                          'discount_total': money(retail_sum - our_sum)})
    if not positions:
        result.fail('ни одна позиция не получила цену — пустой результат не отдаю')

    out_path = result.write(args.out)
    base = os.path.splitext(os.path.basename(request_path))[0]
    rec_path = None
    if args.task and work['gen']:
        rec = node.receipt('price_lookup', request_path, out_path, lease=args.task, gen=work['gen'])
        rec_path = os.path.join(os.path.dirname(os.path.abspath(args.out)), 'receipt-sup-b-' + base + '.json')
        with open(rec_path, 'w', encoding='utf-8') as f:
            json.dump(rec, f, ensure_ascii=False, indent=1)

    box.done(taken['id'], to=args.reply, name='result-sup-b-' + base + '.json', result=out_path)
    print('результат в ящик ' + args.reply + ': да · позиций %d, без цены %d' % (len(positions), len(missing)))
    if rec_path:
        print('квитанция: ' + os.path.basename(rec_path) + ' · подписана: ' + str(rec.get('signed_by')))
    print('розница %.2f · наша %.2f' % (money(retail_sum), money(our_sum)))
    return 0


def discount_value(args, data_dir):
    if args.discount:
        return Decimal(str(args.discount))
    book = os.path.join(data_dir, 'prices.json')
    try:
        with open(book, encoding='utf-8') as f:
            return Decimal(str(json.load(f).get('discount') or 0))
    except Exception:
        return Decimal('0.1')


if __name__ == '__main__':
    sys.exit(main())
