"""Адаптер для LlamaIndex (Python).

    from integrations.llamaindex.egressgate import certify, gate, as_llamaindex_tools

    tools = as_llamaindex_tools()              # список dict под FunctionTool.from_defaults
    cert = certify("out/estimate.xlsx")        # {"ok": True, "id": "f1", ...}
    release = gate(cert["id"])                 # {"ok": True, "allowed": True, ...}

Как подключить в LlamaIndex:

    from llama_index.core.tools import FunctionTool
    from integrations.llamaindex.egressgate import as_llamaindex_tools

    tools = [FunctionTool.from_defaults(**spec) for spec in as_llamaindex_tools()]
    agent = ReActAgent.from_tools(tools, llm=llm, verbose=True)

Как проверить ответ перед выдачей человеку:

    from integrations.llamaindex.egressgate import certify_file_and_gate

    ok, detail = certify_file_and_gate("out/estimate.xlsx", task="смета для клиента")
    if not ok:
        raise RuntimeError("не выпускаем: " + detail)

Зависимостей нет: адаптер вызывает CLI EgressGate через subprocess.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
NODE = os.environ.get("NODE_BIN", "node")


def _run(args: list[str]) -> tuple[int, str]:
    try:
        p = subprocess.run(
            [NODE, *args],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
        )
        return p.returncode, ((p.stdout or "") + (p.stderr or "")).strip()
    except FileNotFoundError:
        return 127, "node не найден — адаптер запускает CLI EgressGate"
    except subprocess.TimeoutExpired:
        return 124, "таймаут"


def certify(file: str, task: str | None = None) -> dict:
    """Проверить файл и получить подписанный сертификат."""
    abs_path = str(Path(file).resolve())
    code, out = _run(["tools/firewall.js", "open", task or Path(abs_path).name])
    m = re.search(r"соединение (\w+) открыто", out)
    if code != 0 or not m:
        return {"ok": False, "error": out[:300]}
    flow = m.group(1)
    code, out = _run(["tools/firewall.js", "certify", flow, abs_path])
    return {
        "ok": code == 0,
        "id": flow,
        "verdict": "пройдено" if code == 0 else "не пройдено",
        "detail": out.splitlines()[0] if out else "",
    }


def gate(cert_id: str) -> dict:
    """Выпустить артефакт по сертификату."""
    code, out = _run(["tools/firewall.js", "send", cert_id])
    if code == 1:
        code = 4
    return {
        "ok": code == 0,
        "allowed": code == 0,
        "code": code,
        "reason": out.splitlines()[0] if out else "",
    }


def seal(file: str, to: str, sender: str | None = None) -> dict:
    """Запечатать файл под получателя."""
    abs_path = str(Path(file).resolve())
    args = ["tools/seal.js", "seal", abs_path, "--to", to]
    if sender:
        args += ["--from", sender]
    code, out = _run(args)
    return {
        "ok": code == 0,
        "envelope": abs_path + ".sealed",
        "detail": out.splitlines()[0] if out else "",
    }


def certify_file_and_gate(file: str, task: str | None = None) -> tuple[bool, str]:
    """Сертифицировать и сразу выпустить. Возвращает (можно ли, пояснение)."""
    cert = certify(file, task)
    if not cert.get("ok"):
        return False, cert.get("detail") or cert.get("error", "сертификат не выдан")
    rel = gate(cert["id"])
    return bool(rel.get("ok")), rel.get("reason", "")


def _certify_tool(file: str) -> str:
    return json.dumps(certify(file), ensure_ascii=False)


def _gate_tool(cert_id: str) -> str:
    return json.dumps(gate(cert_id), ensure_ascii=False)


def _seal_tool(file: str, to: str) -> str:
    return json.dumps(seal(file, to), ensure_ascii=False)


def as_llamaindex_tools() -> list[dict]:
    """Описания под FunctionTool.from_defaults(**spec)."""
    return [
        {
            "name": "egress_certify",
            "description": (
                "Проверить файл и получить подписанный сертификат. "
                "Без сертификата файл нельзя выпустить наружу."
            ),
            "fn": _certify_tool,
        },
        {
            "name": "egress_gate",
            "description": (
                "Выпустить артефакт по сертификату. Отказ с причиной, если "
                "сертификата нет, он просрочен, файл изменился или подпись не сходится."
            ),
            "fn": _gate_tool,
        },
        {
            "name": "egress_seal",
            "description": "Запечатать файл под получателя: шифрование и подпись.",
            "fn": _seal_tool,
        },
    ]


if __name__ == "__main__":
    # консоль Windows бывает в cp1251 — вывод с эмодзи из CLI иначе падает
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    if len(sys.argv) < 2:
        print("использование: python integrations/llamaindex/egressgate.py <файл>")
        raise SystemExit(2)
    result = certify(sys.argv[1])
    print(json.dumps(result, ensure_ascii=False, indent=1))
    if result.get("ok"):
        print(json.dumps(gate(result["id"]), ensure_ascii=False, indent=1))
