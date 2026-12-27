"""Interactive local setup only. Does not contact providers or change the running App."""
import sys
from getpass import getpass
from pathlib import Path


def main():
    if not sys.stdin.isatty():
        raise SystemExit("请在本机交互式终端运行。")
    folder = Path(__file__).resolve().parents[1] / ".local"
    folder.mkdir(exist_ok=True)
    print("仅写入本机 .local 目录，明文保存，不联网。输入时隐藏，回车跳过已有或未开通的服务。")
    for name, label in (
        ("dashscope.key", "百炼北京 API Key"),
        ("onebound.key", "万邦 Key"),
        ("onebound.secret", "万邦 Secret"),
    ):
        path = folder / name
        if path.exists():
            print(label, "已存在，跳过")
            continue
        value = getpass(label + " > ").strip()
        if not value:
            continue
        if not value.isascii() or not value.isprintable() or " " in value:
            print("格式异常，未保存")
            continue
        with path.open("x", encoding="utf8") as f:
            f.write(value)
        print(label, "已保存")
    print("配置结束。尚未启用服务。")


if __name__ == "__main__":
    main()
