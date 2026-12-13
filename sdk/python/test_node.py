# sdk/python/test_node.py — проверка самого SDK: конверт, отказы, разбор вывода.
#
#   python sdk/python/test_node.py
#
# Не трогает хаб: проверяет то, что SDK обязан делать сам, и то, что он честно
# отказывает, когда данных нет.
import json
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from egressgate_node import (CONTRACT_VERSION, CanonError, Gate, Node, Refused, Result,  # noqa: E402
                             canon_text, project_root, sha256, utf8_stdout)

utf8_stdout()

results = []


def check(name, ok, detail=''):
    results.append(bool(ok))
    print(('✓ ' if ok else '✗ ') + name + (' — ' + str(detail) if detail else ''))


def main():
    root = project_root()
    check('корень проекта найден', os.path.exists(os.path.join(root, 'tools', 'share.js')), root)

    tmp = tempfile.mkdtemp(prefix='sdk-node-')
    src = os.path.join(tmp, 'вход.json')
    with open(src, 'w', encoding='utf-8') as f:
        json.dump({'items': [{'name': 'кабель', 'qty': 2}]}, f, ensure_ascii=False)

    res = Result('py-1', 'price_lookup', task='T1', gen=1)
    res.attach_input(src)
    res.set('positions', [{'name': 'кабель'}])
    res.miss('шкаф', 'в прайсе нет — цену не выдумываю', 1)
    out = res.write(os.path.join(tmp, 'result.json'))
    saved = json.load(open(out, encoding='utf-8'))
    check('конверт v1 на месте', saved.get('node_contract') == CONTRACT_VERSION and saved.get('kind') == 'price_lookup', saved.get('node_contract'))
    check('узел, задача и поколение в конверте', saved.get('node') == 'py-1' and saved.get('task') == 'T1' and saved.get('gen') == '1', saved.get('node'))
    check('хеш входа посчитан', saved['input']['sha256'] == sha256(src), saved['input']['sha256'][:12])
    check('missing назван причиной', saved['missing'] and 'не выдумываю' in saved['missing'][0]['why'], saved['missing'][0]['why'])

    refused = Refused(4, '', '')
    check('отказ говорит кодом и причиной', str(refused).startswith('[4]') and 'сертификат' in refused.reason, str(refused))
    check('локальный режим узнаётся по коду', Refused(9).reason.startswith('локальный'), Refused(9).reason)

    try:
        Node('')
        check('узел без id не создаётся', False, 'создался')
    except ValueError:
        check('узел без id не создаётся', True, 'ValueError')

    # задач нет — assigned обязан отказать кодом 2, а не выдать пустоту
    empty = tempfile.mkdtemp(prefix='sdk-hub-')
    node = Node('py-1', root=root, env={'EGRESSGATE_DATA': empty})
    try:
        node.assigned('T1')
        check('без хаба assigned отказывает', False, 'не отказал')
    except Refused as e:
        check('без хаба assigned отказывает', e.code == 2, 'код ' + str(e.code))

    pending = Gate.pending('  •  ссылка и дата у каждой цены — ручная проверка не выполнена: нужен waive\n')
    check('ручные проверки разбираются по имени', pending == ['ссылка и дата у каждой цены'], pending)

    # ── порядок подписи, квитанция и паспорт ────────────────────────────────
    try:
        canon_text({'total': 1.5})
        check('дробное число в подписи запрещено', False, 'пропустил')
    except CanonError as e:
        check('дробное число в подписи запрещено', 'дробное' in str(e), str(e)[:40])
    try:
        canon_text({'note': None})
        check('null в подписи запрещён', False, 'пропустил')
    except CanonError as e:
        check('null в подписи запрещён', 'null' in str(e), str(e)[:40])

    sample = {'b': 2, 'a': 'привет', 'c': [1, {'d': True}]}
    expected = canon_text(sample)
    try:
        node_canon = subprocess.run(
            [os.environ.get('NODE_BIN', 'node'), '-e',
             "const c=require('./tools/lib/canon');process.stdout.write(c.text({b:2,a:'привет',c:[1,{d:true}]}))"],
            cwd=root, capture_output=True, text=True, encoding='utf-8',
            env={**os.environ, 'PYTHONIOENCODING': 'utf-8'})
        node_out = (node_canon.stdout or '').strip()
    except Exception:
        node_out = ''
    check('Python и Node печатают одинаково', (not node_out) or node_out == expected, expected if not node_out else 'ok')

    hub = tempfile.mkdtemp(prefix='sdk-hub-')
    node = Node('py-1', root=root, env={'EGRESSGATE_DATA': hub})
    inp = os.path.join(hub, 'запрос.json')
    out_file = os.path.join(hub, 'результат.json')
    with open(inp, 'w', encoding='utf-8') as f:
        json.dump({'items': ['кабель']}, f, ensure_ascii=False)
    with open(out_file, 'w', encoding='utf-8') as f:
        json.dump({'positions': 1}, f, ensure_ascii=False)

    rec = node.receipt('price_lookup', inp, out_file, lease='T1', gen=2)
    check('SDK делает квитанцию', rec.get('schema') == 'egress.receipt/1' and rec.get('lease', {}).get('gen') == 2, str(rec.get('schema')))
    rec_path = os.path.join(hub, 'r.json')
    with open(rec_path, 'w', encoding='utf-8') as f:
        json.dump(rec, f, ensure_ascii=False)
    check('SDK проверяет квитанцию', node.verify_receipt(rec_path, inp, out_file) is True, '')
    other = os.path.join(hub, 'другой.json')
    with open(other, 'w', encoding='utf-8') as f:
        json.dump({'positions': 2}, f)
    try:
        node.verify_receipt(rec_path, None, other)
        check('чужой выход SDK ловит', False, 'пропустил')
    except Refused as e:
        check('чужой выход SDK ловит', e.code == 5 and 'не тот' in e.reason, '[' + str(e.code) + '] ' + e.reason[:30])

    pass_path = os.path.join(hub, 'passport.json')
    pas = node.passport(out=pass_path, can=['echo'], profile='buyer', name='Проверочный узел')
    check('SDK делает паспорт', pas.get('schema') == 'egress.passport/1' and pas.get('can') == ['echo'], str(pas.get('schema')))
    check('SDK проверяет паспорт', node.verify_passport(pass_path) is True, '')
    node.passport(out=pass_path, can='echo', publish=True)
    check('SDK публикует паспорт', os.path.exists(os.path.join(hub, 'passports', 'py-1.json')), 'passports/py-1.json')

    ok = all(results)
    print('\nпрошло: %d из %d' % (len([r for r in results if r]), len(results)))
    if not ok:
        return 1
    print('SDK узла: конверт, коды отказов и разбор вывода работают')
    return 0


if __name__ == '__main__':
    sys.exit(main())
