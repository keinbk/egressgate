# PDF-акт для песочницы: собрать образец и достать из него текст.
#
#   python tools/pdf_act.py make "<файл.pdf>"    собрать акт с текстовым слоем
#   python tools/pdf_act.py text "<файл.pdf>"    напечатать текст из PDF
#
# Зачем: настоящие акты приходят письмом в PDF. В рабочем контуре PDF уходит на
# разбор на ASUS (OCR + разборка), здесь тот же контракт проверяется локально:
# из PDF достаётся текст, из текста — позиции (tools/act_parse.js).
#
# Шрифт берётся системный (Cyrillic в PDF без встроенного шрифта не сесть):
# C:\Windows\Fonts\arial.ttf, иначе LiberationSans из репозитория или DejaVu.

import io
import os
import sys

try:
    import fitz  # PyMuPDF
except Exception as e:  # pragma: no cover
    print("нет PyMuPDF (fitz): " + str(e), file=sys.stderr)
    sys.exit(3)

FONT_CANDIDATES = [
    os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts", "arial.ttf"),
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
]

ACT_TEXT = [
    "Акт дефектации № 41",
    "Объект: узел связи (учебный пример песочницы EgressGate)",
    "",
    "Выявлено:",
    "1. Вентилятор охлаждения 220 В не вращается — 2 шт.",
    "2. Кабель ВВГнг-LS 3х2,5 повреждён — 40 м.",
    "3. Автоматический выключатель C16 неисправен — 1 шт.",
    "",
    "Требуется: демонтаж и монтаж, прокладка кабеля, ПНР.",
    "Регион в акте не указан.",
]


def make(path):
    doc = fitz.open()
    page = doc.new_page(width=595, height=842)  # A4
    y = 72
    font = None
    for candidate in FONT_CANDIDATES:
        if os.path.exists(candidate):
            page.insert_font(fontname="act", fontfile=candidate)
            font = "act"
            break
    for line in ACT_TEXT:
        page.insert_text((72, y), line, fontsize=12, fontname=font or "helv")
        y += 20
    doc.save(path)
    doc.close()
    print("акт собран: " + path + " · строк " + str(len(ACT_TEXT)))


def text(path):
    doc = fitz.open(path)
    out = []
    for page in doc:
        out.append(page.get_text("text"))
    doc.close()
    print("\n".join(out).strip())


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("нужно: pdf_act.py make|text <файл>", file=sys.stderr)
        sys.exit(2)
    cmd, target = sys.argv[1], sys.argv[2]
    if cmd == "make":
        make(target)
    elif cmd == "text":
        text(target)
    else:
        print("команды: make | text", file=sys.stderr)
        sys.exit(2)
