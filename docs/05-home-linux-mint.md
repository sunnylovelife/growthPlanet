# 成长星球 · 家里 Linux Mint 部署文档（老 MacBook Pro 原生安装）

对应文档：[VPS 部署文档](./04-deploy.md)

> 适用于家里那台 **MacBook Pro Retina 13" Late 2013（Intel Core i5-4258U，2 核 4 线程，x86_64）**，已经把 macOS 抹掉、装成 **Linux Mint 21 / 22**（基于 Ubuntu 22.04 / 24.04）。
>
> 服务直接跑在 Linux 上，不再需要虚拟机。日常在 M4 Mac 上开发、调试、测试，改好后推到 GitHub，这台机器 `git pull` 更新。
>
> 和 VPS 文档相同的部分（运行时要求、请求体上限、重启恢复等"关键事实"）见 [04-deploy.md](./04-deploy.md) 第 1 节，这里不重复。

---

## 0. 结构

```
iPad / 手机（家里 WiFi）
   │  http://<这台机器的局域网 IP>:8787
   ▼
Linux Mint（老 MacBook Pro）
   └── Node 24 进程（systemd 守护，监听 0.0.0.0:8787）
         数据在 /opt/growthPlanet/data/

M4 Mac（开发机）── git push → GitHub ── git pull → Linux Mint
                └── ssh / rsync 拉备份
```

和 VPS 部署的区别：

| 项 | VPS（04 文档） | 家里 Linux Mint |
|----|-----|----------------|
| 访问方式 | `https://域名` | `http://局域网IP:8787`，只在家里 WiFi 能用 |
| 包管理 | `dnf` | `apt` |
| Caddy / 证书 | 需要 | 不需要 |
| SELinux | 有，要处理 | 没有 |
| 防火墙 | firewalld | ufw（默认一般是关的） |
| 服务监听 | `127.0.0.1:8787` | `0.0.0.0:8787` |
| ffmpeg | 静态二进制 | `apt install ffmpeg` |
| Chromium 依赖库 | 手动装一串 `dnf` 包 | Mint 桌面版基本自带，缺的用 playwright 补 |
| 前端构建 | 在本地构建后上传 | 直接在这台机器上构建 |
| 抖音下载 | 海外 IP，容易被风控 | 家里宽带 IP，成功率更高 |
| Service Worker | 生效 | 不生效（需要 HTTPS），不影响使用，只是没有离线缓存 |

## 1. 系统准备

以下命令在这台机器上打开终端执行（或者先装好 SSH，从 M4 Mac 远程登录，见 1.2 节）。命令里的 `sudo` 用安装 Mint 时创建的那个账号执行。

### 1.1 先确认环境

```bash
uname -m              # 应为 x86_64
lsb_release -ds       # Linux Mint 21.x 或 22.x
free -h               # 看内存总量和 Swap
df -h /               # 看剩余磁盘，视频按每条几十 MB 估算
ulimit -v             # 应为 unlimited
```

`ulimit -v` 如果**不是** `unlimited`（比如 `4194304`），Node 里的 WebAssembly 会内存不足：vite 构建和 `--experimental-strip-types` 都跑不起来。新装的 Mint 默认没有这个限制；万一有，按 [04-deploy.md](./04-deploy.md) 第 12 节改用 esbuild 方案（本文 4.2、5 节也给了对应写法）。

### 1.2 装基础工具和 SSH

```bash
sudo apt update
sudo apt install -y git curl xz-utils sqlite3 ffmpeg openssh-server
sudo systemctl enable --now ssh
ffmpeg -version | head -1
```

之后在 M4 Mac 上就可以 `ssh <你的账号>@<局域网IP>` 远程操作，不用守在这台机器前面。

> 不执行 `apt upgrade` 也没关系；想顺手升级系统可以用 Mint 自带的"更新管理器"。

### 1.3 合上盖子、长时间不操作也不睡眠

笔记本当服务器，最常见的问题就是睡着了。

1. 编辑 `/etc/systemd/logind.conf`（`sudo nano /etc/systemd/logind.conf`），把下面三行前面的 `#` 去掉并改成：

   ```ini
   HandleLidSwitch=ignore
   HandleLidSwitchExternalPower=ignore
   HandleLidSwitchDocked=ignore
   ```

   保存后执行 `sudo systemctl restart systemd-logind`（桌面会被注销一次，正常现象）。

2. 彻底禁止挂起和休眠：

   ```bash
   sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
   ```

3. 桌面"电源管理"里把"不活动时挂起"设成"从不"。屏幕关闭时间随意，屏幕灭了不影响服务。

机器要一直插着电源。

### 1.4 WiFi 稳定性

这台 Mac 的无线网卡是 Broadcom 的，Mint 装完后如果 WiFi 不能用，打开"驱动管理器"装推荐的 `bcmwl-kernel-source` 即可。

无线网卡默认会省电休眠，可能导致 iPad 偶尔连不上，关掉它：

```bash
printf '[connection]\nwifi.powersave = 2\n' | sudo tee /etc/NetworkManager/conf.d/wifi-powersave-off.conf
sudo systemctl restart NetworkManager
```

有雷雳转千兆网卡的话，插网线最稳。

### 1.5 固定局域网 IP

`ip -4 addr` 能看到当前 IP（如 `192.168.1.23`）。在路由器后台的「DHCP 静态分配 / 地址保留」里把这个 IP 绑定到本机网卡的 MAC 地址，否则路由器重启后 IP 可能变化，iPad 就找不到服务了。

### 1.6 （可选）不开桌面，省内存

Cinnamon 桌面本身要占几百 MB 到 1GB。这台机器只跑服务的话，可以开机直接进命令行：

```bash
sudo systemctl set-default multi-user.target     # 以后开机不进桌面
# 想恢复桌面：sudo systemctl set-default graphical.target
```

下面所有步骤都能在 SSH 里完成，不依赖桌面。

## 2. 创建运行用户

服务用一个独立的 `growth` 用户跑，和你自己的桌面账号分开：

```bash
sudo useradd -m -s /bin/bash growth
sudo mkdir -p /opt/growthPlanet
sudo chown growth:growth /opt/growthPlanet
```

## 3. 安装运行环境

### 3.1 Node 24（独立目录）

用官方二进制包装到 `/opt/node24`，不用 apt 里的旧版 Node：

```bash
cd /tmp
NODE_MIRROR=https://nodejs.org/dist          # 慢的话换成 https://npmmirror.com/mirrors/node
NODE_TAR=$(curl -fsSL $NODE_MIRROR/latest-v24.x/SHASUMS256.txt | grep 'linux-x64.tar.xz' | awk '{print $2}')
curl -fsSLO "$NODE_MIRROR/latest-v24.x/$NODE_TAR"
sudo mkdir -p /opt/node24
sudo tar -xJf "$NODE_TAR" -C /opt/node24 --strip-components=1
/opt/node24/bin/node -v        # 应为 v24.x

# sudo 会重置 PATH，corepack 既要靠 PATH 找 node，也要靠它找自己，所以把 PATH 传进去
sudo env PATH=/opt/node24/bin:$PATH corepack enable
sudo env PATH=/opt/node24/bin:$PATH corepack prepare pnpm@9.15.0 --activate
```

让 `growth` 用户和你自己的账号都能找到 node 和 pnpm：

```bash
echo 'export PATH=/opt/node24/bin:$PATH' | sudo tee -a /home/growth/.bashrc
echo 'export PATH=/opt/node24/bin:$PATH' >> ~/.bashrc && source ~/.bashrc
```

### 3.2 yt-dlp（备用下载器）

apt 里的 yt-dlp 版本太旧，跟不上抖音的变化，用官方二进制：

```bash
sudo curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp
sudo chmod a+rx /usr/local/bin/yt-dlp
yt-dlp --version
```

之后偶尔执行 `sudo yt-dlp -U` 升级。

## 4. 部署代码

### 4.1 拉代码、装依赖

```bash
sudo -iu growth
cd /opt/growthPlanet
git clone https://github.com/sunnylovelife/growthPlanet.git .
# 国内慢的话先：pnpm config set registry https://registry.npmmirror.com
pnpm install --frozen-lockfile
```

- **不要从 M4 Mac 拷 `node_modules` 或 `.pnpm-store` 过来**。依赖里的 esbuild、rollup 是按 CPU 和系统区分的二进制，必须在这台机器上重新装；锁文件里已经包含 `linux-x64` 的版本。
- 仓库若改为私有：在 `growth` 用户下 `ssh-keygen -t ed25519`，把公钥加到 GitHub 仓库的 **Settings → Deploy keys**（只读），改用 `git@github.com:sunnylovelife/growthPlanet.git` clone。

### 4.2 构建前端

仍在 `growth` 用户下：

```bash
pnpm --dir apps/kid build
pnpm --dir apps/admin build
```

1.1 节 `ulimit -v` 不是 `unlimited` 的话，改用：

```bash
node scripts/build.mjs           # 孩子端 + 家长后台 + 服务端（apps/server/dist/index.cjs）
```

两种方式产物都在 `apps/kid/dist`、`apps/admin/dist`，二选一即可。也可以在 M4 Mac 上构建后用 rsync 传过来，前端产物和 CPU 无关。

### 4.3 安装 Chromium（主下载器）

浏览器本体以 `growth` 用户安装（装到 `~/.cache/ms-playwright`）：

```bash
# 仍在 growth 用户下
pnpm --dir apps/server exec playwright-core install chromium
# 慢的话试试国内镜像（镜像不一定有当前版本，404 就去掉这个变量）：
# PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright pnpm --dir apps/server exec playwright-core install chromium
exit
```

检查是否缺系统库（没有输出即为正常；Mint 桌面版通常什么都不缺）：

```bash
sudo find /home/growth/.cache/ms-playwright -type f \( -name 'chrome-headless-shell' -o -name 'headless_shell' -o -name 'chrome' \) \
  -exec ldd {} \; | grep 'not found'
```

有 `not found` 的话，让 playwright 自己补装（它会调用 apt；Mint 上可能提示"系统未被官方支持"，按 Ubuntu 处理，一般能装上）：

```bash
sudo env PATH=/opt/node24/bin:$PATH pnpm --dir /opt/growthPlanet/apps/server exec playwright-core install-deps chromium
```

还不行就手动装（Mint 22 / Ubuntu 24.04 上把 `libasound2` 换成 `libasound2t64`）：

```bash
sudo apt install -y libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 \
  libxcomposite1 libxdamage1 libxrandr2 libxfixes3 libgbm1 libpango-1.0-0 libasound2
```

> **抖音下载的现状**：浏览器通道要求先"扫码登录抖音"（代码里检查 `data/browser-profile/.gp-logged-in` 这个标记），报错信息里提到的 `ops/douyin-login.sh` 目前**不在仓库里**。没有登录标记时浏览器通道会直接跳过，自动退到 yt-dlp；yt-dlp 也失败就提示家长从相册上传。想不登录也硬试浏览器通道，可在 systemd 文件里加 `Environment=GP_DOUYIN_LOGIN=skip`。

### 4.4 先手动跑一次

```bash
sudo -iu growth bash -c "cd /opt/growthPlanet && HOST=0.0.0.0 PORT=8787 node --experimental-strip-types apps/server/src/index.ts"
# ulimit 受限、用了 scripts/build.mjs 的话改为：node apps/server/dist/index.cjs
```

**第一次启动时，日志会打印三个初始账号的随机密码，立刻抄下来**（只显示这一次）：

```
已创建初始账号（只显示这一次，请登录家长后台后立即修改密码）：
  parent / xxxxxxxx
  boy / xxxxxxxx
  girl / xxxxxxxx
```

也可以启动前加环境变量 `GP_INIT_PASSWORD=<统一初始密码>` 自己指定。万一没抄到：停掉服务，删除 `/opt/growthPlanet/data/growth.sqlite*` 再启动一次即可重新生成（仅限还没开始使用时；要从 Mac 迁移数据的，先看第 6 节）。

看到 `成长星球已启动` 后，另开一个终端验证：

```bash
curl http://127.0.0.1:8787/api/ping            # {"ok":true,"now":"..."}
ss -tlnp | grep 8787                           # 应为 0.0.0.0:8787
```

确认无误后 `Ctrl+C` 停掉，交给 systemd 守护。

## 5. systemd 守护进程

**省事的做法**：在仓库根目录用普通账号执行（不要加 sudo，脚本需要时会自己调）：

```bash
bash scripts/service.sh            # 生成服务文件、开机自启、立即在后台启动
bash scripts/service.sh restart    # 重启
bash scripts/service.sh status     # 看状态
bash scripts/service.sh logs       # 实时日志（Ctrl+C 退出）
bash scripts/service.sh stop       # 停止
bash scripts/service.sh uninstall  # 不要了就删掉
```

脚本会以**执行它的账号**运行服务，用当前 PATH 里的 node，仓库在哪就用哪的 `data/`。首次启动生成的初始密码会直接打印出来。下面是手动写服务文件的做法，和脚本生成的内容基本一致。

创建 `/etc/systemd/system/growth-planet.service`（`sudo nano ...`）：

```ini
[Unit]
Description=Growth Planet
After=network-online.target
Wants=network-online.target

[Service]
User=growth
Group=growth
WorkingDirectory=/opt/growthPlanet
Environment=HOST=0.0.0.0
Environment=PORT=8787
Environment=NODE_ENV=production
Environment=PATH=/opt/node24/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/opt/node24/bin/node --experimental-strip-types apps/server/src/index.ts
Restart=always
RestartSec=3
MemoryHigh=1200M
MemoryMax=1500M

[Install]
WantedBy=multi-user.target
```

- `PATH` 里必须包含 `/usr/local/bin`（yt-dlp）和 `/usr/bin`（apt 装的 ffmpeg / ffprobe）。
- 内存上限按 4GB 机器设的，包含下载时启动的 Chromium 和转码时的 ffmpeg；8GB 的机器可以翻倍。
- 用了 `scripts/build.mjs` 的话，`ExecStart` 改成 `/opt/node24/bin/node apps/server/dist/index.cjs`，并且每次更新后都要重新执行 `node scripts/build.mjs server`。

启用并启动（开机会自动启动，不需要登录桌面）：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now growth-planet
systemctl status growth-planet
journalctl -u growth-planet -f      # 实时查看日志
```

### 5.1 防火墙

先看状态：

```bash
sudo ufw status
```

- `inactive`：什么都不用做。
- `active`：放行 8787，只允许家里局域网访问（网段按你家路由器改）：

  ```bash
  sudo ufw allow from 192.168.1.0/24 to any port 8787 proto tcp
  sudo ufw allow from 192.168.1.0/24 to any port 22 proto tcp
  ```

**不要在路由器上把 8787 映射到公网**：没有 HTTPS，密码是明文传输的。要在外面用，走 VPS 方案。

## 6. 从 M4 Mac 迁移已有数据（可选）

开发时 M4 Mac 上已经积累了数据（单词表、钱包记录等）想带过来，按下面做。只想从零开始的跳过本节。

数据库开着 WAL，**不能直接拷 `growth.sqlite`**（真正的数据在 `-wal` 文件里，只拷主文件等于拷了个空库）。

1. 在 M4 Mac 的仓库根目录先停掉本地服务，再生成一份自洽的快照：

   ```bash
   npm run backup          # 生成 data/backups/growth-<时间戳>.sqlite，并打印完整性检查
   ```

2. 这台机器上停掉服务，把旧库挪开：

   ```bash
   bash scripts/service.sh stop
   sudo -iu growth bash -c "cd /opt/growthPlanet/data && mkdir -p old && mv growth.sqlite* old/ 2>/dev/null; true"
   ```

3. 在 M4 Mac 上把快照、视频、照片传过来（`<账号>` 是你在 Mint 上的登录账号）：

   ```bash
   scp data/backups/growth-<时间戳>.sqlite <账号>@<局域网IP>:/tmp/growth.sqlite
   rsync -avz data/videos/ <账号>@<局域网IP>:/tmp/gp-videos/
   rsync -avz data/photos/ <账号>@<局域网IP>:/tmp/gp-photos/
   ```

4. 回到这台机器上放到位并修正属主：

   ```bash
   sudo mv /tmp/growth.sqlite /opt/growthPlanet/data/growth.sqlite
   sudo mkdir -p /opt/growthPlanet/data/videos /opt/growthPlanet/data/photos
   sudo rsync -a /tmp/gp-videos/ /opt/growthPlanet/data/videos/
   sudo rsync -a /tmp/gp-photos/ /opt/growthPlanet/data/photos/
   sudo chown -R growth:growth /opt/growthPlanet/data
   bash scripts/service.sh start
   ```

SQLite 数据库文件在 ARM（M4）和 x86（这台机器）之间通用，不需要转换。账号密码随数据库一起过来，用 Mac 上的密码登录。

## 7. 上线后必做

1. **修改初始密码**：iPad 或手机打开 `http://<局域网IP>:8787/admin/`，用 `parent` 登录，把三个账号的密码都改掉（迁移数据的跳过）。
2. **iPad 添加到主屏幕**：Safari 打开 `http://<局域网IP>:8787/` → 分享 → 添加到主屏幕。
3. **实测视频**：在家长后台从相册上传一条视频，看能否转码、播放；再粘贴一条抖音分享文案试试下载。同时在这台机器上执行 `free -h` 和 `top`，观察内存和 CPU。
4. **重启验证**：`sudo reboot`，不登录桌面，等两分钟后在 iPad 上刷新，确认服务自己起来了。

## 8. 日常更新

在 M4 Mac 上开发、测试通过并 `git push` 之后：

```bash
ssh <账号>@<局域网IP>
sudo -iu growth bash -c "cd /opt/growthPlanet && git pull && pnpm install --frozen-lockfile && pnpm --dir apps/kid build && pnpm --dir apps/admin build"
bash scripts/service.sh restart
```

[04-deploy.md](./04-deploy.md) 第 8 节末尾的注意事项同样适用：重启会中断正在进行的相册分片上传；涉及表结构的更新先备份；`playwright-core` 升级后要重新执行 4.3 节装对应版本的 Chromium。

> 开发机是 ARM（M4）、这台是 x86，这对本项目没有影响：项目没有需要编译的原生模块，`pnpm install` 会按本机平台装好 esbuild / rollup。唯一要记住的是第 4.1 节说的——依赖在每台机器上各自安装，不要拷 `node_modules`。

## 9. 备份

数据全部在 `/opt/growthPlanet/data/`，其中**数据库是最重要的**（钱包账本、任务记录、单词进度都在里面），视频丢了可以重新下载。

### 9.1 本机每日备份数据库

```bash
sudo -iu growth
mkdir -p ~/backup
crontab -e
```

加入一行（每天凌晨 3 点备份，保留 14 天）：

```cron
0 3 * * * sqlite3 /opt/growthPlanet/data/growth.sqlite ".backup '/home/growth/backup/growth-$(date +\%F).sqlite'" && find /home/growth/backup -name 'growth-*.sqlite' -mtime +14 -delete
```

也可以用仓库里的体检 + 快照脚本（会打印完整性检查和各表行数，备份放在 `data/backups/`）：

```bash
sudo -iu growth bash -c "cd /opt/growthPlanet && npm run backup"
```

### 9.2 拉一份到 M4 Mac（异地备份）

**备份和数据在同一块硬盘上，硬盘坏了会一起丢**，所以一定要定期拉到别处。在 M4 Mac 上执行：

```bash
mkdir -p ~/growthPlanet-backup
rsync -avz <账号>@<局域网IP>:/home/growth/backup/ ~/growthPlanet-backup/db/
rsync -avz <账号>@<局域网IP>:/opt/growthPlanet/data/photos/ ~/growthPlanet-backup/photos/
```

`/home/growth/backup` 默认别的账号可能读不了，读不了的话在这台机器上执行一次 `sudo chmod o+rx /home/growth /home/growth/backup` 和 `sudo chmod o+r /home/growth/backup/*`，或者把 rsync 的用户换成 `growth`（给它配好 SSH 公钥）。

### 9.3 恢复

```bash
bash scripts/service.sh stop
sudo cp /home/growth/backup/growth-2026-11-28.sqlite /opt/growthPlanet/data/growth.sqlite
sudo rm -f /opt/growthPlanet/data/growth.sqlite-wal /opt/growthPlanet/data/growth.sqlite-shm
sudo chown growth:growth /opt/growthPlanet/data/growth.sqlite
bash scripts/service.sh start
```

## 10. 常见问题

| 现象 | 排查 |
|------|------|
| iPad 打不开，本机 `curl` 正常 | `sudo ufw status` 看是否放行 8787；确认 iPad 和这台机器在同一个 WiFi（有些路由器的「访客网络」是隔离的）；`ip -4 addr` 看 IP 是否变了（1.5 节） |
| 一段时间后 iPad 打不开 | 多半是睡眠了或 WiFi 省电，检查 1.3、1.4 节；`journalctl -b -1 \| grep -i suspend` 看上次开机期间有没有挂起过 |
| 本机 `curl` 也不通 | `bash scripts/service.sh status` 看进程是否在跑，`bash scripts/service.sh logs` 看报什么错 |
| 启动报 `node:sqlite` 找不到或 `.ts` 无法执行 | 用的不是 `/opt/node24/bin/node`，检查 systemd 文件里的 `ExecStart`；`node -v` 应为 v24 |
| vite 构建或启动时报 `WebAssembly ... Out of memory` | `ulimit -v` 被限制了，见 1.1 节，改用 `scripts/build.mjs` 和 `dist/index.cjs` |
| `pnpm install` 后构建报 esbuild / rollup 平台不对 | `node_modules` 是从别的机器拷过来的。`rm -rf node_modules apps/*/node_modules packages/*/node_modules` 后重新 `pnpm install` |
| 打开首页是 404 JSON `没有这个页面` | 前端没构建，检查 `apps/kid/dist`、`apps/admin/dist` 是否存在 |
| 视频下载失败，提示浏览器启动失败 / 缺少 `.so` 库 | 4.3 节的系统依赖没装全，按 `ldd` 检查结果补装 |
| 视频下载失败："还没扫码登录抖音" | 见 4.3 节末尾的说明，改用相册上传，或设 `GP_DOUYIN_LOGIN=skip` 试试 |
| 视频下载失败："yt-dlp：服务器上没有安装" | 3.2 节未完成，或 systemd 文件 `PATH` 里没有 `/usr/local/bin` |
| 视频一直"转码中" | 这台 2 核 CPU 转一个 10 分钟的视频要几分钟，队列一次只处理一个；`top` 看 ffmpeg 是否在跑 |
| 服务频繁重启，日志里有 `oom-kill` | 触发了 `MemoryMax`；看看是不是开着桌面又在跑别的程序，可按 1.6 节关掉桌面，或适当调高上限 |
| 登录提示"尝试太频繁"或"密码错太多次" | 同一网络 10 分钟内输错太多次，等 10 分钟；或在家长后台重置该账号密码立即解锁 |
| 机器风扇狂转、很烫 | 转码或 Chromium 下载时正常；长期都这样就 `top` 看是哪个进程，老 Mac 可以清一下风扇灰 |

## 11. 已知限制

- **只在家里能用**：出门在外打不开。要在外面用，还是要走 VPS（04 文档）。
- **没有 HTTPS**：Service Worker 不生效，iPad 上没有离线缓存，家里网络稳定的话用起来没有区别；密码在局域网里明文传输，所以不要映射到公网。
- **转码吃 CPU**：i5-4258U 是 2 核 4 线程的 2013 年低压 CPU，转码期间机器会很忙。家庭场景上传频率低，可以接受。
- **单块硬盘**：数据和本机备份在同一块 SSD 上，必须按 9.2 节定期拉到 M4 Mac 或别的地方。
- **抖音浏览器通道缺登录脚本**：见 4.3 节末尾。
