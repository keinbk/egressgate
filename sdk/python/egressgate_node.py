# sdk/python/egressgate_node.py — узел EgressGate: тонкая обёртка над CLI.
#
#   python price_node.py ...            пример узла: examples/node-python/
#
# Зачем: протокол шлюза — это CLI (task_lease, share, dispatch, firewall). SDK не
# прячет его, а делает одинаковым: один способ зарегистрироваться, взять аренду,
# забрать файл, вернуть результат и получить отказ с кодом вместо «что-то пошло не так».
#
# Зависимостей нет: только стандартная библиотека. Совместимо с Python 3.8+.
#
#   from egressgate_node import Node, Box, Gate, Result, Refused
#
#   node = Node('py-prices-1')            # корень проекта находится сам
#   work = node.assigned('T1')            # {'gen': 1, 'owner': 'py-prices-1', ...}
#   box = Box('buyer', worker=node.id)
#   taken = box.take()
#   result = Result(node.id, 'price_lookup', task='T1', gen=work['gen'])
#   result.attach_input(taken['path'])
#   result.set('positions', [...])
#   box.done(taken['id'], to='est', name='result.json', result=result.write('out.json'))
#   # аренду НЕ закрываем: происхождение доказывается живой арендой,
#   # закрывает её релиз после выпуска (node.close('T1', work['gen']))
import hashlib
import json
import os
import re
import subprocess

CONTRACT_VERSION = 1

# порядок подписи: тот же, что в tools/lib/canon.js
_KEY = re.compile(r'^[a-z0-9_.]+$')


class CanonError(ValueError):
    """Значение не годится для подписи: дробное, null или ключ не по правилам."""


def _check_canon(value, where=''):
    if isinstance(value, bool):
        return
    if isinstance(value, str):
        return
    if isinstance(value, int):
        return
    if value is None:
        raise CanonError('null в подписи: ' + (where or '?'))
    if isinstance(value, float):
        raise CanonError('дробное число в подписи: ' + (where or '?') + '=' + repr(value))
    if isinstance(value, (list, tuple)):
        for i, v in enumerate(value):
            _check_canon(v, '%s[%d]' % (where, i))
        return
    if isinstance(value, dict):
        for k, v in value.items():
            if not isinstance(k, str) or not _KEY.match(k):
                raise CanonError('ключ не по нашим правилам: ' + str(k))
            _check_canon(v, (where + '.' + k) if where else k)
        return
    raise CanonError('нечего подписывать: ' + (where or '?') + ' (' + type(value).__name__ + ')')


def canon_text(value):
    """Канонический вид для подписи: ключи латиницей, сортировка, без пробелов."""
    _check_canon(value)
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), sort_keys=True)

REFUSALS = {
    2: 'нет задачи, нет файла или нет получателя',
    3: 'происхождение не подтверждается: узел, аренда или вход',
    4: 'нет сертификата — выпуск закрыт',
    5: 'сертификат просрочен или файл подменили после проверки',
    6: 'подпись сертификата не сходится',
    7: 'нужно подтверждение владельца',
    8: 'запрещено навсегда',
    9: 'локальный режим: нет связи с сервисом управления',
    10: 'нет подписи сметчика',
}


class Refused(Exception):
    """Отказ шлюза или узла: код, причина и полный вывод инструмента."""

    def __init__(self, code, reason='', out=''):
        self.code = int(code or 1)
        self.reason = reason or REFUSALS.get(self.code, 'отказ')
        self.out = out or ''
        super().__init__('[' + str(self.code) + '] ' + self.reason)


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def utf8_stdout():
    """Windows-консоль по умолчанию cp1251: вывод с «✓» или «→» падает.
    Вызвать один раз в начале программы узла (или задать PYTHONIOENCODING=utf-8)."""
    import sys
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, 'reconfigure'):
            try:
                stream.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass


def project_root():
    # <root>/sdk/python/egressgate_node.py → <root>
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _reason_from(out):
    for line in str(out or '').splitlines():
        line = line.strip()
        if line.startswith('❌'):
            return line.lstrip('❌ ').strip()
    lines = [x.strip() for x in str(out or '').splitlines() if x.strip()]
    return lines[-1] if lines else ''


class Tools:
    """Вызов CLI шлюза. Единственное место, где SDK знает про файлы инструментов."""

    def __init__(self, root=None, node='node', env=None):
        self.root = root or project_root()
        self.node = node
        self.env = dict(env or {})

    def environ(self):
        e = dict(os.environ)
        e.update(self.env)
        return e

    def run(self, tool, *args, timeout=120000):
        cmd = [self.node, os.path.join(self.root, 'tools', tool)] + [str(a) for a in args]
        p = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8',
                           errors='replace', timeout=timeout, env=self.environ())
        return p.returncode, ((p.stdout or '') + (p.stderr or '')).strip()

    def json_line(self, tool, *args):
        _, out = self.run(tool, *args)
        for line in reversed([x for x in out.splitlines() if x.strip()]):
            try:
                return json.loads(line)
            except Exception:
                continue
        return None

    def must(self, tool, *args):
        code, out = self.run(tool, *args)
        if code != 0:
            raise Refused(code, _reason_from(out), out)
        return out

    def data_dir(self, root=None):
        d = self.env.get('EGRESSGATE_DATA') or os.environ.get('EGRESSGATE_DATA')
        return d or os.path.join(root or self.root, 'data')

    def certs_dir(self):
        c = self.env.get('EGRESSGATE_CERTS') or os.environ.get('EGRESSGATE_CERTS')
        return c or os.path.join(self.root, 'certs')


class Node:
    """Кто я и какую задачу держу."""

    def __init__(self, worker_id, root=None, node='node', env=None):
        if not worker_id:
            raise ValueError('нужен id узла')
        self.id = str(worker_id)
        self.tools = Tools(root, node, env)

    def register(self, profile, capabilities):
        caps = capabilities if isinstance(capabilities, str) else ','.join(capabilities)
        return self.tools.must('dispatch.js', 'worker', 'add', '--id', self.id,
                               '--profile', profile, '--capabilities', caps)

    def heartbeat(self):
        return self.tools.must('dispatch.js', 'worker', 'heartbeat', '--id', self.id)

    def workers(self):
        p = os.path.join(self.tools.data_dir(), 'workers.json')
        try:
            with open(p, encoding='utf-8') as f:
                d = json.load(f)
        except Exception:
            return []
        return d if isinstance(d, list) else (d.get('workers') or [])

    def assigned(self, task_id):
        """Что диспетчер выдал мне: поколение аренды и её срок. Проверяет владельца."""
        p = os.path.join(self.tools.data_dir(), 'tasks.json')
        try:
            with open(p, encoding='utf-8') as f:
                d = json.load(f)
        except Exception:
            raise Refused(2, 'нет файла задач: ' + p)
        rows = d if isinstance(d, list) else (d.get('tasks') or [])
        task = next((t for t in rows if t.get('task_id') == task_id), None)
        if not task:
            raise Refused(2, 'нет задачи ' + str(task_id))
        if task.get('status') != 'claimed':
            raise Refused(3, 'задача «' + str(task_id) + '» не в аренде (' + str(task.get('status')) + ')')
        if task.get('lease_owner') != self.id:
            raise Refused(3, 'задача «' + str(task_id) + '» у «' + str(task.get('lease_owner')) + '», а не у «' + self.id + '»')
        return {
            'task_id': task.get('task_id'),
            'gen': int(task.get('lease_gen') or 0),
            'owner': task.get('lease_owner'),
            'expires': task.get('lease_expires_at'),
            'profile': task.get('profile_id'),
            'capabilities': task.get('required_capabilities') or [],
        }

    def claim(self, task_id, lease_ms=None):
        args = ['claim', task_id, '--owner', self.id]
        if lease_ms:
            args += ['--lease-ms', lease_ms]
        out = self.tools.must('task_lease.js', *args)
        work = self.assigned(task_id)
        work['out'] = out
        return work

    def close(self, task_id, gen):
        """Закрыть аренду. Только когда результат НЕ уходит через шлюз:
        для выпуска аренда должна остаться живой до сертификации."""
        return self.tools.must('task_lease.js', 'done', task_id, '--owner', self.id, '--gen', str(gen))

    # ── квитанция и паспорт: подпись делает один инструмент, SDK не дублирует криптографию ──

    def receipt(self, work, input_path=None, output_path=None, lease=None, gen=0,
                outcome='готово', failure='', out=None):
        """Собрать квитанцию работы (egress.receipt/1). Возвращает словарь подписанной квитанции."""
        args = ['make', '--node', self.id, '--work', work]
        if input_path:
            args += ['--input', input_path]
        if output_path:
            args += ['--output', output_path]
        if lease:
            args += ['--lease', lease, '--gen', str(int(gen or 0))]
        if outcome and outcome != 'готово':
            args += ['--outcome', outcome]
        if failure:
            args += ['--failure', failure]
        if out:
            self.tools.must('receipt.js', *(args + ['--out', out]))
            with open(out, encoding='utf-8') as f:
                return json.load(f)
        return json.loads(self.tools.must('receipt.js', *args))

    def verify_receipt(self, path, input_path=None, output_path=None):
        """Проверить квитанцию (и при желании — что вход и выход те самые)."""
        args = ['verify', path]
        if input_path:
            args += ['--input', input_path]
        if output_path:
            args += ['--output', output_path]
        code, out = self.tools.run('receipt.js', *args)
        if code != 0:
            raise Refused(5, _reason_from(out), out)
        return True

    def passport(self, out=None, publish=False, **fields):
        """Собрать паспорт узла (egress.passport/1); publish кладёт в data/passports."""
        args = ['make', '--node', self.id]
        for name in ('name', 'profile', 'can', 'input', 'output', 'hub'):
            value = fields.get(name)
            if not value:
                continue
            args += ['--' + name, value if isinstance(value, str) else ','.join(str(x) for x in value)]
        if out:
            self.tools.must('passport.js', *(args + ['--out', out]))
            with open(out, encoding='utf-8') as f:
                pass_data = json.load(f)
        else:
            pass_data = json.loads(self.tools.must('passport.js', *args))
        if publish:
            if not out:
                raise ValueError('для publish нужен out: паспорт должен быть файлом')
            self.tools.must('passport.js', 'publish', out)
        return pass_data

    def verify_passport(self, path):
        code, out = self.tools.run('passport.js', 'verify', path)
        if code != 0:
            raise Refused(5, _reason_from(out), out)
        return True


class Box:
    """Файловый обмен: ящик узла и ящик заказчика."""

    def __init__(self, box, root=None, worker=None, node='node', env=None):
        self.box = str(box)
        self.worker = worker
        self.tools = Tools(root, node, env)

    def take(self, worker=None):
        w = worker or self.worker
        if not w:
            raise ValueError('нужен worker: Box(..., worker=...) или take(worker=...)')
        taken = self.tools.json_line('share.js', 'take', '--box', self.box, '--worker', w)
        if not taken or not taken.get('path'):
            return None
        return taken

    def put(self, to, file, kind='file', frm='owner', name=None):
        args = ['put', '--to', to, '--kind', kind, '--file', file, '--from', frm]
        if name:
            args += ['--name', name]
        return self.tools.must('share.js', *args)

    def done(self, file_id, to, result, name=None):
        args = ['done', str(file_id), '--to', to, '--result', result]
        if name:
            args += ['--name', name]
        return self.tools.must('share.js', *args)

    def fail(self, file_id, why):
        return self.tools.must('share.js', 'fail', str(file_id), '--why', str(why)[:200])


class Gate:
    """Сторона релиза. Узел обычно её не зовёт: выпускает не тот, кто произвёл."""

    def __init__(self, root=None, node='node', env=None):
        self.tools = Tools(root, node, env)

    def open(self, task):
        out = self.tools.must('firewall.js', 'open', task)
        flow = None
        for token in out.replace('\n', ' ').split():
            if token.startswith('f') and token[1:].isdigit():
                flow = token
                break
        if not flow:
            first = out.splitlines()[0] if out else 'поток не открыт'
            raise Refused(2, 'поток не открыт: ' + first, out)
        return flow

    def certify(self, flow, file, producer=None, lease=None, gen=None, input_file=None, context=None):
        args = ['certify', flow, file]
        if context:
            args += ['--context', context]
        if producer:
            args += ['--producer', producer]
        if lease:
            args += ['--lease', lease]
        if gen not in (None, ''):
            args += ['--gen', str(gen)]
        if input_file:
            args += ['--input', input_file]
        code, out = self.tools.run('firewall.js', *args)
        if code != 0:
            raise Refused(code, _reason_from(out), out)
        return self.certificate(flow), out

    def certificate(self, flow):
        p = os.path.join(self.tools.certs_dir(), flow + '.json')
        with open(p, encoding='utf-8') as f:
            return json.load(f)

    def send(self, flow):
        code, out = self.tools.run('firewall.js', 'send', flow)
        if code != 0:
            raise Refused(code, _reason_from(out), out)
        return out

    @staticmethod
    def pending(out):
        """Ручные проверки, которые ещё не закрыты: их снимает владелец подписью."""
        names = []
        for line in str(out or '').splitlines():
            line = line.strip()
            if not line.startswith('•') or 'ручная проверка' not in line:
                continue
            name = line.lstrip('•').split('—')[0].strip()
            if name:
                names.append(name)
        return names


class Result:
    """Конверт результата по контракту узла (версия 1)."""

    def __init__(self, node, kind, task='', gen=''):
        self.data = {
            'node_contract': CONTRACT_VERSION,
            'ok': True,
            'kind': str(kind),
            'node': str(node),
            'task': '' if task is None else str(task),
            'gen': '' if gen is None else str(gen),
            'input': None,
            'missing': [],
        }

    def attach_input(self, path):
        self.data['input'] = {'file': os.path.basename(path), 'sha256': sha256(path)}
        return self

    def set(self, key, value):
        self.data[key] = value
        return self

    def miss(self, name, why='в источнике нет — не выдумываю', qty=None):
        row = {'name': str(name), 'why': str(why)}
        if qty is not None:
            row['qty'] = qty
        self.data['missing'].append(row)
        return self

    def fail(self, why):
        self.data['ok'] = False
        self.data['why'] = str(why)
        return self

    def write(self, path):
        folder = os.path.dirname(os.path.abspath(path))
        if folder:
            os.makedirs(folder, exist_ok=True)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(self.data, f, ensure_ascii=False, indent=1)
        return path
