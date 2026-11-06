# Feel My Heartbeat

供两人使用的实时互动页面。一端点击，两端同时显示爱心。

零依赖，仅使用 Node.js 内置模块（要求 Node 16 及以上）。下文命令中的 `<项目目录>` 指 `server.js` 所在的目录。

---

## 需要运行的两个进程

要让对方能够连接，本机需要同时运行以下两个进程，缺一不可：

| 角色 | 说明 | 命令 | 端口 |
|------|------|------|------|
| **服务器** | Node 服务本体，负责保存计数、转发消息 | `node server.js` | 本机 `8787` |
| **Cloudflare 隧道** | 将本机 8787 端口暴露到公网。临时隧道分配随机的 `https://xxx.trycloudflare.com` 地址；永久隧道使用自己的域名 | 见「公网访问」 | — |

---

## 配置

口令写在项目根目录的 `.env` 中（不纳入版本库），可从 `.env.example` 复制：

```bash
cd <项目目录>
cp .env.example .env
```

| 变量 | 用途 | 未设置时的行为 |
|------|------|-----------|
| `ROOM_KEY` | 进入房间的口令，需要分发给对方 | 回退到默认值 `change-me`，启动时输出警告 |
| `DEBUG_KEY` | `/debug` 调试台专用口令，不对外分发 | 调试台关闭（`/state`、`/history`、`/who`、`/photos` 一律返回 401） |
| `DEBUG_IPS` | 允许打开 `/debug`、使用调试口令的 IP，逗号分隔；本机（localhost）始终放行 | 仅本机可用调试台 |
| `NAMES` | 允许进入房间的名字，逗号分隔；不区分大小写，进入后统一按此处的写法 | 不限制名字 |
| `PORT` | 服务端口 | `8787` |

两个口令不应设置为相同值，相同时启动会输出警告。下文出现的 `123456`、`654321` 均为示例，请替换为实际值。

> ⚠️ **部署到公网之前必须修改默认口令。**

---

## 启动

```bash
cd <项目目录>
./restart_server.sh
```

脚本会读取 `.env`、结束旧进程、以 `nohup` 在后台重新启动，日志写入 `server.log`。

手动启动：

```bash
cd <项目目录>
pkill -f "node server.js"
ROOM_KEY=123456 DEBUG_KEY=654321 PORT=8787 node server.js

# 后台常驻（关闭终端不中断）
ROOM_KEY=123456 DEBUG_KEY=654321 PORT=8787 nohup node server.js > server.log 2>&1 &
```

启动成功后会输出版本号、累计心跳数与同频次数，以及本机地址与局域网地址。
访问 `http://localhost:8787`，填写名字与口令即可进入。查看日志：`tail -f server.log`。

修改 `server.js` 之后需要重启服务端；修改 `index.html` 之后无需重启，两端刷新页面（`Ctrl+Shift+R`）即可。

---

## 公网访问

隧道有两种启动方式，任选其一：

| 方式 | 地址 | 适用场景 |
|---|---|---|
| **临时隧道**（quick tunnel） | 随机的 `https://xxx.trycloudflare.com`，每次重启都会变 | 无需域名，临时使用 |
| **永久隧道**（命名隧道） | 自己的域名，例如 `https://feelmyheartbeat.com`，重启不变 | 长期使用 |

### 方式一：临时隧道

```bash
# 1) 停止旧隧道
pkill -f "cloudflared tunnel"

# 2) 重新启动，指向本机 8787
cloudflared tunnel --url http://localhost:8787
```

启动后输出中包含一行由框线包围的地址：

```
+--------------------------------------------------------+
|  https://随机单词-随机单词.trycloudflare.com            |
+--------------------------------------------------------+
```

**该地址即为访问地址，复制后发送给对方。**

后台运行并提取地址：

```bash
cd <项目目录>
nohup cloudflared tunnel --url http://localhost:8787 > tunnel.log 2>&1 &
sleep 6 && grep -o 'https://.*trycloudflare.com' tunnel.log | head -1
```

> ⚠️ 当前使用的是**临时隧道（quick tunnel）**：**每次重启 cloudflared 都会分配一个新地址**，需要重新发送给对方。如需固定地址，可将域名接入 Cloudflare，再创建命名隧道（`cloudflared tunnel create` → `route dns`）。

**重启 node 不需要重启 cloudflared**，隧道只绑定端口，不绑定进程。

### 方式二：永久隧道

前提：已拥有一个域名，且该域名的 DNS 托管在 Cloudflare（NS 指向 Cloudflare）。

**1) 创建隧道并绑定域名**（只需执行一次）

```bash
cloudflared tunnel login                       # 浏览器中选择域名并授权，生成 ~/.cloudflared/cert.pem
cloudflared tunnel create love                 # 生成 ~/.cloudflared/<隧道ID>.json，该文件不可外传
cloudflared tunnel route dns love feelmyheartbeat.com
cloudflared tunnel route dns love www.feelmyheartbeat.com
```

**2) 编写 `~/.cloudflared/config.yml`**

```yaml
tunnel: <隧道ID>
credentials-file: /home/<用户名>/.cloudflared/<隧道ID>.json
no-autoupdate: true

ingress:
  - hostname: feelmyheartbeat.com
    service: http://localhost:8787
  - hostname: www.feelmyheartbeat.com
    service: http://localhost:8787
  - service: http_status:404
```

检查配置：`cloudflared tunnel ingress validate`。

**3) 以 systemd 用户服务常驻**（开机自启、异常退出后自动拉起）

`~/.config/systemd/user/love-server.service`：

```ini
[Unit]
Description=Feel My Heartbeat 服务器
After=network-online.target

[Service]
Type=simple
WorkingDirectory=<项目目录>
EnvironmentFile=<项目目录>/.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
```

`~/.config/systemd/user/love-tunnel.service`：

```ini
[Unit]
Description=Cloudflare 隧道 (Feel My Heartbeat)
After=network-online.target love-server.service
Wants=love-server.service

[Service]
Type=simple
ExecStart=/home/<用户名>/.local/bin/cloudflared tunnel --config /home/<用户名>/.cloudflared/config.yml --metrics 127.0.0.1:20241 run love
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now love-server love-tunnel
loginctl enable-linger $USER                   # 未登录时也保持运行

# 日常操作
systemctl --user restart love-server           # 修改 server.js 或 .env 之后
systemctl --user status love-server love-tunnel
journalctl --user -u love-server -f            # 查看日志
curl -s http://127.0.0.1:20241/ready           # 隧道状态，readyConnections 大于 0 即为正常
```

> ⚠️ 使用 systemd 管理后，**不要再手动执行 `node server.js` 或 `./restart_server.sh`**：
> 手动启动的进程会占用 8787 端口，systemd 中的服务将因 `EADDRINUSE` 反复启动失败。
> 同理，「一键重启」中的 `pkill -f "cloudflared tunnel"` 也会结束永久隧道（systemd 会在 5 秒后重新拉起）。

**4) 安全设置**

固定域名会被公开的证书透明日志收录，上线后数小时内即会出现自动扫描器
（请求 `/.git/config`、`/.env`、`/server-status` 等路径）。本服务对这些路径一律返回 404，
但以下几项仍应设置：

- **`DEBUG_IPS`**：调试台只对列出的 IP 开放。不在名单内的来源，`/debug` 返回 404，
  调试口令对 `/state`、`/who`、`/history`、`/photos`、`/photo/remove` 等接口一律无效（返回 401）。
  本机直接访问 `localhost:8787` 始终放行。
  经隧道的请求以 Cloudflare 提供的 `CF-Connecting-IP` 判断来源；局域网直连的请求以连接地址判断，
  不接受该请求头，以防伪造。
  ```bash
  # .env
  DEBUG_IPS=203.0.113.7,2001:db8::1
  ```
  更换网络（宿舍、热点、VPN）后公网 IP 会变化，需要将新 IP 加入后重启 node。
  查询当前公网 IP：`curl ifconfig.me`（若网络走 IPv6，需填写 IPv6 地址）。
- **`NAMES`**：名字是登录时自行填写的，不限制的话，拿到房间口令的人可以用任意名字进入，
  占用在线名额、上传照片、塞满磁盘。设置后，名单外的名字在登录页提示「这个名字不能进入房间」，
  `/join` 返回 403。
  注意它**不能防止冒充名单内的人**：知道房间口令的人仍可以填写对方的名字，以对方身份发送纸条、删除对方的照片。
  因此房间口令本身必须足够强，并定期备份 `photo/`。
- **口令尝试次数**：同一 IP 在 10 分钟内输错口令（房间口令与调试口令合并计算）10 次，即被锁定 15 分钟；
  此后每次锁定时长翻倍，最长 24 小时，24 小时内未再触发则重新计算。锁定期间该 IP 所有带口令的请求一律返回 429
  （附 `Retry-After`），**正确的口令同样被拒绝** —— 否则「正确放行、错误拒绝」本身就会暴露猜中与否。
  不带口令的请求（如打开主页）不受影响；本机直接访问不计数。锁定状态仅保存在内存中，重启 node 即全部解除。
  `/debug` 的「Wrong Password Attempts」区域列出被锁定与近期输错的 IP。
  注意：校园网等多人共用出口 IP 的网络中，他人输错也会导致同一出口下的你被锁定。
- **口令强度**：`ROOM_KEY` 与 `DEBUG_KEY` 均应为较长的随机字符串（例如 `openssl rand -hex 16`），
  不要使用生日等短数字。次数限制只能拖慢单个 IP，挡不住使用大量 IP 的猜测。
- **访问统计**：Cloudflare 控制台 → 域名 → Analytics 中可以查看请求量、来源国家、客户端 IP 与 User-Agent 的汇总，
  但看不到逐条记录。逐条记录见下文「访问记录」。

`DEBUG_IPS` 对临时隧道同样生效。

### 对方的使用方式

1. 确认两个进程均在运行（见「运行状态检查」）。
2. 获取访问地址：临时隧道为当前的 `https://xxx.trycloudflare.com`，永久隧道为自己的域名。
3. 将**地址**与**口令**发送给对方。
4. 对方在手机或电脑浏览器中打开该地址，输入口令进入房间。
5. 自己使用相同的地址与口令进入，双方即可连通。

> 两人的名字必须不同 —— 服务端按名字识别用户，同名会被视为同一人，双方互相不可见。
> 设置了 `NAMES` 时，只能使用名单中的名字。

---

## 运行状态检查

```bash
# 两个进程是否存在
ps aux | grep -E "server.js|cloudflared tunnel" | grep -v grep

# 8787 端口是否处于监听状态
ss -tlnp | grep 8787

# 本机自测（返回 HTML 即为正常）
curl -s localhost:8787 | head -1
```

---

## 一键重启（先服务器后隧道）

```bash
cd <项目目录>
pkill -f "node server.js"; pkill -f "cloudflared tunnel"
sleep 1
ROOM_KEY=123456 DEBUG_KEY=654321 PORT=8787 nohup node server.js > server.log 2>&1 &
sleep 1
nohup cloudflared tunnel --url http://localhost:8787 > tunnel.log 2>&1 &
sleep 6
echo "新地址："; grep -o 'https://.*trycloudflare.com' tunnel.log | head -1
echo "口令：123456"
```

---

## 页面用法

| 操作 | 效果 |
|---|---|
| 点击大爱心 | 两端同时显示爱心，本端粉色、对端青色。长按连续触发，空格键相同 |
| 双方 3 秒内先后点击 | 触发同频金色特效 |
| 纸条 | 选择快捷词或自由输入，在两端屏幕上飘过 |
| 底部「照片」 | 上传照片。对方的照片在背景中从下向上飘过，同频时双方的照片一同飘出；面板中可删除自己的照片 |
| 顶栏「选歌」或当前播放条 | 列出 `music/` 中的全部曲目，选定后两端同时切换；「换一首」为随机 |
| 右上角 ♫ | 仅静音本端，对端不受影响；再次开启后接入当前进度 |
| 顶栏「悬浮窗」 | 始终置顶的小窗口，需要 Chrome / Edge 116 及以上，且页面为 `localhost` 或 `https://` |

音乐只在双方同时在线时播放，两端为同一首、同一进度，一方离线后淡出。
新增曲目直接放入 `music/` 即可，无需重启（支持 `.mp3` `.m4a` `.aac` `.ogg` `.oga` `.opus` `.wav` `.flac` `.webm`，其中 mp3、m4a 兼容性最好）。
浏览器要求页面存在用户交互后才允许播放音频，若 ♫ 处提示「点一下心跳，音乐就接上」，点击大爱心即可。

照片按上传者的名字保存在 `photo/<名字>/` 下，上传前页面会将长边缩至 1280px 并转为 JPEG（同时去除 EXIF）。
也可以直接将图片放入对应名字的文件夹，无需重启（支持 `.jpg` `.jpeg` `.png` `.webp` `.gif`）。详见 `photo/README.md`。
页面上只能删自己上传的那些；要管到别人头上（比如拿房间口令用第三个名字进来传的），在 `/debug` 的「照片」区域。

对方离线时的点击会暂存，待其上线后一次性回放。

---

## 调试台与测试房间

**`/debug`** — 浏览器打开 `http://localhost:8787/debug`，输入 `DEBUG_KEY`（房间口令在此无效，每次访问都需要输入）。
经公网访问时，仅 `DEBUG_IPS` 中的 IP 可以打开，其余一律返回 404。
每 5 秒刷新一次，展示在线连接、被断开的连接、计数、暂存队列、纸条记录、访问记录、照片、曲目与服务端参数。
顶栏可切换观察「真房间／test 房间」。

「照片」区域按上传者分组列出 `photo/` 下的全部照片：只要在 `photo/` 下有文件夹就会出现，不限于那两个人。
每组显示张数与占用空间，可删除单张，也可将某一人的一次清空（文件夹随之移除，其中非图片文件不受影响）。
删除即时生效、不可撤销，两端页面当场停止显示。除此之外，调试台的其余部分均为只读。

**`/test`** — 与主页面完全相同的页面，但接入服务端内存中的另一个房间：不落盘、不写入 `history/`、与真实房间互不可见，顶栏显示金色「测试房间」标签。
其顶栏的「同频模式」按钮会加入一个模拟客户端「测试的 TA」，页面随即进入双方在线状态，点击心跳后它会跟随触发同频特效；再次点击移除。

命令行：

```bash
# 当前连接情况（追加 &room=test 查看测试房间）
curl "http://localhost:8787/who?key=你的调试口令"

# 完整状态（/debug 页面即由其渲染）
curl "http://localhost:8787/state?key=你的调试口令"

# 清空统计（不影响纸条记录）
curl -X POST "http://localhost:8787/reset?key=你的口令"

# 测试房间的模拟客户端
curl -X POST "http://localhost:8787/bot?key=你的口令&room=test&on=1"

# 全部照片，按上传者分组
curl "http://localhost:8787/photos?key=你的调试口令"

# 删掉某一张
curl -X POST "http://localhost:8787/photo/remove?key=你的调试口令&owner=名字&file=xxx.jpg"

# 清空某一人
curl -X POST "http://localhost:8787/photo/remove?key=你的调试口令&owner=名字&all=1"
```

---

## 聊天记录

纸条按天保存在 `history/` 下，文件名为当天日期（如 `history/20260727`），每行一条 JSON。
在 `/debug` 的「纸条记录」区域选择日期查看，或用命令行：

```bash
# 有记录的日期
curl "http://localhost:8787/history?key=你的调试口令"

# 某一天
curl "http://localhost:8787/history?key=你的调试口令&date=20260727"
```

删除记录直接删除对应文件：`rm history/20260727`。

统计数据保存在 `hearts.json` 中，重启不丢失。`history/`、`hearts.json`、`music/` 中的音频与 `photo/` 中的照片均不纳入版本库。

---

## 访问记录

每个请求按天记录在 `access/` 下（如 `access/20260917`），每行一条 JSON，保留 30 天，过期文件在换天时自动删除。
在 `/debug` 的「Access Log」区域查看：上半部分按 IP 汇总（请求数、被拒数、地点、设备、常访问的路径），
下半部分为逐条明细（最新的 500 条），可按 IP、路径、地点、状态码或设备筛选。

| 字段 | 说明 |
|---|---|
| `ip` | 来源 IP，本机直接访问记为 `local`；经隧道的取 `CF-Connecting-IP` |
| `country` / `region` / `city` | Cloudflare 提供的地理位置，精确到城市，且常有偏差（移动网络、VPN 会显示为运营商机房所在地）|
| `path` | 只记路径，不记查询串（其中含口令）|
| `key` | 请求携带的口令：`room`、`debug`、`wrong`，未携带为空；口令本身不写入 |
| `status` | 响应状态码；`0` 表示响应完成前连接已断开 |
| `ua` | User-Agent，调试台会缩写为「iPhone Safari」等 |

`/poll`、`/send`、`/state`、`/photo/file`、`/music/file` 调用频繁，只记录被拒绝的请求（状态码 ≥ 400）。

`country` 默认即有；`region` 与 `city` 需要在 Cloudflare 控制台 → 域名 → Rules → Settings →
Managed Transforms 中开启「Add visitor location headers」。

```bash
# 有记录的日期
curl "http://localhost:8787/access?key=你的调试口令"

# 某一天：按 IP 汇总 + 最新明细
curl "http://localhost:8787/access?key=你的调试口令&date=20260917"
```

`access/` 不纳入版本库。

---

## 常见问题

| 症状 | 可能原因 | 处理方式 |
|---|---|---|
| 对方反馈地址无法打开 | 临时隧道：地址已变更，或隧道未运行；永久隧道：隧道未连上 | 临时隧道按「方式一」重启并发送新地址；永久隧道执行 `systemctl --user restart love-tunnel` |
| 提示「尝试次数过多」 | 该 IP 输错口令次数过多，已被锁定 | 等待提示的时间，或在服务端重启 node 立即解除 |
| 可以打开但提示口令错误 | 口令需要完全一致 | 核对 `.env` 中的 `ROOM_KEY` |
| 经公网打开 `/debug` 显示 404 | 当前 IP 不在 `DEBUG_IPS` 中 | `curl ifconfig.me` 查询当前 IP，加入 `.env` 的 `DEBUG_IPS` 后重启 node |
| `/debug` 输入口令后无法进入 | 该页面校验 `DEBUG_KEY`，房间口令无效；也可能未设置 | 检查启动日志中的警告，在 `.env` 中补充后重启 |
| 可以打开但心跳无响应 | 服务端未运行 | 按「启动」重新启动 |
| 登录页提示版本不一致 | 只替换了部分文件，或未重启 node | 对齐版本后重启 node，两端刷新页面 |
| 双方互相不可见 | 名字填写相同 | 使用不同的名字 |
| 顶栏提示服务端已更新 | 页面长时间打开，其间服务端升级 | 刷新页面（`Ctrl+Shift+R`） |
| 修改 `server.js` 后未生效 | node 需要重启才会加载新代码 | 重启 node |
| 持续显示重连中 | 服务端未运行，或隧道已断开 | 检查两个进程 |
| 数据丢失 | 未在同一目录下启动 | 确认在项目目录下启动，检查 `hearts.json` 是否存在 |

---

改动记录见 `CHANGELOG.md`。
