#!/usr/bin/env bash
# 成长星球的 systemd 服务管理。所有操作都走这个脚本，需要 root 的地方脚本自己调 sudo。
#
# 用法（用普通账号执行，不要自己加 sudo）：
#   bash scripts/service.sh install     # 安装并在后台启动（默认）
#   bash scripts/service.sh start       # 启动
#   bash scripts/service.sh stop        # 停止
#   bash scripts/service.sh restart     # 重启（拉了新代码、重新构建后用）
#   bash scripts/service.sh status      # 看运行状态
#   bash scripts/service.sh logs        # 实时日志（Ctrl+C 退出）
#   bash scripts/service.sh uninstall   # 停止并删除服务（数据不动）
#
# install 可用环境变量：HOST（默认 0.0.0.0）、PORT（默认 8787）、MEMORY_MAX（默认 1500M）
set -euo pipefail

NAME=growth-planet
UNIT=/etc/systemd/system/$NAME.service
root=$(cd "$(dirname "$0")/.." && pwd)
action=${1:-install}

usage() {
  echo "用法：bash scripts/service.sh [install|start|stop|restart|status|logs|uninstall]" >&2
  exit 1
}

require_unit() {
  if [ ! -f "$UNIT" ]; then
    echo "还没安装服务，先执行：bash scripts/service.sh install" >&2
    exit 1
  fi
}

case "$action" in
  start|stop|restart)
    require_unit
    sudo systemctl "$action" "$NAME"
    sleep 2
    systemctl --no-pager --lines=0 status "$NAME" || true
    ;;
  status)
    systemctl --no-pager status "$NAME" || true
    ;;
  logs)
    # 读系统服务的日志普通账号可能没权限，所以走 sudo；Ctrl+C 退出
    sudo journalctl -u "$NAME" -f
    ;;
  uninstall)
    sudo systemctl disable --now "$NAME" 2>/dev/null || true
    sudo rm -f "$UNIT"
    sudo systemctl daemon-reload
    echo "已删除 $NAME 服务（数据目录 $root/data 没动）"
    ;;
  install)
    if [ "$(id -u)" = "0" ]; then
      echo "请用普通账号执行（不要 sudo），服务会以执行者的身份运行" >&2
      exit 1
    fi

    node_bin=$(command -v node || true)
    if [ -z "$node_bin" ]; then
      echo "找不到 node，先按 docs/05-home-linux-mint.md 3.1 节装 Node 24" >&2
      exit 1
    fi
    if ! "$node_bin" -e "require('node:sqlite')" 2>/dev/null; then
      echo "$node_bin 版本是 $("$node_bin" -v)，没有 node:sqlite，需要 Node 22.13+（推荐 24）" >&2
      exit 1
    fi
    for app in kid admin; do
      if [ ! -f "$root/apps/$app/dist/index.html" ]; then
        echo "apps/$app/dist 不存在，先构建：pnpm --dir apps/$app build" >&2
        exit 1
      fi
    done

    user=$(id -un)
    group=$(id -gn)
    host=${HOST:-0.0.0.0}
    port=${PORT:-8787}
    memory_max=${MEMORY_MAX:-1500M}

    sudo tee "$UNIT" >/dev/null <<EOF
[Unit]
Description=Growth Planet
After=network-online.target
Wants=network-online.target

[Service]
User=$user
Group=$group
WorkingDirectory=$root
Environment=HOST=$host
Environment=PORT=$port
Environment=NODE_ENV=production
Environment=PATH=$(dirname "$node_bin"):/usr/local/bin:/usr/bin:/bin
ExecStart=$node_bin --experimental-strip-types apps/server/src/index.ts
Restart=always
RestartSec=3
MemoryMax=$memory_max

[Install]
WantedBy=multi-user.target
EOF

    sudo systemctl daemon-reload
    sudo systemctl enable "$NAME" >/dev/null
    sudo systemctl restart "$NAME"
    sleep 3

    if ! systemctl is-active --quiet "$NAME"; then
      echo "启动失败，最近的日志：" >&2
      sudo journalctl -u "$NAME" -n 30 --no-pager >&2
      exit 1
    fi

    echo "✔ $NAME 已在后台运行（$user，$host:$port，开机自启）"
    ip=$(hostname -I 2>/dev/null | awk '{print $1}')
    echo "  孩子端：http://${ip:-<本机IP>}:$port/    家长后台：http://${ip:-<本机IP>}:$port/admin/"
    if sudo journalctl -u "$NAME" --no-pager | grep -q "已创建初始账号"; then
      echo
      echo "首次启动生成的初始账号（只在这里留一份，登录后尽快改密码）："
      sudo journalctl -u "$NAME" --no-pager -o cat | grep -A3 "已创建初始账号" | tail -n 3
    fi
    echo
    echo "之后的操作："
    echo "  bash scripts/service.sh status     查看状态"
    echo "  bash scripts/service.sh logs       实时日志（Ctrl+C 退出）"
    echo "  bash scripts/service.sh restart    重启"
    echo "  bash scripts/service.sh stop       停止"
    ;;
  *)
    usage
    ;;
esac
