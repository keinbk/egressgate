#!/usr/bin/env python3
"""Один поставщик, один запрос цен — для офисных узлов sup-*.

    python examples/node-python/supplier_quote.py --supplier sup-a \\
        --items '[{"name":"Кабель КСПВ 2х0,5","qty":200,"unit":"м"}]' --root .

Логику не дублируем: берём функции из проверенных узлов supplier_a_node.py и
supplier_b_node.py. Наружу печатаем JSON: позиции с розницей и нашей закупкой,
чего нет — в missing с причиной (не выдумываем).

Ключи поставщика B — только из окружения (RS_LOGIN/RS_PASS или RS_AUTH_FILE).
Адрес API поставщика A — из окружения SUP_A_API (в проекте только заглушка).
"""
import argparse
import json
import os
import sys
from decimal import Decimal

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


def out(data):
    sys.stdout.write(json.dumps(data, ensure_ascii=False) + '\n')


def fail(code, reason):
    out({'ok': False, 'code': code, 'why': reason})
    return code


def strict_ok(query, product):
    """Все значимые слова запроса есть в названии товара, числа совпали точно.

    Иначе одно общее слово («камера», «кабель») подставляет чужой товар:
    на «камеру LTV-2CNT21» поставщик A предлагал монтажную коробку для камер.
    """
    import supplier_a_node as t
    q = t.tokens(query)
    p = t.tokens(product.get('name') or '')
    if not q or not p:
        return False
    for w in q:
        if any(ch.isdigit() for ch in w):
            if w not in p:
                return False
        elif not any((x == w) or (len(x) >= 4 and w[:4] == x[:4]) for x in p):
            return False
    return True


def do_sup_a(items, root, api, discount):
    import supplier_a_node as t
    from decimal import Decimal

    positions, missing = [], []
    for it in items:
        name = str(it.get('name') or '').strip()
        qty = float(it.get('qty') or 1)
        if not name:
            continue
        try:
            products = t.api_search(api, name)
        except Exception as e:  # сеть, лимит, 5xx — честно говорим, не подставляем цену
            missing.append({'name': name, 'why': 'поиск поставщика A не ответил: ' + str(e)[:80]})
            continue
        best, score, _ = t.pick_product(products, name)
        if not best or score == 0 or not strict_ok(name, best):
            missing.append({'name': name, 'why': 'в поиске поставщика A нет точного совпадения — не выдумываю'})
            continue
        rub = t.retail_price(best)
        if not rub:
            missing.append({'name': name, 'why': 'у товара поставщика A нет розничной цены'})
            continue
        unit, per = t.unit_price(best, rub)
        our = per * (Decimal('1') - discount)
        positions.append({
            'name': name, 'qty': qty, 'unit': unit, 'retail': float(t.money(per)),
            'our': float(t.money(our)), 'our_source': 'формула: розница − скидка',
            'supplier': 'Поставщик A', 'lead_time': 0, 'product': str(best.get('name') or ''),
            'link': str(best.get('url') or ''), 'match_score': score,
        })
    return {'ok': True, 'supplier': 'Поставщик A', 'mode': 'live', 'positions': positions, 'missing': missing}


def do_sup_b(items, root, index_path, discount):
    import supplier_b_node as r
    from decimal import Decimal

    if not os.path.exists(index_path):
        return {'ok': False, 'code': 2, 'why': 'нет указателя названий: ' + index_path}
    with open(index_path, encoding='utf-8') as f:
        index = json.load(f)
    positions, missing = [], []
    for it in items:
        name = str(it.get('name') or '').strip()
        qty = float(it.get('qty') or 1)
        if not name:
            continue
        cand, score, why = r.index_match(index, name)
        if not cand:
            missing.append({'name': name, 'why': why or 'нет совпадения — нужен артикул'})
            continue
        code = cand.get('code')
        price = r.prices_of(code)
        if not price:
            missing.append({'name': name, 'why': 'поставщик B не дал цену по коду ' + str(code)})
            continue
        retail = price.get('Retail_w_VAT')
        personal = price.get('Personal_w_VAT')
        if retail in (None, ''):
            missing.append({'name': name, 'why': 'нет розничной цены у позиции ' + str(code)})
            continue
        unit, qty_in_pack = r.per_unit(cand.get('uom'), Decimal(str(retail)))
        retail_unit = Decimal(str(retail)) / qty_in_pack
        if personal not in (None, ''):
            our = Decimal(str(personal)) / qty_in_pack
            source = 'Personal_w_VAT (наша закупка)'
        else:
            our = retail_unit * (Decimal('1') - discount)
            source = 'формула: розница − скидка'
        positions.append({
            'name': name, 'qty': qty, 'unit': unit, 'retail': float(r.money(retail_unit)),
            'our': float(r.money(our)), 'our_source': source,
            'supplier': 'Поставщик B', 'lead_time': 0,
            'product': str(cand.get('name') or ''), 'code': str(code), 'match_score': score,
        })
    return {'ok': True, 'supplier': 'Поставщик B', 'mode': 'live', 'positions': positions, 'missing': missing}


def main():
    ap = argparse.ArgumentParser(description='цены одного поставщика для офиса')
    ap.add_argument('--supplier', required=True, choices=['sup-a', 'sup-b'])
    ap.add_argument('--items', required=True, help='JSON-список позиций')
    ap.add_argument('--root', default=ROOT)
    ap.add_argument('--api', default=os.environ.get('SUP_A_API', 'https://example.invalid'))
    ap.add_argument('--index', default='')
    ap.add_argument('--discount', default='')
    args = ap.parse_args()

    raw = args.items
    if raw.startswith('@'):
        try:
            raw = open(raw[1:], encoding='utf-8').read()
        except Exception as e:
            return fail(2, 'файл позиций не читается: ' + str(e))
    try:
        items = json.loads(raw)
    except Exception as e:
        return fail(2, 'items не разобрались: ' + str(e))
    if isinstance(items, list) and items and isinstance(items[0], str):
        items = [{'name': x, 'qty': 1} for x in items]

    discount = Decimal(args.discount) if args.discount else None
    if discount is None:
        try:
            with open(os.path.join(args.root, 'data', 'prices.json'), encoding='utf-8') as f:
                discount = Decimal(str(json.load(f).get('discount') or 0.1))
        except Exception:
            discount = Decimal('0.1')

    try:
        if args.supplier == 'sup-a':
            res = do_sup_a(items, args.root, args.api, discount)
        else:
            index_path = args.index or os.environ.get('RS_INDEX') or os.path.join(args.root, 'data', 'sup_b_index.json')
            res = do_sup_b(items, args.root, index_path, discount)
    except SystemExit as e:
        return fail(int(e.code or 2), 'поставщик остановился: код ' + str(e.code))
    except Exception as e:
        return fail(5, 'ошибка поставщика: ' + str(e)[:160])

    out(res)
    return 0 if res.get('ok') else int(res.get('code') or 5)


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.exit(main())
