# OCR акта: скан → текст и строки таблицы по колонкам.
#
#   python tools/ocr_act.py "<акт.pdf|*.jpg>" [--tsv]
#
# Печатает JSON: { ok, source, text, rows: [[колонки]], positions: [...] }
# Для PDF без текстового слоя (или картинки) страница рендерится и распознаётся
# tesseract (rus+eng). Таблица собирается по координатам слов: колонки определяются
# по заголовку («№ п/п», «Наименование», «Неисправный узел», «Описание»).
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

QTY_RE = re.compile(r'(\d+(?:[.,]\d+)?)\s*(шт|м|компл|уп|кг)\.?', re.IGNORECASE)


def tesseract_bin():
    for name in ('tesseract', r'C:\Program Files\Tesseract-OCR\tesseract.exe'):
        p = shutil.which(name) or (name if os.path.exists(name) else None)
        if p:
            return p
    return None


def render_pages(path, dpi=300):
    import fitz
    out = []
    if path.lower().endswith(('.jpg', '.jpeg', '.png')):
        return [path]
    doc = fitz.open(path)
    for i, page in enumerate(doc):
        pix = page.get_pixmap(dpi=dpi)
        tmp = os.path.join(tempfile.gettempdir(), 'ocr-act-%d-%d.png' % (os.getpid(), i))
        pix.save(tmp)
        out.append(tmp)
    doc.close()
    return out


def ocr_tsv(image, tess):
    """Возвращает строки: [{line, words:[{x0,x1,text}]}] по координатам."""
    out = subprocess.run([tess, image, 'stdout', '-l', 'rus+eng', '--psm', '6', 'tsv'],
                         capture_output=True, text=True, encoding='utf-8', errors='ignore')
    lines = {}
    for row in (out.stdout or '').splitlines()[1:]:
        cols = row.split('\t')
        if len(cols) < 12:
            continue
        try:
            block, par, line = int(cols[2]), int(cols[3]), int(cols[4])
            left, top = int(cols[6]), int(cols[7])
            word = cols[11].strip()
        except (ValueError, IndexError):
            continue
        try:
            conf = float(cols[10])
        except ValueError:
            conf = 0.0
        if not word or conf < 30:  # мусор по уверенности
            continue
        key = (block, par, line)
        lines.setdefault(key, []).append({'x': left, 'y': top, 'text': word})
    return [{'line': k, 'words': sorted(v, key=lambda w: w['x'])} for k, v in sorted(lines.items())]


def text_of(rows):
    return '\n'.join(' '.join(w['text'] for w in r['words']) for r in rows)


def find_columns(rows):
    """Колонки по заголовку: слова заголовка группируем в кластеры по x."""
    header = []
    for r in rows:
        joined = ' '.join(w['text'].lower() for w in r['words'])
        if 'наимен' in joined and ('неисправ' in joined or 'дефект' in joined):
            header = [w['x'] for w in r['words']]
            break
    if not header:
        return []
    xs = sorted(header)
    clusters = [[xs[0]]]
    for x in xs[1:]:
        if x - clusters[-1][-1] > 60:   # разрыв между колонками
            clusters.append([x])
        else:
            clusters[-1].append(x)
    return [sum(c) / len(c) for c in clusters]


def split_cells(row, cols):
    """Раскладываем слова строки по колонкам (по левому краю ближайшего заголовка)."""
    if not cols:
        return [' '.join(w['text'] for w in row['words'])]
    cells = [[] for _ in range(len(cols))]
    for w in row['words']:
        idx = min(range(len(cols)), key=lambda i: abs(cols[i] - w['x']))
        cells[idx].append(w['text'])
    return [' '.join(c) for c in cells]


def parse_positions(rows, cols):
    out = []
    for row in rows:
        cells = split_cells(row, cols)
        joined = ' | '.join(c for c in cells if c).strip()
        if not re.match(r'^\s*\d+', joined):
            continue
        m = QTY_RE.search(joined)
        qty = float(m.group(1).replace(',', '.')) if m else 1
        unit = m.group(2) if m else 'шт'
        # имя узла — вторая-третья колонка, без количества
        name = ''
        for c in cells[1:3]:
            if c and not re.fullmatch(r'\d+', c):
                name = QTY_RE.sub('', c).strip(' .,;|')
                break
        if not name:
            continue
        out.append({'no': len(out) + 1, 'name': name[:120], 'qty': qty, 'unit': unit})
    return out


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else ''
    if not path or not os.path.exists(path):
        print(json.dumps({'ok': False, 'why': 'нужен файл'}, ensure_ascii=True))
        return 2
    tess = tesseract_bin()
    if not tess:
        print(json.dumps({'ok': False, 'why': 'tesseract не установлен'}, ensure_ascii=True))
        return 3
    try:
        images = render_pages(path)
    except Exception as e:
        print(json.dumps({'ok': False, 'why': 'не отрендерилось: %s' % str(e)[:100]}, ensure_ascii=True))
        return 3
    all_rows = []
    for img in images:
        try:
            all_rows.extend(ocr_tsv(img, tess))
        except Exception as e:
            print(json.dumps({'ok': False, 'why': 'ocr не удался: %s' % str(e)[:100]}, ensure_ascii=True))
            return 3
    cols = find_columns(all_rows)
    positions = parse_positions(all_rows, cols)
    result = {'ok': True, 'source': 'ocr', 'text': text_of(all_rows), 'rows': len(all_rows),
              'columns': len(cols), 'positions': positions}
    print(json.dumps(result, ensure_ascii=True))
    return 0


if __name__ == '__main__':
    sys.exit(main())
