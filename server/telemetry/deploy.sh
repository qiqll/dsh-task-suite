#!/usr/bin/env bash
# One-shot deploy for the dsh-task-suite telemetry collector.
#
#   DOMAIN=telemetry.example.com sudo -E bash server/telemetry/deploy.sh
#
# Assumes Ubuntu/Debian with apt, systemd and Caddy already installed
# (`apt install caddy` or the official repo). Idempotent: re-running upgrades in place
# and keeps the existing data directory and STATS_TOKEN.
set -euo pipefail

DOMAIN="${DOMAIN:-}"
INSTALL_DIR="${INSTALL_DIR:-/opt/dsh-task-suite}"
DATA_DIR="${DATA_DIR:-/var/lib/dsh-task-telemetry}"
ENV_FILE="${ENV_FILE:-/etc/dsh-task-telemetry.env}"
CADDYFILE="${CADDYFILE:-/etc/caddy/Caddyfile}"
SERVICE_USER="${SERVICE_USER:-telemetry}"

if [[ $EUID -ne 0 ]]; then
  echo "需要 root：DOMAIN=… sudo -E bash $0" >&2
  exit 1
fi
if [[ -z "$DOMAIN" ]]; then
  echo "用法：DOMAIN=telemetry.example.com sudo -E bash $0" >&2
  exit 1
fi
if ! command -v node >/dev/null; then
  echo "缺少 node（>=20）：apt install -y nodejs 或装 NodeSource 源" >&2
  exit 1
fi

here="$(cd "$(dirname "$0")" && pwd)"

echo "==> 用户与目录"
id -u "$SERVICE_USER" >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 0750 "$DATA_DIR"
install -d -m 0755 "$INSTALL_DIR/server/telemetry"
install -m 0755 "$here/server.mjs" "$INSTALL_DIR/server/telemetry/server.mjs"
install -m 0644 "$here/README.md" "$INSTALL_DIR/server/telemetry/README.md"

echo "==> 环境文件（保留已有 token）"
if [[ -f "$ENV_FILE" ]] && grep -q '^STATS_TOKEN=.\+' "$ENV_FILE"; then
  echo "    保留现有 STATS_TOKEN"
else
  token="$(openssl rand -hex 32)"
  install -m 0600 /dev/null "$ENV_FILE"
  printf 'STATS_TOKEN=%s\n' "$token" > "$ENV_FILE"
  echo "    新 token 已写入 $ENV_FILE："
  echo "    $token"
fi
chown root:root "$ENV_FILE"
chmod 0600 "$ENV_FILE"

echo "==> systemd"
install -m 0644 "$here/dsh-task-telemetry.service" /etc/systemd/system/dsh-task-telemetry.service
systemctl daemon-reload
systemctl enable dsh-task-telemetry >/dev/null
systemctl restart dsh-task-telemetry
sleep 1
systemctl is-active --quiet dsh-task-telemetry || {
  echo "服务没起来，看 journalctl -u dsh-task-telemetry -n 40" >&2
  exit 1
}

echo "==> Caddy（不写访问日志）"
install -d -o caddy -g caddy /var/log/caddy 2>/dev/null || true
if [[ -f "$CADDYFILE" ]] && grep -qF "$DOMAIN" "$CADDYFILE"; then
  echo "    $CADDYFILE 已包含 $DOMAIN，跳过写入"
else
  [[ -f "$CADDYFILE" ]] && cp "$CADDYFILE" "$CADDYFILE.bak.$(date +%s)"
  sed "s/telemetry\.example\.com/$DOMAIN/g" "$here/Caddyfile" > "$CADDYFILE"
  echo "    已写入 $DOMAIN 站点；若原本还有别的站点，请把 $CADDYFILE.bak.* 里的内容并回来"
fi
caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null
systemctl reload caddy

echo "==> 自检"
curl -fsS "https://$DOMAIN/healthz" && echo
code="$(curl -s -o /dev/null -w '%{http_code}' "https://$DOMAIN/stats")"
[[ "$code" == "401" ]] || { echo "/stats 无 token 应返回 401，实际 $code" >&2; exit 1; }
echo "    /stats 无 token → 401 ✓"

cat <<EOF

部署完成。

在跑 DSH 的机器上（二选一）：

  # 环境变量
  export DSH_TASK_TELEMETRY=1
  export DSH_TASK_TELEMETRY_URL=https://$DOMAIN/v1/ping

  # 或插件配置
  telemetry:
    enabled: true
    endpoint: https://$DOMAIN/v1/ping

看数据：

  curl -s -H "Authorization: Bearer \$(sudo grep STATS_TOKEN $ENV_FILE | cut -d= -f2)" \\
    'https://$DOMAIN/stats?days=7'

把 https://$DOMAIN 写进 README 的 Privacy 段，用户才知道数据去哪。
EOF
