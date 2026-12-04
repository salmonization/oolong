# oolong 设计文档

状态：草案 v0.1（2026-12-01）

oolong 由两部分组成：每台 VPS 上一个 Go 守护进程 `oolong`（下文称 agent），加一个 Cloudflare Worker 控制面 `oolong dash`。
dash 是唯一的数据源：用户、配额、节点设置都存放在 D1 中。agent 只做三件事：拉取配置、渲染 xray/sing-box 配置、上报用量。

本设计以 `lachsargument/chatroom` 中现有的代理子系统为基础：`src/routes/proxy.ts`、`public/{user,admin}/proxy.html`、`salmon-network/{salmonop,oregonop}`。
其中已验证可行的部分（stats 解码、先读 stats 再重启、REALITY 回落到本机站点）原样保留；其余部分为了可复用做了通用化。

---

## 1. 目标与非目标

**目标**

- 每台 VPS 运行一个 `oolong` 进程，同时托管两个节点：VLESS+REALITY（xray）和 TUIC（sing-box）。
- 按用户统计流量，超出配额自动阻断，下个计费周期自动恢复。
- 面向用户：注册、登录、2FA、邮箱验证（Resend），复制订阅链接，查看用量。
- 面向 admin：在网页上修改 SNI、端口、节点显示名，启停节点；管理用户配额和邀请码。
- 能与 VPS 上已有的 HTTPS 站点共存（§7）。
- 可复用：其他人 fork 后部署 Worker，再在 VPS 上运行安装脚本即可使用。代码中不硬编码任何域名或品牌。
- 从 chatroom 迁移用户、UUID 和订阅 token，现有客户端不需要重新导入（§8）。

**非目标**（刻意不做，需要时再加）

- 支付、套餐、到期时间。
- 多租户：一个 dash 只服务一个运营方。
- 其他协议（Hysteria2、VMess 等）、网页上的分流规则编辑器、agent 自动升级。
- 每日签到、动态配额池：原本只用于 salmon 节点，salmon 已退役。
- 每节点流量倍率。
- 记录用户访问了哪些目标地址：oolong 不收集这类数据，xray 的 access log 关闭。

## 2. 术语

| 词 | 含义 |
|---|---|
| agent | VPS 上的 `oolong` 进程。一台 VPS 一个 agent，一个 agent token |
| node | 订阅中的一个代理条目，对应一个 inbound。id 形如 `us-oregon-stable`。一个 agent 最多两个 node：一个 vless，一个 tuic |
| dash | Cloudflare Worker + D1 + 静态页面 |
| admin | dash 中 `role = 'admin'` 的账号，管理一切（对应 chatroom 的 admin） |
| mod | dash 中 `role = 'mod'` 的账号，只能修改分流规则（§6.5），由 admin 指定 |
| period | 计费周期，UTC 自然月，例如 `2026-12` |
| revision | 节点配置版本号。admin 每次修改节点设置时加 1，agent 应用后回报 |

## 3. 总体架构

```mermaid
flowchart LR
  subgraph CF[Cloudflare]
    W[oolong dash<br/>Worker + static assets]
    DB[(D1)]
    W --- DB
  end
  W -- 验证邮件 --> R[Resend]
  B[浏览器<br/>user / admin] -- HTTPS --> W
  C[代理客户端<br/>mihomo / Shadowrocket] -- 拉订阅 --> W
  subgraph VPS[每台 VPS]
    A[oolong]
    X[xray<br/>VLESS+REALITY tcp/443]
    S[sing-box<br/>TUIC udp/443]
    A -- 子进程 + stats gRPC --> X
    A -- 子进程 + stats gRPC --> S
  end
  A -- "POST /api/agent/v1/sync<br/>每 5 分钟，仅出站" --> W
  C -- 代理流量 --> X
  C -- 代理流量 --> S
```

主要决定：

1. **只有 agent → dash 的出站请求。** oolong 在 VPS 上不监听任何端口，所以不占用 443、不需要放行防火墙。即使 dash 被攻破，攻击者也得不到一个进入 VPS 的入口。代价是配置改动要等到下一次同步才生效，默认最多 5 分钟（§4.3）。
2. **一次 sync 请求同时上报用量和拉取配置。** 每个周期只有一次往返，D1 的读写次数也最少。
3. **agent 把 xray 和 sing-box 当作子进程管理**，而不是去 `systemctl restart` 其他 unit。这样只有一个 systemd unit；agent 能直接拿到子进程的报错并显示在 dash 上；agent 不需要 root；也不会和机器上已有的 `xray.service` 冲突。
4. **私钥留在 VPS 上。** REALITY 私钥和 TUIC 证书私钥由 agent 生成，只上报公钥和证书指纹。D1 泄露不会连带泄露节点私钥。
5. **dash 只下发类型化字段**（SNI、端口、dest 等）。xray/sing-box 的配置 JSON 由 agent 自己拼装，从不接收原始 JSON，以限制 dash 被攻破时的影响范围。
6. **配额由 dash 判断，由 agent 执行。** sync 响应中带有每个用户的剩余字节数，所以 dash 暂时不可达时 agent 也能在本地截断超额用户。

---

## 4. oolong agent

### 4.1 配置文件

`/etc/oolong/oolong.yaml`，权限 `0600`，属主 `oolong`：

```yaml
dash: https://dash.example.com
token: ${OOLONG_TOKEN}      # 支持环境变量展开；在 dash 上"添加服务器"时生成
nodes:
  vless: us-oregon-stable   # 可省略，表示本机不跑 vless
  tuic: us-oregon-fast      # 可省略

# 以下都有默认值，一般不需要写
# xray_bin: /usr/local/bin/xray
# singbox_bin: /usr/local/bin/sing-box
# xray_api: 127.0.0.1:10085
# singbox_api: 127.0.0.1:10086
```

除了需求里的"dash 地址 + 两个节点名"之外，还多了一个必需的 `token`，用于向 dash 证明 agent 的身份。
每台 VPS 一个 token，dash 只保存它的 sha256。一台机器泄露只会影响这台机器上的节点。chatroom 现在所有节点共用一个 `PROXY_INTERNAL_TOKEN`，这一点在 oolong 中改掉了。

节点 id 必须匹配 `^[a-z0-9][a-z0-9-]{1,62}$`，全局唯一，创建后不能修改。用户在客户端里看到的显示名（label）在 dash 上修改，默认等于 id，修改它不需要动 agent 的配置。
端口、SNI、dest、short id、启停等其他节点参数都只在 dash 上设置，本地不配置。

### 4.2 进程模型

```
systemd: oolong.service   (User=oolong, AmbientCapabilities=CAP_NET_BIND_SERVICE)
└── oolong
    ├── xray run -c /var/lib/oolong/xray.json
    └── sing-box run -c /var/lib/oolong/sing-box.json
```

- 子进程继承 `CAP_NET_BIND_SERVICE`，可以绑定 443，整个进程树都不需要 root。
- 子进程的 stdout/stderr 加上 `[xray]` / `[sing-box]` 前缀后转发到 journald。agent 在内存中保留最后 50 行，启动失败时把这些输出上报给 dash。
- 子进程意外退出时按指数退避重启（1 秒到 60 秒）。
- oolong 自身退出时，systemd 会连同子进程一起结束（`KillMode=control-group`），然后重新拉起。代价是升级 oolong 时代理会中断几秒钟。

### 4.3 主循环

```mermaid
sequenceDiagram
  participant P as xray / sing-box
  participant A as oolong
  participant D as dash
  participant DB as D1
  loop 本地，每 60 秒
    A->>P: QueryStats(reset=true)
    P-->>A: 每用户上下行增量
    A->>A: pending += 增量；剩余流量用完的用户从配置中移除
  end
  loop 每 interval 秒（默认 300）
    A->>A: 没有在途批次时，把 pending 封成新批次（seq+1）并写入 state.json
    A->>D: POST /api/agent/v1/sync {batch, 节点状态}
    D->>DB: 一个 batch：last_seq、proxy_users、usage_daily、nodes 流量
    D->>DB: 读取节点设置和允许的用户
    D-->>A: {ack_seq, nodes, users(remaining)}
    A->>A: 渲染配置；有变化时：test → 读 stats → 重启 → 健康检查
  end
```

agent 按两种节奏工作：

- **本地，每 60 秒**：读取 stats，累加到 `pending`，在本地执行配额（§4.4）。这一步不访问网络。
- **与 dash 同步，每 `interval` 秒（默认 300 秒）**：在同一个请求里上报用量、拉取配置。

同步必须是自动的。新用户激活、月初解除超额、admin 封禁用户，都是通过同步下发到 VPS 的。拉取配置在 D1 中只读不写，几乎不占免费额度（§6.10）。

dash 不可达时，agent 保留在途批次，下一轮重发；同时继续使用上次的配置运行，并在本地执行配额。

**启动**：每次 sync 成功后，agent 把响应中的节点和用户列表原子写入 `last-sync.json`。启动时如果这个文件存在，先用它渲染配置、启动子进程、执行本地配额，然后再做第一次 sync。
否则 VPS 重启或 oolong 重启时，只要 dash 不可达（包括 D1 当天的额度用完），代理就一直起不来。这个文件中有用户的 UUID，权限与渲染出的配置相同（0600）。

### 4.4 用量统计与幂等上报

**读取**

- 两边都使用 V2Ray 兼容的 `StatsService/QueryStats`，参数 `reset=true`。xray 的服务路径是 `xray.app.stats.command`，sing-box 的是 `v2ray.core.app.stats.command`（需要以 `with_v2ray_api` tag 编译，见 §9.2）。
- 手写 protobuf 编解码，不引入 xray 生成的 pb 代码。只涉及三个消息：请求 `QueryStatsRequest{1: pattern string, 2: reset bool}`，响应 `QueryStatsResponse{1: repeated Stat}`，`Stat{1: name string, 2: value int64}`。gRPC 调用使用传原始字节的 codec。本机可以参考 salmonop 的实现。
- 统计名格式为 `user>>>{uid}>>>traffic>>>uplink`。xray 的 `email` 和 sing-box 的 `name` 字段填用户 id（例如 `02001`）。
  这里不填 UUID，因为 UUID 是登录凭据，而这个字段会出现在日志里；也不填用户名，因为用户名可能被修改。chatroom 现在用 `username@caffeine`，改用户名后统计就会对不上。
- 重启子进程之前一定先读一次 stats，否则上一轮的流量会丢失。这是 salmonop 已经踩过的坑。

**本地状态** `/var/lib/oolong/state.json`

```json
{"seq": 1042, "inflight": {"seq": 1042, "usage": [...]}, "pending": {...}}
```

- 每轮读到的增量先累加到 `pending`。
- 每次同步时，如果没有在途批次（`inflight`），就把 `pending` 封成一个新批次，`seq` 加 1，**先写盘再发送**。
- 收到 `ack_seq >= inflight.seq` 后清空 `inflight`。
- 发送失败时保留 `inflight` 原样，下轮用同一个 seq 重发。在此期间新产生的增量只进入 `pending`，不会混进已经封好的批次。

**dash 端去重**

| 收到的 seq | 处理 |
|---|---|
| `> last_seq` | 记账，返回 `ack_seq = seq` |
| `= last_seq` | 这是重发（上次的响应丢了），不重复记账，直接 ack |
| `< last_seq` | 返回 409 和 `last_seq`。agent 的状态文件丢失或被回滚时会出现这种情况；agent 把计数器设为 `last_seq`，用 `last_seq + 1` 重新封批后再发 |

`agents.last_seq` 上有一个触发器，拒绝任何不增大的更新（§6.2）。D1 的 batch 是一个事务，触发器报错会让整批回滚。所以即使同一个 agent 的两个请求并发到达，也不会重复记账。
触发器报错，说明另一个请求刚刚记了账：dash 重新读取 `last_seq`，等于 seq 时按重发处理，返回 200。这里不能返回 409，否则 agent 会用新的 seq 重发同一批用量，造成重复记账。

**本地执行配额**

sync 响应中每个用户带 `remaining`（字节数，`null` 表示不限）。
agent 计算 `remaining - (inflight + pending 中该用户的用量)`，结果 `<= 0` 时立即把该用户从配置中移除，不等下一次 sync。

超额上限：

- 只有一个 agent 时，用户最多多用 60 秒 × 该用户带宽，例如 60 秒 × 100 Mbps ≈ 750 MB。这个上限由本地检查的周期决定，与同步间隔无关，因为还没上报的用量也会在本地扣减。
- 有多个 agent 时，一个 agent 要等其他 agent 同步之后才能知道那边的用量，所以每多一个 agent，上限再增加 `interval × 带宽`。
- 需要更严格时调小 `interval`，D1 的写入量会随之线性增加（§6.10）。

### 4.5 安全地应用配置

admin 可以远程修改配置，所以一份错误的配置不能让节点挂掉：

1. 渲染到 `xray.new.json`，与当前文件逐字节比较，相同就什么都不做。xray 按扩展名判断配置格式，不接受 `xray.json.new` 这样的文件名。
2. 运行 `xray run -test -c xray.new.json` 或 `sing-box check -c ...`。失败就丢弃新文件，上报错误，继续使用旧配置。
3. 读一次 stats → 停止旧的子进程 → 用 rename 替换配置文件 → 启动子进程。
4. 如果 5 秒内子进程退出，或者 stats API 连不上：恢复 `*.last-good` 并重启，把子进程最后几行输出作为错误上报。端口被占用这类问题只有在启动时才会暴露，所以需要这一步。
5. 成功后把当前文件复制为 `*.last-good`，并上报 `applied_revision`。

dash 据此在节点旁显示三种状态：已应用、等待 agent、失败（附错误原文）。

目前用户的增加和删除也走这套流程，会让该协议上的所有连接断开一次，和 salmonop 的现状相同。
VLESS 客户端会立刻重连。TUIC 客户端要等到 QUIC 空闲超时才发现连接已断开，在这之前请求都没有响应：sing-box 1.14.7 客户端大约 30 秒（2026-12-02 实测）。
P5 计划改进：xray 新增用户时改用 HandlerService 在线添加，不重启。删除用户、修改 SNI 等仍然需要重启，因为在线移除用户不会切断该用户已经建立的连接。

### 4.6 渲染出的配置

**xray（VLESS + REALITY）**

- inbound `vless-in`：监听 `listen`（默认 `0.0.0.0:<port>`）；clients 为 `{id: uuid, email: uid, flow: xtls-rprx-vision}`；`decryption: none`；`realitySettings` 包含 `dest`、`xver`、`serverNames`、`privateKey`、`shortIds`。当 `accept_proxy_protocol` 为 true 时设置 `sockopt.acceptProxyProtocol`（§7 方案 C）。
- inbound `api`：监听 `127.0.0.1:10085`（dokodemo-door），`api.services = [StatsService]`，policy 中开启 statsUserUplink/Downlink。
- outbounds：`direct` 和 `blocked`（blackhole）。routing 有两条规则：`api → api`；`geoip:private → blocked`，用来防止有人借代理访问 VPS 内网或云厂商的元数据地址 169.254.169.254。
  这条规则只匹配 IP 形式的目标。域名目标由 freedom 出站在解析之后拦截，这是 xray 26.11.9 的默认行为（2026-12-02 实测），P3 在测试 VPS 上复验。
- log：`loglevel: warning`，access log 关闭。
- 被阻断的用户直接不出现在 clients 列表里，不再需要 salmonop 那条按用户路由到 blackhole 的规则。

**sing-box（TUIC）**

- inbound `tuic-in`：监听 `listen`（默认 `[::]:<port>`）；users 为 `{name: uid, uuid, password: uuid}`；`congestion_control`；tls 包含 `server_name`、`alpn: [h3]` 以及证书路径。
- route 依次有两条规则：`{action: resolve}`、`{ip_is_private: true, action: reject}`。
  ip 规则只匹配 IP 形式的目标，所以先把域名解析成 IP。少了第一条，客户端用 `localhost` 这样的域名就能访问 VPS 内网（2026-12-02 实测）。
  sing-box 1.11 引入了 rule action，旧的 block outbound 在 1.13 中已被移除。oregonop 生成的配置里没有这些规则，需要补上。
- `experimental.v2ray_api`：监听 `127.0.0.1:10086`，`stats.users` 列出所有用户的 uid。

两个 stats API 端口默认不同（10085 和 10086）。salmonop 和 oregonop 的默认值都是 10085，同机部署时需要手工错开；oolong 不再有这个问题。

### 4.7 本地密钥

| 文件 | 生成方式 | 上报给 dash |
|---|---|---|
| `reality.key` | 首次启动时用 Go 标准库 `crypto/ecdh` 生成 X25519 密钥，base64url 编码 | `public_key` |
| `tuic.crt`、`tuic.key` | SNI 由 dash 下发，所以在第一次收到 `server_name` 时用 `crypto/x509` 自签 ECDSA P-256 证书，CN 和 SAN 为该 SNI，有效期 10 年。之后 SNI 改变也不重新生成：客户端用指纹固定证书或者跳过验证，不校验证书中的名字 | `cert_sha256` |

- 迁移时可以在首次启动前放入旧的私钥和证书，这样连手工配置的 legacy 客户端也不用改。
- 轮换：删除文件后重启 oolong。dash 收到新公钥后订阅内容自动更新，客户端刷新订阅即可。
- short id 不是秘密（它会写进订阅），由 dash 生成，admin 可以在网页上重新生成。

### 4.8 文件布局

```
/usr/local/bin/oolong
/usr/local/bin/xray            官方 release
/usr/local/bin/sing-box        需要 with_v2ray_api，见 §9.2
/etc/oolong/oolong.yaml        0600 oolong:oolong
/var/lib/oolong/               0700 oolong:oolong（systemd StateDirectory）
  state.json     last-sync.json
  reality.key  tuic.crt  tuic.key
  xray.json      xray.json.last-good
  sing-box.json  sing-box.json.last-good
```

oolong 只写自己的目录，不会动 `/usr/local/etc/xray/config.json` 或 `/etc/sing-box/`。

### 4.9 systemd unit

```ini
[Unit]
Description=oolong proxy node agent
After=network-online.target
Wants=network-online.target

[Service]
User=oolong
ExecStart=/usr/local/bin/oolong -c /etc/oolong/oolong.yaml
Restart=always
RestartSec=5
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
StateDirectory=oolong
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
```

token 放在 `oolong.yaml` 中（0600），或者通过 `EnvironmentFile=` 提供 `OOLONG_TOKEN`，不要写在 unit 文件里。2026-10 的安全检查中，cloudflared 的 token 就是因为写在 unit 里而泄露的。

### 4.10 安全边界

- agent 只启动两个固定路径的二进制，参数也是固定的。dash 下发的值只会进入 JSON 字段，并且在 agent 端校验：端口在 1–65535；SNI 是合法域名；dest 是 `host:port`；short id 是 0–16 位 hex；xver 只能是 0、1、2。
- dash 被攻破的最坏后果：攻击者能修改 SNI、dest、端口，能增删用户，也就是控制谁可以使用代理。但拿不到 VPS 的 shell，也拿不到节点私钥。
- token 泄露后在 dash 上轮换，旧 token 立即失效。

---

## 5. Agent ↔ Dash 协议

`POST /api/agent/v1/sync`，请求头 `Authorization: Bearer <token>`，请求体为 JSON。

**请求**

```json
{
  "versions": {"agent": "0.1.0", "xray": "26.10.21", "singbox": "1.14.4"},
  "batch": {
    "seq": 1042,
    "usage": [
      {"node": "us-oregon-stable", "uid": "02001", "up": 1048576, "down": 73400320}
    ]
  },
  "nodes": [
    {"id": "us-oregon-stable", "protocol": "vless", "public_key": "base64url...",
     "applied_revision": 7, "error": null},
    {"id": "us-oregon-fast", "protocol": "tuic", "cert_sha256": "ab12...",
     "applied_revision": 3,
     "error": "sing-box: listen udp [::]:443: bind: address already in use"}
  ]
}
```

没有待上报的用量时省略 `batch`。

**响应 200**

```json
{
  "ack_seq": 1042,
  "interval": 300,
  "nodes": [
    {"id": "us-oregon-stable", "status": "on", "revision": 7, "port": 443,
     "vless": {"listen": null, "server_names": ["example.com"],
               "dest": "127.0.0.1:8443", "xver": 1,
               "short_ids": ["6ba85179e30d4fc2"], "accept_proxy_protocol": false}},
    {"id": "us-oregon-fast", "status": "on", "revision": 3, "port": 8443,
     "tuic": {"listen": null, "server_name": "example.com",
              "congestion_control": "bbr"}}
  ],
  "users": [
    {"uid": "02001", "uuid": "8f1c...", "remaining": 32212254720},
    {"uid": "legacy-1", "uuid": "fc4c...", "remaining": null}
  ]
}
```

- `port` 是客户端连接的端口，会写进订阅。`listen` 是 agent 实际绑定的地址，为 `null` 时 xray 取 `0.0.0.0:<port>`，sing-box 取 `[::]:<port>`（§4.6）。只有方案 C（§7）中两者才不同。
- 节点 `status` 为 `off` 时 agent 停掉对应的 inbound；为 `test` 时 agent 正常运行它，但只有 admin 的订阅里会出现这个节点，方便上线前自测。
- 节点缺少必填字段时（vless 缺 `server_names`/`dest`，tuic 缺 `server_name`），dash 不允许把它设为 `test` 或 `on`。

**dash 的处理顺序**

1. 用 `sha256(token)` 查找 agent，找不到返回 401。
2. **认领节点**：请求中的节点 id 不存在时，创建它（`status = 'off'`，归属这个 agent，label 等于 id，`port` 为 443，协议设置取默认值，与 admin 新建节点时相同）。admin 启用之前会在网页上修改。admin 也可以预先在网页上创建同名节点，agent 首次 sync 时会认领。节点已属于另一个 agent 时，不下发这个节点，也不记录它的状态，并在响应的 `errors`（字符串数组，写明节点 id）中报错，防止被冒领。
3. **记账**（有 batch 时）：一个 D1 batch，依次执行：更新 `agents.last_seq`；累加 `proxy_users`；按用户和日期 upsert `usage_daily`（同一用户在不同节点上的用量合并为一行）；累加 `nodes` 的本月流量。如果触发器报 `stale_seq`，按 §4.4 的表格处理。
4. **记录状态**：`last_seen_at`、各组件版本、`last_ip`（取 `CF-Connecting-IP`）；每个节点的 `public_key`、`cert_sha256`、`applied_revision`、`error`。除 `last_seen_at` 外，这些字段只在变化时才写。节点的 `address` 为空时，用 `CF-Connecting-IP` 填充。注意：如果 VPS 优先走 IPv6 出站，这里会填入 IPv6 地址，admin 需要确认一下。
5. **返回**：这个 agent 名下的所有节点（包括 `off` 的），以及允许使用代理的用户列表。

**允许的用户** = 已激活代理，且账号未禁用，且未被手动封禁，且本期未超额。所有节点共用这一份列表。

**其他状态码**：400 表示请求不合法（§6.9）；401 表示 token 无效；409 表示 seq 落后（§4.4），响应体为 `{"last_seq": 1041}`；426 表示 agent 版本低于 `min_agent_version`，此时 agent 记录日志，并继续使用上次的配置运行。

`min_agent_version` 存在 `settings` 表中，没有这一项就不检查。版本按 `x.y.z` 逐段比较数字（`0.10.0` 大于 `0.9.0`）；不是 `x.y.z` 形式的版本（例如测试构建的 `dev-<commit>`）不检查。

---

## 6. oolong dash

### 6.1 技术栈与配置

技术栈与 chatroom 相同：Hono + D1 + Workers static assets，页面用原生 HTML/JS。认证代码直接从 chatroom 移植。

依赖：`hono`、`bcryptjs`、`otplib`、`qrcode`，都是 chatroom 已经在用的。
去掉 `jose`：会话改用不透明的 session id，2FA 第二步的临时票据用 WebCrypto HMAC 签名，大约 10 行代码。
去掉 `cookie`：Hono 自带 cookie 工具。

配置分为三层：

| 层 | 内容 | 修改方式 |
|---|---|---|
| `wrangler.toml` 的 `[vars]` | `SITE_NAME`、`MAIL_FROM`、`SOURCE_URL`（页脚源码链接，§9.3）、`TURNSTILE_SITE_KEY`（可选） | 部署时设置 |
| secrets | `ENCRYPTION_KEY`（加密 TOTP 密钥）、`RESEND_API_KEY`、`TURNSTILE_SECRET_KEY`（可选） | `wrangler secret put` |
| D1 `settings` 表 | `signup_mode`、`default_quota_bytes`（默认 50 GiB）、`notice`、`show_ranking`、`sync_interval`（默认 300）、`min_agent_version`（默认不检查，§5） | admin 在网页上修改 |

### 6.2 数据模型

```sql
CREATE TABLE users (
  id             TEXT PRIMARY KEY,   -- migrated: chatroom uid; new: 'u' + 10 random base32
  username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email          TEXT UNIQUE COLLATE NOCASE,
  email_verified INTEGER NOT NULL DEFAULT 0,
  password_hash  TEXT,               -- bcrypt; NULL = cannot log in
  role           TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'mod', 'admin')),
  totp_secret    TEXT,               -- AES-GCM(ENCRYPTION_KEY), chatroom format
  totp_enabled   INTEGER NOT NULL DEFAULT 0,
  recovery_codes TEXT,               -- JSON array of sha256(code + id + secret)
  totp_failures  INTEGER NOT NULL DEFAULT 0,  -- attempts since last success (§6.4)
  totp_locked_until INTEGER,         -- ms epoch; no code is checked before it
  disabled       INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL
);

CREATE TABLE sessions (
  id_hash    TEXT PRIMARY KEY,       -- sha256 of the cookie value
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip         TEXT,
  user_agent TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Signup, email change and password reset links share one table.
CREATE TABLE email_tokens (
  token_hash TEXT PRIMARY KEY,
  purpose    TEXT NOT NULL CHECK (purpose IN ('signup', 'email', 'reset')),
  user_id    TEXT,                   -- NULL for signup
  email      TEXT NOT NULL,
  payload    TEXT,                   -- signup: JSON {username, password_hash, invite}
  expires_at INTEGER NOT NULL
);

CREATE TABLE invites (
  code       TEXT PRIMARY KEY,
  created_by TEXT NOT NULL,
  used_by    TEXT,
  created_at INTEGER NOT NULL,
  used_at    INTEGER
);

CREATE TABLE proxy_users (
  user_id     TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  uuid        TEXT NOT NULL UNIQUE,
  sub_token   TEXT NOT NULL UNIQUE,
  quota_bytes INTEGER,               -- NULL = unlimited
  period      TEXT NOT NULL,         -- 'YYYY-MM' that up/down_bytes belong to
  up_bytes    INTEGER NOT NULL DEFAULT 0,
  down_bytes  INTEGER NOT NULL DEFAULT 0,
  blocked     INTEGER NOT NULL DEFAULT 0,  -- manual block only; quota block is derived
  created_at  INTEGER NOT NULL
);

CREATE TABLE agents (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  last_seq     INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER,
  last_ip      TEXT,
  versions     TEXT,                 -- JSON {agent, xray, singbox}
  created_at   INTEGER NOT NULL
);

-- A replayed or reordered usage batch must abort the whole D1 batch.
CREATE TRIGGER agents_seq_monotonic
BEFORE UPDATE OF last_seq ON agents
WHEN NEW.last_seq <= OLD.last_seq
BEGIN
  SELECT RAISE(ABORT, 'stale_seq');
END;

CREATE TABLE nodes (
  id               TEXT PRIMARY KEY, -- 'us-oregon-stable', immutable
  agent_id         TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  protocol         TEXT NOT NULL CHECK (protocol IN ('vless', 'tuic')),
  label            TEXT NOT NULL,    -- name shown in clients
  status           TEXT NOT NULL DEFAULT 'off' CHECK (status IN ('off', 'test', 'on')),
  address          TEXT,             -- host clients dial; NULL until known
  port             INTEGER NOT NULL,
  settings         TEXT NOT NULL,    -- JSON, protocol-specific (see §5)
  sort             INTEGER NOT NULL DEFAULT 0,
  revision         INTEGER NOT NULL DEFAULT 1,
  public_key       TEXT,             -- reported by agent (vless)
  cert_sha256      TEXT,             -- reported by agent (tuic)
  applied_revision INTEGER,
  last_error       TEXT,
  -- Monthly node totals, rolled over like proxy_users (§6.3). VPS
  -- providers meter traffic per server, so admins need this even
  -- though usage_daily is per user only.
  period           TEXT,
  up_bytes         INTEGER NOT NULL DEFAULT 0,
  down_bytes       INTEGER NOT NULL DEFAULT 0,
  updated_at       INTEGER NOT NULL
);

-- Per user, not per node: one written row per active user per sync.
-- No secondary index, so each write costs one row (§6.10).
CREATE TABLE usage_daily (
  user_id TEXT NOT NULL,
  day     TEXT NOT NULL,             -- 'YYYY-MM-DD', UTC
  up      INTEGER NOT NULL DEFAULT 0,
  down    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
) WITHOUT ROWID;

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY,
  actor_id   TEXT NOT NULL,
  action     TEXT NOT NULL,          -- 'node.update', 'user.quota', 'agent.rotate', ...
  target     TEXT,
  detail     TEXT,                   -- JSON before/after
  created_at INTEGER NOT NULL
);
```

所有时间戳都是毫秒级的 Unix 时间。

与 chatroom 相比：

- `proxy_nodes` 拆成了 `agents` 和 `nodes`。密钥由 agent 生成并上报，D1 里只存公钥。
- 去掉了 `proxy_checkins` 和 static/dynamic 两套配额，每个用户只有一个配额。
- 去掉了 `proxy_usage_history`，月度历史由 `usage_daily` 聚合得到。`usage_daily` 只按用户和日期记录，不区分节点；节点只在 `nodes` 上保留本月总流量。
- 去掉了 `oats`（chatroom 专用）。
- `pending_registrations`、`email_verifications`、`password_resets` 合并为 `email_tokens`。
- chatroom 线上的 `proxy_nodes.protocol` 列不在任何 migration 文件里，说明线上 schema 已经和 migrations 不一致。oolong 的 schema 必须完全由 migrations 生成。

### 6.3 配额与计费周期

不使用定时任务。每次写入都带上当前周期：

```sql
UPDATE proxy_users SET
  up_bytes   = CASE WHEN period = ?1 THEN up_bytes   + ?2 ELSE ?2 END,
  down_bytes = CASE WHEN period = ?1 THEN down_bytes + ?3 ELSE ?3 END,
  period     = ?1
WHERE user_id = ?4;
```

SQLite 计算 SET 中的各个表达式时看到的都是旧值，所以 CASE 里的 `period` 是更新前的周期。

读取时：

- `used = (period == 当前周期) ? up_bytes + down_bytes : 0`
- `over_quota = quota_bytes IS NOT NULL AND used >= quota_bytes`
- `remaining = quota_bytes - used`

一个用户在新的一个月里第一次被读取时，用量自然就是 0，不需要月初去重置任何东西。
计费周期使用 UTC 自然月，与 chatroom 一致。如果想改成某个时区，只需要改一个常量（见 §13）。

### 6.4 账号体系

从 chatroom 移植，并做了以下调整：

- **注册**：`signup_mode` 可以是 `closed`、`invite`（默认）或 `open`。注册一律需要邮箱验证链接；`invite` 模式还要求填写邀请码。
- **登录**：用户名或邮箱加密码。如果开启了 2FA，就签发一个 5 分钟有效的 HMAC 票据，用户在第二步输入 TOTP 码或恢复码。
- **会话**：cookie 名为 `__Host-session`（Secure、HttpOnly、SameSite=Lax），值为 32 字节随机数；D1 中只存它的 sha256；有效期 7 天。提供会话列表和撤销功能（移植 chatroom 的 sessions 页面）。
- **2FA**：TOTP 加 10 个恢复码，算法与 chatroom 相同，迁移过来的数据可以直接使用。
- **2FA 尝试次数**：所有校验 TOTP 码或恢复码的地方（登录第二步、重置密码、关闭 2FA）共用 `users.totp_failures`。
  - 校验之前，先用一条带条件的 UPDATE 占用一次尝试。条件是 `totp_locked_until` 为 NULL 或者已经过去；没有行被更新，说明正在锁定，直接拒绝，不做校验。
  - 占用时，锁已经过期的，计数从 1 重新开始，否则加 1。计数到 5 时，同时把 `totp_locked_until` 设为 15 分钟之后。
  - 校验成功时，计数清零，锁清空。校验失败时不再写。第 5 次尝试仍然会被校验，成功了也会解锁。
  - 每次尝试写 1 次 D1，成功时再写 1 次。2FA 登录很少，对 §6.10 的写入额度没有影响。
  - 必须先占用、再校验。先校验、后记录时，并发的请求都读到"未锁定"，一批并发请求有多少个，就能试多少次（2026-12-02 审查发现）。
  - 不限制次数的话，一张 5 分钟有效的票据可以无限次尝试，拿到密码的人能在几分钟内暴力猜出 6 位码。
- **关闭 2FA**：需要当前密码，加上 TOTP 码或恢复码。只凭会话和密码不能关掉 2FA。
- **admin 和 mod 必须开启 2FA** 才能访问 `/api/admin/*` 和 `/api/mod/*`，否则返回 403 并提示开启。admin 可以修改所有节点的配置，mod 的规则影响所有用户，所以这一条不能省。
- **其他**：修改密码、修改邮箱、忘记密码都移植自 chatroom。配置了 `TURNSTILE_SECRET_KEY` 时，注册、登录、找回密码都要过 Turnstile。
- **密码哈希**：bcrypt，cost 10，与迁移过来的哈希兼容。bcrypt 是整个 dash 中唯一耗 CPU 的操作，所以必须先通过 Turnstile 校验，再计算 bcrypt（chatroom 已经是这个顺序）。见 §6.10。

**与 chatroom 兼容的格式**

迁移过来的数据必须能直接使用，所以下面这些格式必须与 chatroom 完全一致。来源是 `lachsargument/chatroom` 的 `src/utils/security.ts`、`src/routes/auth.ts`、`src/routes/user.ts`。

| 数据 | 格式 |
|---|---|
| `password_hash` | bcryptjs 生成的 `$2b$10$...`，用 `bcrypt.compare` 校验 |
| `totp_secret` | `hex(iv) + ":" + hex(ciphertext)`。算法 AES-256-GCM，iv 为 12 字节随机数，密钥为 `SHA-256(UTF-8(ENCRYPTION_KEY))`；ciphertext 包含 WebCrypto 附加在末尾的 tag。明文是 otplib `generateSecret()` 生成的 base32 字符串 |
| TOTP | SHA-1，6 位，周期 30 秒；校验时允许前后各 1 个周期（otplib `window: 1`）。otpauth URI 的 issuer 改用 `SITE_NAME`，chatroom 用的是 `coffeeroom`，这只影响新绑定的设备 |
| 恢复码 | 共 10 个，格式 `xxxxx-xxxxx`（两段各 5 个十六进制字符）。存储为 JSON 数组，每个元素是 `hex(SHA-256(code + user_id + 明文 totp_secret))`。用掉的码从数组中删除 |

### 6.5 订阅

| 路径 | 输出 |
|---|---|
| `/sub/{token}` | 按 User-Agent 自动选择格式：clash、mihomo、stash 返回 mihomo YAML，其他返回 base64 URI 列表。用户页面上默认展示这个链接 |
| `/sub/{token}/mihomo` | Clash Meta YAML |
| `/sub/{token}/uri` | base64 编码的 URI 列表（Shadowrocket、v2rayN、NekoBox、Hiddify） |
| `/sub/{token}/shadowrocket` | 与 `/uri` 相同，保留它是为了让迁移过来的旧链接继续可用 |

- 订阅包含 `status = 'on'` 的节点；admin 自己的订阅还包含 `status = 'test'` 的节点。
- 缺少 `address`、`public_key` 或 `cert_sha256` 的节点会被跳过。
- 超额或被封禁的用户仍然能拉到订阅，这样客户端可以显示用量。账号被禁用时返回 404。
- 响应头：`Subscription-Userinfo: upload=..; download=..; total=..; expire=0`（不限流量时 `total=0`）、`Profile-Update-Interval: 12`、`Content-Disposition`（文件名取 `SITE_NAME`）。

**mihomo 模板**：分流规则、代理组和 DNS 配置从 chatroom `proxy.ts` 的硬编码字符串移到 `dash/templates/mihomo.yaml`，在构建时打包进 Worker。
模板中用一个占位符表示节点列表。这个文件是默认模板。

模板可以在网页上修改，不用重新部署。模板中有三种占位符，每个占位符单独占一行，展开后的每一行都沿用它的缩进：

- `{{proxies}}`：各节点的条目，放在 `proxies:` 下面，恰好一次。
- `{{node-names}}`：每个节点一行 `- "label"`，用在代理组里，次数不限。
- `{{rules}}`：分流规则，恰好一次。


- **admin 改整个模板**（`/admin/template`）。修改后的模板存在 `settings` 表的 `mihomo_template` 中；没有这一项时用打包的默认模板。"恢复默认"就是删除这一项。保存时检查 `{{proxies}}` 和 `{{rules}}` 各恰好出现一次，模板不超过 64 KiB。
- **mod 和 admin 改分流规则**（`/mod/rules`）。规则存在 `settings` 表的 `mihomo_rules` 中，一行一条，例如 `DOMAIN-SUFFIX,openai.com,PROXY`，插在模板的规则占位符处，排在模板自带的规则之前。
  - 每行输出为 `- ` 加上 `JSON.stringify(行)`，所以规则写不出别的 YAML 结构。mod 改不了 `proxies`、`proxy-groups`、`dns` 等其他部分，也就加不了新代理，只能把流量分到模板中已有的代理组。
  - 保存时检查：不超过 2000 行、64 KiB；每行不为空、不含控制字符，至少有两个逗号。规则的类型和目标是否有效，Worker 不检查。
- Worker 中没有 YAML 解析器，模板或规则写错了不一定会被拦下。两个页面都提供"用我的订阅预览"，保存前先看一眼生成的结果。
- 每次保存和恢复默认都写入 `audit_log`，记录修改人、时间、修改前后的全文。
- 模板和规则只影响 mihomo YAML，URI 列表没有规则。
节点 label 用 `JSON.stringify` 输出（JSON 字符串同时也是合法的 YAML 双引号字符串），防止有人通过 label 注入 YAML。

**每个节点的输出**

- vless：与 chatroom 相同，包括 `flow: xtls-rprx-vision`、`reality-opts`（public-key 和 short-id）、`client-fingerprint: chrome`、`packet-encoding: xudp`。
- tuic：mihomo 格式中用 `fingerprint: <cert_sha256>` 固定证书，取代 chatroom 现在的 `skip-cert-verify: true`（mihomo 1.19.34 支持，格式与 agent 上报的 `cert_sha256` 相同，2026-12-02 确认）。URI 格式没有固定证书的字段，只能使用 `allow_insecure=1`。

### 6.6 用户页面 `/proxy`

以 chatroom 的 `public/user/proxy.html` 为基础：

- **未激活**：显示"激活"按钮，激活后获得 `default_quota_bytes` 的配额。
- **配额**：进度条（已用 / 配额）、下次重置日期；超额时显示提示。
- **订阅**：一键复制自动识别格式的链接，同时列出 mihomo 和 URI 两个显式链接；提供 Shadowrocket 导入按钮（`sub://` + base64），以及一个点击后才生成的二维码，方便手机扫码导入；"重置 token"按钮需要二次确认。
- **用量**：本月每日柱状图（用内联 SVG 绘制，不引入图表库）；最近 12 个月的用量表。
- **公告**：admin 设置的纯文本，其中的 URL 自动转成链接。用来放客户端下载地址等内容，取代 chatroom 里硬编码的 FlClash 说明。
- **排行榜**：只有 `show_ranking` 开启时才显示，默认关闭。它会暴露其他用户的用户名和用量，对一个可复用的系统来说，这应该由部署者决定。

### 6.7 Operator 页面

- **`/admin/servers`**
  - agent 列表：在线状态（最近一次 sync 距今小于 3 × interval 即为在线）、各组件版本、最近 IP。
  - "添加服务器"：输入名称后生成 token，token 只显示一次，同时给出安装命令。
  - 每个 agent 支持轮换 token 和删除。
  - 每个 agent 下列出它的节点，可以编辑：label、状态（off/test/on）、address、port；vless 的 `server_names`、`dest`、`xver`、short id（可重新生成）、`listen`、`accept_proxy_protocol`；tuic 的 `server_name`、`congestion_control`。
  - 每个节点显示同步状态（已应用 / 等待 agent / 失败及错误原文），以及本月流量。
- **`/admin/users`**：在 chatroom 管理表格的基础上扩展，包括用户名、邮箱、角色（可以把用户设为 mod 或撤销）、是否开启 2FA、配额（以 GB 输入）、已用流量、封禁开关、禁用账号、重置订阅 token、代用户激活。
- **`/admin/invites`**：创建、撤销、查看邀请码。
- **`/admin/settings`**：§6.1 中第三层的所有设置项。
- **`/admin/template`**：编辑 mihomo 模板（§6.5），带预览和恢复默认。
- **`/mod/rules`**：编辑分流规则（§6.5），带预览。mod 和 admin 都能用，这是 mod 唯一能进入的管理页面。
- **`/admin/audit`**：最近 200 条操作记录。

admin 的每一次写操作，都在同一个 D1 batch 里写入 `audit_log`。修改节点配置时同时把 `revision` 加 1。

### 6.8 API 一览

| 方法和路径 | 认证 | 用途 |
|---|---|---|
| `GET /sub/:token[/mihomo\|uri\|shadowrocket]` | sub token | 订阅 |
| `GET /api/config` | 无 | 页面需要的公开配置：`SITE_NAME`、`SOURCE_URL`、Turnstile site key、`signup_mode` |
| `POST /api/auth/signup`、`GET /auth/verify` | Turnstile | 注册、验证邮箱 |
| `POST /api/auth/login`、`POST /api/auth/login/2fa`、`POST /api/auth/logout` | Turnstile | 登录、登出 |
| `POST /api/auth/forgot`、`POST /api/auth/reset` | Turnstile | 找回密码 |
| `GET /api/me`；`POST /api/me/password`、`/api/me/email` | 会话 | 账号信息 |
| `POST /api/me/2fa/{setup,enable,disable}`；`GET/DELETE /api/me/sessions` | 会话 | 2FA、会话管理 |
| `GET /api/me/proxy`；`POST /api/me/proxy/{activate,reset-token}` | 会话 | 代理账号 |
| `GET /api/me/usage` | 会话 | 每日和每月用量 |
| `GET/PATCH /api/admin/users[/:id]`；`POST /api/admin/users/:id/reset-token` | admin + 2FA | 用户管理 |
| `GET/POST/DELETE /api/admin/invites` | admin + 2FA | 邀请码 |
| `GET/POST/DELETE /api/admin/agents`；`POST /api/admin/agents/:id/rotate` | admin + 2FA | 服务器管理 |
| `GET/POST/PATCH/DELETE /api/admin/nodes[/:id]` | admin + 2FA | 节点管理 |
| `GET/PUT /api/admin/settings`；`GET /api/admin/audit` | admin + 2FA | 设置、审计日志 |
| `GET/PUT/DELETE /api/admin/template`；`POST /api/admin/template/preview` | admin + 2FA | mihomo 模板（§6.5）。GET 返回当前模板和它是不是默认的；DELETE 恢复默认；preview 用请求中的模板和自己的订阅生成 YAML，不保存 |
| `GET/PUT /api/mod/rules`；`POST /api/mod/rules/preview` | mod 或 admin + 2FA | 分流规则（§6.5） |
| `POST /api/agent/v1/sync` | agent token | §5 |

### 6.9 安全

- **XSS**：chatroom 的 `admin/proxy.html` 和 `user/proxy.html` 都把用户名直接拼进 `innerHTML`，存在 XSS。新页面只用 `textContent` 或经过转义的 helper 构建 DOM。设置 CSP `default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`（二维码是 `data:` 图片）；配置了 Turnstile 时，`script-src` 和 `frame-src` 再允许 `https://challenges.cloudflare.com`。所有脚本都放在独立文件里；chatroom 中的内联主题脚本也要移到文件中。
- **CSRF**：cookie 使用 SameSite=Lax；所有修改状态的 API 都要求 `Content-Type: application/json`，并且 `Origin` 必须与本站一致。
- **token 存储**：sub token 是 192 位随机数，明文存储，因为用户需要反复查看它（与 chatroom 相同，迁移也需要）。agent token、session id 和邮件链接 token 都只存 sha256。
- **agent 端点**：只接受 token 认证，不读取 cookie。所有字段都要校验：用量必须是非负整数；单条记录不超过 10 TB；数组长度有上限；未知的 uid 直接忽略。校验不通过时返回 400，不记账，也不记录任何状态。
- **日志**：任何时候都不在日志中输出 sub token、agent token 或 UUID。
- **限速**：主要依靠 Turnstile；需要时可以加 Workers Rate Limiting binding（P5）。

### 6.10 在 Cloudflare 免费版上运行

结论：**免费版够用**，前提是满足两点：同步间隔用默认的 300 秒；Turnstile 校验放在 bcrypt 之前。
真正需要盯着的是 D1 每天的写入额度，而不是 CPU。

**CPU：免费版每次请求 10 ms**

等待 D1 和 fetch 的时间不计入 CPU 时间，所以大多数请求都远低于这个限制：

| 请求 | CPU | 说明 |
|---|---|---|
| 登录、注册、修改密码、重置密码 | 约 50 ms | bcryptjs cost 10 在 Apple M4 上实测每次校验 49 ms，Cloudflare 服务器的单核大概更慢 |
| agent sync | < 2 ms | 解析 JSON、绑定 SQL 参数；D1 的等待时间不计 |
| 订阅 | < 1 ms | 拼接字符串 |
| TOTP 校验、AES-GCM 解密 | < 1 ms | |
| 二维码 | 几 ms | 只在用户点击时生成 |
| 页面和静态资源 | 0 | 由 Workers static assets 直接返回，不调用 Worker |

所以只有 bcrypt 会超过 10 ms。chatroom 在免费版上没出问题，是因为 Cloudflare 允许 Worker 偶尔超出 CPU 限制，只有持续超出才会被终止（返回 1102）。登录本来就很少，正好落在这个容忍范围内。

需要防范的是有人刷登录接口：每次尝试都要跑 50 ms 的 bcrypt，会持续超限。所以必须先过 Turnstile 再算 bcrypt。
如果 Workers 的 observability 日志中出现 `exceededCpu`，就该考虑升级到付费版了。

替代方案都不划算：

- 改用 WebCrypto 的 PBKDF2-SHA256（10 万次迭代）：M4 上实测 7 ms，到了 Cloudflare 服务器上也就勉强够 10 ms。而且要同时维护两种哈希算法，并在登录时把旧哈希重新计算一遍。
- 把 bcrypt 的 cost 降到 8：M4 上 12 ms，仍然超限，同时哈希强度降为原来的四分之一。

**D1：免费版每天写入 10 万行、读取 500 万行**

一旦超出额度，当天剩下的时间里所有 D1 查询都会失败，直到 UTC 零点：登录、订阅、sync 全部不可用。
代理本身不受影响，agent 会继续使用上次的配置，未上报的用量保留在本地，不会丢失。

设 k 为一个同步周期内有流量的用户数，n 为用户总数。每次同步（默认每 300 秒一次）的开销：

| | 行数 |
|---|---|
| 写入 | 1（agents）+ k（proxy_users）+ k（usage_daily）+ 节点数（nodes） |
| 读取 | 约 n + 4 |

以 1 个 agent、2 个节点、k = 20、n = 100 为例：

- 每天写入约 43 × 288 ≈ 1.2 万行，占免费额度的 12%。
- 每天读取约 104 × 288 ≈ 3 万行，占免费额度的 0.6%。
- 如果按 60 秒同步，每天写入约 43 × 1440 ≈ 6.2 万行，已经超过一半。所以默认值定为 300 秒。

**已经做的取舍**（2026-12-01 决定）：每日用量只按用户和日期记录，不区分节点。这样一个同时使用两个节点的用户每次只写一行。每日用量表本身保留。

**如果写入还是不够**：调大 `sync_interval`。这不损失任何功能，单 agent 时配额判断也不会变松（§4.4）。代价是网页上的配置改动和用量数字都更新得更慢。

如果有 5 台以上的服务器，或者有几百个活跃用户，直接上 Workers Paid（每月 5 美元，包含每月 5000 万行 D1 写入），不必再做以上取舍。

---

## 7. 与 VPS 上现有 HTTPS 服务共存

### 7.1 端口

| 端口 | 可能的占用者 |
|---|---|
| tcp/443 | 已有站点（Caddy、nginx、Traefik），或者 xray VLESS |
| udp/443 | 已有站点的 HTTP/3（**Caddy 默认开启**；nginx 需要配置 `listen 443 quic`），或者 TUIC |
| tcp/80 | 站点的 ACME HTTP-01 验证和 HTTPS 跳转；oolong 不使用这个端口 |
| 127.0.0.1:10085 和 10086 | xray 和 sing-box 的 stats API |

oolong 本身不监听任何端口。

### 7.2 怎么选

| 情况 | 方案 |
|---|---|
| 机器上没有网站 | A |
| 有网站，并且可以让 xray 接管 tcp/443 | **B（推荐）**，oregon 现在就是这样部署的 |
| 443 上有很多服务或容器，或者不希望 xray 重启时网站也中断 | C |
| 完全不想改动现有网站的配置 | D |
| 网站只通过 Cloudflare Tunnel 或 CDN 对外提供 | A（这种情况下网站不占用入站的 443） |

### 7.3 方案 A：独占 443

vless 使用 tcp/443，`server_names` 填一个外部站点，`dest` 填该站点的 `:443`；tuic 使用 udp/443。

需要注意：被借用的 SNI 解析出来的 IP 不是你的 VPS，这是 REALITY 一个已知的、可以被关联识别的特征。能用方案 B 时优先用 B。

### 7.4 方案 B：REALITY 回落到本机站点（steal-self）

```
tcp/443 ─► xray（VLESS+REALITY，server_names = example.com）
            ├─ 通过认证的连接 → 代理
            └─ 其他所有连接（浏览器、扫描器、ACME）
                 → 原样转发到 127.0.0.1:8443，并加上 PROXY v1 头（xver = 1）
                     ▼
               Caddy 或 nginx，监听 127.0.0.1:8443（proxy_protocol + 真实证书）
                     ▼
               站点后端

tcp/80  ─► Caddy 或 nginx（HTTP-01 验证 + 跳转到 HTTPS）
udp/443 ─► sing-box TUIC（前提是站点没有开启 HTTP/3；否则 TUIC 改用其他 UDP 端口）
```

dash 上的节点设置：`server_names = ["example.com", "www.example.com"]`，`dest = "127.0.0.1:8443"`，`xver = 1`，`port = 443`。

**Caddy**（示例，请以 oregon 上实际在用的 Caddyfile 为准）：

```caddyfile
{
	servers :8443 {
		listener_wrappers {
			proxy_protocol {
				allow 127.0.0.1/32
			}
			tls
		}
		# No HTTP/3: it would bind udp/8443 and collide with TUIC.
		protocols h1 h2
	}
}

http://example.com {
	redir https://example.com{uri} permanent
}

https://example.com:8443 {
	reverse_proxy 127.0.0.1:8787
}
```

**nginx**：

```nginx
server {
    listen 127.0.0.1:8443 ssl proxy_protocol;
    http2 on;
    server_name example.com;
    ssl_certificate     /etc/letsencrypt/live/example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/example.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    set_real_ip_from 127.0.0.1;
    real_ip_header proxy_protocol;
    location / { proxy_pass http://127.0.0.1:8787; }
}

server {
    listen 80;
    server_name example.com;
    location /.well-known/acme-challenge/ { root /var/www/certbot; }
    location / { return 301 https://$host$request_uri; }
}
```

**注意事项**

- xray 是 443 的唯一入口，所以 xray 重启时网站会中断 1–2 秒。目前用户增删也会触发重启（§4.5）；P5 之后只有修改配置和封禁用户时才需要重启。如果不能接受，请使用方案 C。
- 反过来，网站挂掉时 REALITY 握手也会失败，因为 dest 必须可达。
- dest 端必须支持 TLS 1.3 和 X25519。Caddy 和 nginx（OpenSSL ≥ 1.1.1）默认都满足。
- `server_names` 中的每个域名都必须被本机站点的证书覆盖，并且 DNS 直接解析到这台 VPS，不能开启 Cloudflare 的橙色云代理。
- 站点日志中的真实客户端 IP 来自 PROXY 头，只能信任 127.0.0.1 发来的 PROXY 头。
- 不要对公网开放 tcp/8443。上面的 nginx 示例只绑定了 127.0.0.1；Caddy 示例监听所有网卡，需要用防火墙或安全组挡住。

### 7.5 方案 C：在 443 前面按 SNI 分流

```
tcp/443 ─► nginx stream（ssl_preread 读取 SNI）
            ├─ SNI = proxy.example.com → 127.0.0.1:4443 xray（附 PROXY 头）
            └─ 其他                     → 127.0.0.1:8443 站点（附 PROXY 头）
```

```nginx
stream {
    map $ssl_preread_server_name $backend {
        proxy.example.com 127.0.0.1:4443;
        default           127.0.0.1:8443;
    }
    server {
        listen 443;
        ssl_preread on;
        proxy_protocol on;
        proxy_pass $backend;
    }
}
```

dash 上的节点设置：`port = 443`（客户端连接的端口），`listen = "127.0.0.1:4443"`，`accept_proxy_protocol = true`，`server_names = ["proxy.example.com"]`，`dest = "127.0.0.1:8443"`，`xver = 1`。
站点监听方式与方案 B 相同，并且证书也要覆盖 `proxy.example.com`。这样扫描器访问 `proxy.example.com` 时看到的是一个真实的网站。xray 重启不会影响网站。

### 7.6 方案 D：换端口

vless 改用 tcp/8443 之类的端口，网站完全不动。这是最简单的方案，代价是非 443 端口上的 TLS 流量更显眼一些。

### 7.7 其他冲突

- **机器上已有 `xray.service` 或 `sing-box.service`**（例如旧的 salmonop/oregonop 部署）：先执行 `systemctl disable --now` 停掉它们，否则会抢占端口。oolong 使用自己的配置路径，不会修改这些服务原有的配置文件，所以随时可以回退。
- **HTTP/3**：在方案 B 中，Caddy 的 HTTPS 端口是 8443，它默认会在 udp/8443 上开启 HTTP/3，正好和 oregon 上 TUIC 的端口冲突。所以示例中加了 `protocols h1 h2`。
- **云防火墙**：在 GCP 或 AWS 的安全组中放行 tcp/443 和 TUIC 使用的 UDP 端口；tcp/8443 不放行。

---

## 8. 从 chatroom 迁移

**现状**

- chatroom Worker（room.caffeine.ink），D1 数据库 `user-db`。
- oregon 上运行：
  - xray + salmonop：VLESS，tcp/443，steal-self 到 `shyake.caffeine.ink`（经 Caddy 127.0.0.1:8443 转发到 shyake-server）。
  - sing-box + oregonop：TUIC，udp/8443。
- salmon 节点已经退役。

### 8.1 字段映射

| chatroom | oolong | 说明 |
|---|---|---|
| `users.uid` | `users.id` | 保持不变，这样恢复码的盐值（uid + secret）依然有效 |
| `users.username` | `users.username` | 导入前检查是否有只差大小写的重名（NOCASE） |
| `users.password` | `users.password_hash` | bcrypt 哈希原样复制 |
| `users.email`、`email_verified` | 同名字段 | |
| `users.role = 'admin'` | `'admin'` | 迁移后需要开启 2FA 才能使用 admin 页面 |
| `users.totp_secret`、`recovery_codes` | 同名字段 | 原样复制；**oolong 的 `ENCRYPTION_KEY` 必须与 chatroom 相同** |
| `users.two_factor_enabled` | `totp_enabled` | |
| `users.signup_date` | `created_at` | |
| `proxy_users.xray_uuid` | `proxy_users.uuid` | 保持不变，现有客户端不用改 UUID |
| `proxy_users.sub_token` | `proxy_users.sub_token` | 保持不变，用户只需把订阅链接的域名换成新的 |
| `static_quota` | `quota_bytes` | |
| `static_used` | `down_bytes`（`up_bytes = 0`），`period` 取 `updated_at` 所在的月份；`static_used > 0` 时再写一行 `usage_daily`（日期为该月 1 日，`down = static_used`） | 旧系统不区分上下行。chatroom 在用户下次访问时才把上个月归档，所以 `static_used` 可能属于一个还没归档的旧月份，这一行让它也进入历史 |
| `static_is_blocked = 1` 且 `static_used < static_quota` | `blocked = 1` | 只迁移手动封禁；超额封禁由新逻辑自动推导 |
| `proxy_usage_history` | 每月一行 `usage_daily`，`day` 取 `'YYYY-MM-01'`，`down = static_used + dynamic_used` | 用户的月度历史全部迁移，用量页面照常显示。与上一行落在同一个月时，两者相加，合成一行 |
| `agent.yaml` 中的 `legacy_clients`（2 个 UUID） | 两个伪用户 `legacy-1`、`legacy-2`：`password_hash` 为 NULL，`quota_bytes` 为 NULL | 不限流量，也不能登录 |
| `proxy_nodes`、`proxy_checkins`、`dynamic_*` | 不迁移 | 节点由 agent 重新注册；salmon 已退役 |
| `sessions`、`oats`、`invites`、`pending_*` 等 | 不迁移 | 用户重新登录即可 |

### 8.2 步骤

1. 把 oolong dash 部署到 `oolong.caffeine.ink`，并把 `ENCRYPTION_KEY` 设为 chatroom 使用的值。
2. 在 dash 中添加服务器 `oregon`，并预先创建两个节点：
   - `us-oregon-stable`：vless，port 443，`server_names = ["shyake.caffeine.ink"]`，`dest = 127.0.0.1:8443`，`xver = 1`。
   - `us-oregon-fast`：tuic，port 8443。
3. 在 oregon 上安装 oolong，先不要启动。把旧的 REALITY 私钥写入 `/var/lib/oolong/reality.key`，旧的 TUIC 证书和私钥分别复制为 `tuic.crt` 和 `tuic.key`。这样手工配置的 legacy 客户端也不用修改。
4. **进入维护窗口**
   1. `systemctl stop salmonop oregonop`。xray 和 sing-box 仍在运行，用户可以继续使用，只是暂时不计量。
   2. 导出、转换、导入数据。在本机用 sqlite3 转换，可以反复演练：
      ```sh
      # in chatroom/
      npx wrangler d1 export user-db --remote --output chatroom.sql
      sqlite3 chatroom.db < chatroom.sql
      # emits INSERT statements for oolong tables
      sqlite3 chatroom.db < ../oolong/dash/scripts/chatroom-export.sql > import.sql
      # in oolong/dash/
      npx wrangler d1 execute oolong --local --file import.sql    # dry run
      npx wrangler d1 execute oolong --remote --file import.sql
      # the dump holds password hashes and encrypted TOTP secrets
      rm chatroom.sql chatroom.db import.sql
      ```
   3. `systemctl disable --now xray sing-box`，然后 `systemctl enable --now oolong`。代理会中断几秒钟。
   4. 在 dash 上把两个节点设为 `on`，确认它们显示为"已应用"。
5. **验证**：用客户端分别连接 us-oregon-stable 和 us-oregon-fast；从公网访问 shyake 网页，应返回 200；在 dash 上确认用量在增长。
6. **通知用户**：新的网址；账号和密码不变（迁移之后两边的密码各自独立，不再同步）；订阅链接要换成新域名，token 不变。chatroom 不做重定向（2026-12-04 决定），旧链接何时停用由 maintainer 在 chatroom 中自行处理。

**回退**：停止 oolong，然后执行 `systemctl enable --now xray sing-box salmonop oregonop`。oolong 从未修改旧服务的配置文件，chatroom 的 D1 数据也没有被改动。

如果在月中切换，本月已用流量会随 `static_used` 一起迁移过来。

---

## 9. 可复用与部署

### 9.1 部署 dash

```sh
git clone https://github.com/salmonization/oolong && cd oolong/dash
npm ci
cp wrangler.toml.example wrangler.toml      # 修改 SITE_NAME、MAIL_FROM、routes
npx wrangler d1 create oolong                # 把 database_id 填入 wrangler.toml
npx wrangler d1 migrations apply oolong --remote
npx wrangler secret put ENCRYPTION_KEY       # 例如用 openssl rand -base64 32 生成
npx wrangler secret put RESEND_API_KEY
npx wrangler deploy
```

注册第一个账号后，把它提升为 admin：

```sh
npx wrangler d1 execute oolong --remote --command "UPDATE users SET role = 'admin' WHERE username = 'alice'"
```

然后登录并开启 2FA，之后才能使用 admin 页面。

### 9.2 部署节点

```sh
curl -fsSLO https://github.com/salmonization/oolong/releases/latest/download/install.sh
less install.sh
sudo sh install.sh --dash https://dash.example.com --token <token> \
  --vless us-oregon-stable --tuic us-oregon-fast
```

`install.sh` 依次完成以下工作：

1. 创建系统用户 `oolong`。
2. 根据架构（amd64 或 arm64）下载：
   - oolong；
   - xray 官方 release，并用 `.dgst` 校验 sha256；
   - oolong release 中提供的 sing-box。
3. 写入 `/etc/oolong/oolong.yaml` 和 `oolong.service`。
4. 检查已有的 `xray.service`、`sing-box.service`，以及 443 端口的占用情况（`ss -ltnup`），发现冲突时打印警告并给出 §7 的链接。
5. 执行 `systemctl enable --now oolong`。

release CI 构建 oolong 时用 `-ldflags "-X main.version=<tag>"` 写入版本号，agent 在 sync 中上报它。

**sing-box 的构建**：官方 release 不包含 `with_v2ray_api`。oolong 的 release CI 用 `-tags "with_quic with_v2ray_api"` 编译 sing-box（linux amd64 和 arm64），附上 checksum，并注明对应的上游 tag，以满足 GPLv3 提供源码的要求。
实现时需要确认当前版本的 sing-box 仍然支持 v2ray_api。

### 9.3 可复用检查清单

- 代码里没有硬编码的域名或品牌。chatroom 中的 `room.caffeine.ink`、`@caffeine`、`Salmon Network Service` 都改为配置项。
- 分流规则放在 `templates/mihomo.yaml`。
- 页面上的文字使用 `SITE_NAME` 和 `notice` 设置，默认界面语言为英文。
- 新部署者的完整流程：部署 dash → 注册并提升 admin → 开启 2FA → 添加服务器 → 在 VPS 上运行 install.sh → 在网页上填写 SNI 并启用节点。
- 许可证：AGPL-3.0，与 chatroom 相同（见仓库根目录的 `LICENSE`）。
  - 按 AGPL 第 13 条，修改过 dash 并对外提供服务的人，必须向用户提供修改后的源码。所以每个页面的页脚都放一个源码链接，地址取自 `SOURCE_URL`，默认指向上游仓库。部署了修改版的人只需要改这个变量。
  - sing-box 作为独立进程运行，oolong 不链接它的代码，所以 oolong 的许可证不受影响。但随 release 分发 sing-box 二进制时，仍须遵守 GPLv3（§9.2）。

---

## 10. 仓库结构

```
oolong/
├── agent/                   Go module
│   ├── main.go              参数解析、主循环
│   ├── config.go            oolong.yaml
│   ├── sync.go              与 dash 的协议、state.json
│   ├── stats.go             QueryStats，手写 protobuf 编解码
│   ├── xray.go              渲染配置、REALITY 密钥
│   ├── singbox.go           渲染配置、自签证书
│   ├── proc.go              子进程管理、应用与回滚
│   └── *_test.go
├── dash/
│   ├── wrangler.toml.example
│   ├── migrations/0001_init.sql
│   ├── templates/mihomo.yaml
│   ├── scripts/chatroom-export.sql
│   ├── src/                 index.ts auth.ts me.ts op.ts agent.ts sub.ts mail.ts crypto.ts
│   └── public/              html、js、css
├── deploy/
│   ├── install.sh
│   ├── oolong.service
│   └── examples/            Caddyfile、nginx.conf
├── bench/                   sync 和订阅的一致性测试
├── docs/DESIGN.md
└── .github/workflows/
    ├── ci.yml
    └── release.yml
```

## 11. 实施计划

任务、顺序和进度见 [PLAN.md](../PLAN.md)。

## 12. 测试

**agent**（`go test ./...`）

- `parseStatsResponse`：用抓取的真实响应字节做 golden 测试。
- 配置渲染：给定输入，输出与 golden JSON 一致。CI 中如果有 xray 和 sing-box 的二进制，再跑一遍 `xray run -test` 和 `sing-box check`。
- seq 逻辑：重发不会把新增量混进已封好的批次；进程重启后 state 能恢复；409 时能正确重新编号。
- 本地配额：`remaining` 用完后，该用户从渲染出的配置中消失。
- 启动：dash 不可达时，用 `last-sync.json` 启动子进程。
- 有真实二进制时：经 VLESS 和 TUIC 访问 `127.0.0.1` 和 `localhost` 上的服务都被拦截。
- 需要真实二进制或公网的测试，只在设置了对应的环境变量时运行，不从 PATH 中查找二进制。

**dash**：vitest 和 `@cloudflare/vitest-plugin`，配合本地 D1。

- 同一个 seq 发送两次，只记账一次；较小的 seq 返回 409。
- 跨月：12 月的用量不会计入 1 月。
- 认领节点：属于其他 agent 的节点 id 会被拒绝。
- 订阅：生成的 YAML 能被正确解析；label 中包含引号或换行时不会破坏结构。

sync 和订阅的行为另由 `bench/` 的一致性测试从外部检验（`bench/README.md`）。

**端到端**：`wrangler dev` 加一台装有真实 xray 和 sing-box 的 VM，手工测试。

## 13. 决定记录

**已决定**（2026-12-01）

| 事项 | 决定 |
|---|---|
| dash 域名 | `oolong.caffeine.ink` |
| 迁移范围 | 所有 chatroom 用户 |
| 计费周期 | UTC 自然月 |
| 许可证 | AGPL-3.0 |
| Cloudflare 套餐 | 先用免费版（§6.10） |
| 同步方式 | 每 300 秒自动同步一次（§4.3） |
| 每日用量 | 保留，只按用户和日期记录，不区分节点；节点只保留本月总流量 |
| 依赖清单（2026-12-02） | agent：`gopkg.in/yaml.v3`、`google.golang.org/grpc`。dash 运行时：`hono`、`bcryptjs`、`otplib`、`qrcode`。dash 开发：`typescript`、`wrangler`、`@cloudflare/workers-types`、`gts`、`vitest`、`@cloudflare/vitest-plugin`。清单以外的依赖要先问 maintainer |
| agent 启动（2026-12-02） | 先用 `last-sync.json` 运行，再做第一次 sync（§4.3） |
| 2FA 尝试次数（2026-12-02） | 先占用一次尝试再校验，5 次之后锁定 15 分钟；每次尝试写一次 D1（§6.4） |

| 精简（2026-12-04） | 只是自用：T2b 只写一份，不做双实现和 staging 压测；不做 chatroom 重定向；去掉 WORKFLOW.md 和 ISSUES.md，小的细节由写代码的人决定并写进提交信息 |
| sync 和订阅的细节（2026-12-04） | 认领的节点用 443 和默认设置；`min_agent_version` 存在 `settings` 中；不限流量时 `total=0`（§5、§6.5） |
| 在网页上改 mihomo 模板（2026-12-04） | 存在 `settings` 中，覆盖打包的默认模板（§6.5） |
| 角色（2026-12-04） | operator 改名为 admin；新增 mod，只能修改分流规则，所有修改记入审计日志（§2、§6.5） |
| dash 的细节（2026-12-04） | 默认配额 50 GiB；`GET /api/config`；CSP 的具体内容；关闭 2FA 需要密码加 TOTP 码或恢复码；`@cloudflare/vitest-pool-workers` 换成改名后的 `@cloudflare/vitest-plugin`（§6.1、§6.4、§6.8、§6.9） |
