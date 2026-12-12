# sdk/python/test_node.py — проверка самого SDK: конверт, отказы, разбор вывода.
#
#   python sdk/python/test_node.py
#
# Не трогает хаб: проверяет то, что SDK обязан делать сам, и то, что он честно
# отказывает, когда данных нет.
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from egressgate_node import CONTRACT_VERSION, Gate, Node, Refused, Result, project_root, sha256, utf8_stdout  # noqa: E402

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

    ok = all(results)
    print('\nпрошло: %d из %d' % (len([r for r in results if r]), len(results)))
    if not ok:
        return 1
    print('SDK узла: конверт, коды отказов и разбор вывода работают')
    return 0


if __name__ == '__main__':
    sys.exit(main())
