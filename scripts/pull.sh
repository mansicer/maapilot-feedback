#!/bin/sh
# 把一份反馈取回本地看：scripts/pull.sh <编号>，或 scripts/pull.sh --list [YYYY-MM-DD]
# 要两个环境变量：FEEDBACK_URL（如 https://<域名>/feedback）和 FEEDBACK_ADMIN_TOKEN。都不写在仓库里。
set -eu
: "${FEEDBACK_URL:?先设 FEEDBACK_URL}"
: "${FEEDBACK_ADMIN_TOKEN:?先设 FEEDBACK_ADMIN_TOKEN}"
if [ "${1:-}" = "--list" ]; then
  curl -fsS -H "Authorization: Bearer $FEEDBACK_ADMIN_TOKEN" "$FEEDBACK_URL${2:+?day=$2}"
  echo
  exit 0
fi
id="${1:?用法：scripts/pull.sh <编号> | --list [日期]}"
# 每次取回都在新目录中操作。不覆盖旧文件；旧服务保存的包也按普通文件逐一校验。
printf '%s\n' "$id" | grep -Eq '^fb-[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$' || { echo "编号格式不对" >&2; exit 2; }
mkdir -p downloads
dest=$(mktemp -d "downloads/$id.XXXXXX")
trap 'rm -rf "$dest"' 0
curl -fsS -H "Authorization: Bearer $FEEDBACK_ADMIN_TOKEN" -o "$dest/bundle.zip" "$FEEDBACK_URL/$id"
python3 "$(dirname "$0")/extract.py" "$dest"
trap - 0
echo "$dest"
