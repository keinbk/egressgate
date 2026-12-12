# Собрать PDF из docx-акта с сохранением текста (для прогона через шару).
#   python tools/docx_act_pdf.py "<акт.docx>" "<выход.pdf>"
import sys
import docx
import fitz


def main():
    src, dst = sys.argv[1], sys.argv[2]
    d = docx.Document(src)
    lines = []
    for p in d.paragraphs:
        t = p.text.strip()
        if t:
            lines.append(t)
    for t in d.tables:
        for row in t.rows:
            cells = [c.text.strip().replace('\n', ' ') for c in row.cells]
            cells = [c for c in cells if c]
            if cells:
                lines.append(' | '.join(cells))
    body = '\n'.join(lines)
    doc = fitz.open()
    font = None
    page = doc.new_page()
    for name in ['arial', 'dejavusans', 'liberationsans', 'helv']:
        try:
            font = fitz.Font(name)
            break
        except Exception:
            continue
    y = 60
    for line in body.split('\n'):
        if y > 780:
            page = doc.new_page()
            y = 60
        page.insert_text((40, y), line[:110], fontsize=9, fontname='helv', fontfile=None)
        y += 14
    doc.save(dst)
    doc.close()
    print('строк: %d' % len(body.split('\n')))


if __name__ == '__main__':
    main()
