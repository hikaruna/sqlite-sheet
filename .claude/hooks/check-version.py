"""Stop フック：最後の返事に、末尾まで書いていない検証サーバーの版（dev-YYYYMMDD-HHMMSS）があれば差し戻す。

確認手順の初手の版の照合は、以降の確認が正しいコードに対するものだと保証する土台なので、
「dev-2026…」「dev-20261215-…」のような途中で切った書き方を機械的に止める。
"""
import json
import re
import sys

# Windows でも文字化けしないよう、入出力は UTF-8 で扱う
data = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.stdout.reconfigure(encoding="utf-8")

# 最後のアシスタントの返事の本文（新しい形式は last_assistant_message、無ければ会話の記録から）
text = data.get("last_assistant_message")
if not text:
    path = data.get("transcript_path")
    text = ""
    if path:
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                msg = rec.get("message") or {}
                if rec.get("type") != "assistant" or msg.get("role") != "assistant":
                    if rec.get("type") == "user" and not rec.get("toolUseResult") and not rec.get("isMeta"):
                        text = ""  # ユーザーの発言から後だけを見る
                    continue
                for part in msg.get("content") or []:
                    if isinstance(part, dict) and part.get("type") == "text":
                        text += part.get("text", "") + "\n"

# 「dev-」の直後が数字・省略記号などで始まる版の表記を拾い、完全な形でないものを探す
# （直後の ** や 。 は太字・句点なので省略とみなさない。省略の印は … .. 〜 ~ と続く数字）
bad = []
for m in re.finditer(r"dev-[0-9０-９YyＹ…\.\*X〜~]\S*", text):
    s = m.group(0)
    # 書式の説明（YYYYMMDD-HHMMSS をそのまま書いたもの）は版の表記ではないので通す
    if re.match(r"dev-YYYYMMDD-HHMMSS(?!…|\.\.|〜|~)", s):
        continue
    if not re.match(r"dev-\d{8}-\d{6}(?!\d|…|\.\.|〜|~)", s):
        bad.append(s)

if bad:
    print(json.dumps({
        "decision": "block",
        "reason": (
            "版の表記が末尾まで書かれていません：" + "、".join(bad[:3]) + "。"
            "確認手順の初手の版は、ユーザーが確認の対象が正しいかを照らし合わせる土台です。"
            "curl -sk <検証サーバーの URL>/js/version.js で APP_VERSION を取り、"
            "dev-YYYYMMDD-HHMMSS の形で最後の桁まで書いて、返事を書き直してください。"
            "「…」「以降」での省略は不可です。"
        ),
    }, ensure_ascii=False))
