#!/usr/bin/env python3
# Узел цен у поставщика A: настоящий поставщик через их API.
#
#   python supplier_a_node.py --root . --worker sup-a-1 --box buyer --reply est \
#       --task T1 --gen 1 --out result.json [--api https://example.invalid]
#
# Что делает:
#   1. забирает запрос из ящика (Box.take) и сверяет sha256;
#   2. по каждой позиции спрашивает поиск поставщика A (POST /api/pages/resolve/);
#   3. берёт РОЗНИЧНУЮ цену и пересчитывает к единице сметы (км → метр, упаковка → штука);
#   4. наша цена = розница − скидка (по умолчанию 10 %, как в экономике смет);
#   5. кладёт результат в ящик, оставляет подписанную квитанцию, аренду не закрывает.
#
# Правила, которые узел не нарушает:
#   • цену не выдумывает: нет товара или нет цены — позиция уходит в missing с причиной;
#   • не берёт oldPrice/распродажу: это не розничная цена;
#   • рядом с каждой ценой — ссылка на товар и время снятия;
#   • вход идентифицируется хешем, содержимое в квитанцию не идёт.
import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP


def money(value):
    return float(Decimal(str(value)).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP))


def now_iso():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def api_search(base, query, timeout=25):
    """Поиск у поставщика A. Возвращает список товаров или бросает исключение."""
    body = json.dumps({'url': '/search/?q=' + query}).encode('utf-8')
    req = urllib.request.Request(
        base.rstrip('/') + '/api/pages/resolve/',
        data=body,
        method='POST',
        headers={
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': 'Mozilla/5.0 (EgressGate node)',
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode('utf-8'))
    return ((data or {}).get('data') or {}).get('products') or []


def retail_price(product):
    """Розничная цена из карточки; oldPrice/распродажу не берём."""
    for p in product.get('prices') or []:
        if 'Розничная' in str(p.get('textFull') or ''):
            try:
                return Decimal(str(p.get('price')))
            except Exception:
                return None
    return None


def unit_price(product, rub):
    """Цена за единицу сметы: км → метр, упаковка → штука, иначе как есть."""
    mr = product.get('measureAndRatio') or {}
    measure = str(mr.get('measure') or '')
    try:
        ratio = Decimal(str(mr.get('ratio') or 1))
    except Exception:
        ratio = Decimal('1')
    if 'км' in measure.lower():
        return 'м', rub * ratio / Decimal('1000')
    if '100' in measure or 'упак' in measure.lower():
        return 'шт', rub / (ratio or Decimal('100'))
    return measure or 'ед', rub


def availability(product):
    a = product.get('availability')
    if not a:
        return ''
    if isinstance(a, str):
        return a
    return str(a.get('text') or a.get('name') or a.get('value') or '')


STOP = {'для', 'под', 'или', 'при', 'без', 'воды', 'вод', 'мм', 'см', 'шт'}
PUNCT = '.,;:()[]{}/\\|+-–—"«»\''


def tokens(value):
    s = str(value or '').lower().replace('х', 'x').replace('ё', 'е')
    for ch in PUNCT:
        s = s.replace(ch, ' ')
    out = []
    for w in s.split():
        if len(w) >= 3 and w not in STOP:
            out.append(w)
    return out


def match_score(query, product):
    """Сколько значимых слов запроса есть в названии товара. Ноль — это «не то»."""
    q = tokens(query)
    p = tokens(product.get('name') or '')
    if not q or not p:
        return 0
    score = sum(1 for w in q if w in p)
    # числа с «x» (сечения, размеры) сравниваем отдельно: 2x0.5 против 2x0,5
    qn = [w for w in q if 'x' in w]
    pn = [w for w in p if 'x' in w]
    if qn and pn:
        score += sum(1 for w in qn if w in pn)
    return score


def pick_product(products, query):
    """Лучший товар по совпадению слов; если ничего не совпало — None (не выдумываем)."""
    best = None
    best_score = 0
    for p in products:
        rub = retail_price(p)
        if not rub or rub <= 0:
            continue
        score = match_score(query, p)
        if score > best_score:
            best, best_score = p, score
    if best is None:
        return None, 0, products
    return best, best_score, products


def parse_args():
    ap = argparse.ArgumentParser(description='узел цен поставщика A через API поставщика')
    ap.add_argument('--root', required=True, help='корень проекта (tools/, sdk/)')
    ap.add_argument('--worker', required=True, help='id узла')
    ap.add_argument('--box', default='buyer', help='ящик с запросом')
    ap.add_argument('--reply', default='est', help='ящик для результата')
    ap.add_argument('--task', default='', help='id задачи в аренде')
    ap.add_argument('--gen', default='', help='поколение аренды')
    ap.add_argument('--out', required=True, help='куда записать результат')
    ap.add_argument('--api', default=os.environ.get('SUP_A_API', 'https://example.invalid'), help='адрес API (для проверки — свой)')
    ap.add_argument('--discount', default='', help='скидка, если нет прайса (по умолчанию 0.1)')
    ap.add_argument('--node', default='node', help='путь к node')
    return ap.parse_args()


def discount_of(root, arg_value):
    if arg_value:
        return Decimal(str(arg_value))
    book = os.path.join(root, 'data', 'prices.json')
    try:
        with open(book, encoding='utf-8') as f:
            return Decimal(str(json.load(f).get('discount') or 0))
    except Exception:
        return Decimal('0.1')


def main():
    args = parse_args()
    sys.path.insert(0, os.path.join(args.root, 'sdk', 'python'))
    from egressgate_node import Box, Node, Refused, Result, sha256, utf8_stdout

    utf8_stdout()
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
    print('взял запрос: ' + str(taken.get('name')) + ' · sha ' + real_sha[:12])

    with open(request_path, encoding='utf-8') as f:
        payload = json.load(f)
    items = payload.get('items') or []
    if isinstance(items, list) and items and isinstance(items[0], str):
        items = [{'name': x, 'qty': 1} for x in items]

    discount = discount_of(args.root, args.discount)
    fetched_at = now_iso()
    positions = []
    retail_sum = Decimal('0')
    our_sum = Decimal('0')

    result = Result(node.id, 'price_lookup', task=args.task, gen=work['gen'])
    result.attach_input(request_path)
    result.set('prices', {'source': 'Поставщик A', 'api': args.api.rstrip('/') + '/api/pages/resolve/',
                          'date': fetched_at, 'discount': float(discount),
                          'our_rule': 'наша = цена клиента поставщика, если есть; иначе розница − скидка'})

    for item in items:
        name = str(item.get('name') or '')
        qty = Decimal(str(item.get('qty') or 1))
        try:
            products = api_search(args.api, name)
        except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError, ValueError) as e:
            result.miss(name, 'поставщик A не ответил: ' + type(e).__name__, float(qty))
            continue
        picked, score, products = pick_product(products, name)
        if not picked:
            # есть товары с ценой, но ни один не похож на запрос — не подставляем чужую цену
            first = (products[0] or {}).get('name') if products else ''
            why = ('найдено не то: ' + str(first)[:60] + ' — не выдумываю') if first else 'у поставщика A нет розничной цены — не выдумываю'
            result.miss(name, why, float(qty))
            print('  ' + name + ' → ' + why)
            continue
        product = picked
        rub = retail_price(product)
        per, unit_rub = unit_price(product, rub)
        our = unit_rub * (Decimal('1') - discount)
        retail_sum += unit_rub * qty
        our_sum += our * qty
        positions.append({
            'name': name,
            'qty': float(qty),
            'matched': product.get('name') or '',
            'match_score': score,
            'unit': per,
            'retail': money(unit_rub),
            'client': {'coef': 1.1, 'unit': money(unit_rub * Decimal('1.1'))},
            'our': money(our),
            'sum_retail': money(unit_rub * qty),
            'sum_our': money(our * qty),
            'stock': availability(product),
            'article': str(product.get('article') or ''),
            'link': args.api.rstrip('/') + str(product.get('url') or ''),
            'pack': {'price': float(rub), 'measure': (product.get('measureAndRatio') or {}).get('measure') or '',
                     'ratio': (product.get('measureAndRatio') or {}).get('ratio') or 1},
            'source': 'Поставщик A',
            'our_source': 'формула: розница − скидка (у поставщика A нет цены клиента)',
            'fetched_at': fetched_at,
        })
        print('  ' + name + ' → ' + str(product.get('name'))[:60] + ' · ' + format(money(unit_rub), '.2f') + ' ₽/' + per)

    result.set('positions', positions)
    result.set('totals', {'retail': money(retail_sum), 'our': money(our_sum),
                          'discount_total': money(retail_sum - our_sum)})
    if not positions:
        result.fail('ни одна позиция не получила цену — пустой результат не отдаю')

    out_path = result.write(args.out)
    base = os.path.splitext(os.path.basename(request_path))[0]

    # квитанция до возврата файла: share done убирает вход в архив
    rec_path = None
    if args.task and work['gen']:
        rec = node.receipt('price_lookup', request_path, out_path, lease=args.task, gen=work['gen'])
        rec_path = os.path.join(os.path.dirname(os.path.abspath(args.out)), 'receipt-' + base + '.json')
        with open(rec_path, 'w', encoding='utf-8') as f:
            json.dump(rec, f, ensure_ascii=False, indent=1)

    box.done(taken['id'], to=args.reply, name='result-' + base + '.json', result=out_path)
    print('результат в ящик ' + args.reply + ': да · конверт v1, sha входа ' + real_sha[:12])
    if rec_path:
        print('квитанция: ' + os.path.basename(rec_path) + ' · подписана: ' + str(rec.get('signed_by')))
    if args.task and work['gen']:
        print('аренда жива: ' + args.task + ' поколение ' + str(work['gen']))
    print('позиций: %d · без цены: %d · розница %.2f · наша %.2f' % (
        len(positions), len(result.data['missing']), money(retail_sum), money(our_sum)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
