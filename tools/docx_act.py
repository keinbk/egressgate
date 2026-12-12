# Разбор docx-акта: таблица дефектов → позиции, выводы → работы и материалы.
#
#   python tools/docx_act.py "<акт.docx>"
#
# Печатает JSON: { ok, positions: [{no,name,qty,unit}], notes, text }
# Таблица акта: № | Наименование систем | Неисправный узел | Описание дефекта.
# Количество берётся из текста узла («ПДУ-Н601-53 3шт.»); нет количества — 1.
import json
import re
import sys

import docx

QTY_RE = re.compile(r'(\d+(?:[.,]\d+)?)\s*(шт|м|компл|комплект|уп|кг)\.?', re.IGNORECASE)
CLEAN_RE = re.compile(r'\s+')


def cell(row, i):
    try:
        return CLEAN_RE.sub(' ', row.cells[i].text).strip()
    except Exception:
        return ''


def parse(path):
    d = docx.Document(path)
    positions = []
    notes = []
    texts = [p.text.strip() for p in d.paragraphs if p.text.strip()]

    for t in d.tables:
        header = ' '.join(cell(t.rows[0], i) for i in range(len(t.rows[0].cells))).lower() if t.rows else ''
        if 'наименование систем' in header or 'неисправн' in header:
            for row in t.rows[1:]:
                no = cell(row, 0)
                name_cell = cell(row, 2) or cell(row, 1)
                if not name_cell:
                    continue
                m = QTY_RE.search(name_cell)
                qty = float(m.group(1).replace(',', '.')) if m else 1
                unit = m.group(2) if m else 'шт'
                name = QTY_RE.sub('', name_cell).strip(' .,;')
                positions.append({'no': int(no) if no.isdigit() else len(positions) + 1,
                                  'name': name, 'qty': qty, 'unit': unit})
        else:
            flat = ' '.join(' '.join(cell(r, i) for i in range(len(r.cells))) for r in t.rows).strip()
            if flat.lower().startswith('выводы') or 'требуется' in flat.lower():
                notes.append(flat)

    # что требуется по выводам: «замена датчиков ПДУ-Н601-53 в кол-ве 3шт.,
    # замена кабелей 30м., гофра D16 6м., монтаж» → отдельные строки с количеством
    items = []
    for note in notes:
        body = re.sub(r'^.*?дефектов:\s*', '', note, flags=re.IGNORECASE)
        for chunk in re.split(r',\s*', body):
            piece = chunk.strip(' .;')
            if len(piece) < 3:
                continue
            m = QTY_RE.search(piece)
            qty = float(m.group(1).replace(',', '.')) if m else 0
            unit = m.group(2) if m else ''
            name = QTY_RE.sub('', piece).strip(' .,;')
            name = re.sub(r'^(требуется|выполнить|необходима|необходимо|замена)\s+', '', name, flags=re.IGNORECASE)
            name = re.sub(r'\s+(в|со)\s+кол-ве.*$', '', name, flags=re.IGNORECASE)
            if len(name) < 3:
                continue
            items.append({'name': name, 'qty': qty, 'unit': unit})

    text = '\n'.join(texts + [' '.join(r.cells[i].text.strip() for i in range(len(r.cells))) for t in d.tables for r in t.rows])
    return {'ok': bool(positions or items), 'positions': positions, 'items': items, 'notes': notes, 'text': text}


if __name__ == '__main__':
    if len(sys.argv) < 2:
        print(json.dumps({'ok': False, 'why': 'нужен путь к docx'}, ensure_ascii=True))
        sys.exit(2)
    try:
        print(json.dumps(parse(sys.argv[1]), ensure_ascii=True))
    except Exception as e:
        print(json.dumps({'ok': False, 'why': 'не удалось разобрать docx: %s' % str(e)[:120]}, ensure_ascii=True))
        sys.exit(3)
