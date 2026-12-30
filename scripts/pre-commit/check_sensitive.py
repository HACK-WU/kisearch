#!/usr/bin/env python3
"""检测暂存文件中的 API Key / Token（detect-private-key 只查 PEM 私钥）。"""

import re
import sys
from pathlib import Path

PATTERNS = [
    (r"(?<![a-zA-Z0-9_-])sk-[a-zA-Z0-9_-]{32,}", "API Key (sk-...)"),
    (r"Bearer[ \t]+[a-zA-Z0-9\-_\.]{20,}", "Bearer Token"),
    (r"(?:api[_-]?key|apiKey|api_secret)[ \t]*[:=][ \t]*[\"']?([a-zA-Z0-9\-_]{20,})[\"']?", "明文 API Key 赋值"),
    (r"eyJ[a-zA-Z0-9\-_]{20,}\.[a-zA-Z0-9\-_]{10,}\.[a-zA-Z0-9\-_]{10,}", "JWT Token"),
]

SAFE_SUBSTRINGS = ("{{", "your-", "your_", "example", "placeholder", "sk-test-", "dummy")
KNOWN_FAKE_KEYS = {
    "sk-unit-test-should-not-leak",
    "sk-should-never-come-back",
    "sk-secret-should-not-leak",
}


def extract_value(match: re.Match) -> str:
    for g in match.groups():
        if g is not None:
            return g
    return match.group(0)


def check_file(filepath: str) -> list[str]:
    raw = Path(filepath).read_bytes()
    if b"\x00" in raw[:1024]:
        return []
    content = raw.decode("utf-8", errors="ignore")

    hits: list[str] = []
    for pattern, desc in PATTERNS:
        for m in re.finditer(pattern, content, re.IGNORECASE):
            value = extract_value(m)
            if value in KNOWN_FAKE_KEYS:
                continue
            lowered = value.lower()
            if any(s in lowered for s in SAFE_SUBSTRINGS):
                continue
            line_no = content[: m.start()].count("\n") + 1
            hits.append(f"  {filepath}:{line_no}  {desc}: {value[:24]}...（已截断）")
    return hits


def main() -> int:
    files = sys.argv[1:]
    if not files:
        return 0
    violations: list[str] = []
    errors: list[str] = []
    for f in files:
        try:
            violations.extend(check_file(f))
        except OSError as exc:
            errors.append(f"  {f}: 读取失败（{exc.strerror or exc}）")

    if errors:
        print("❌ 密钥检查读取文件失败，禁止静默放行：", file=sys.stderr)
        print("\n".join(errors), file=sys.stderr)
        return 2
    if violations:
        print("❌ 检测到疑似密钥 / Token，禁止提交（如为误报请使用占位符或 git commit --no-verify）：")
        print("\n".join(violations))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
