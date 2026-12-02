# 设计问题

实现和审查中发现的、DESIGN.md 没写清楚、前后矛盾或者看起来有错的地方。
遇到这类问题，不要猜，在"待处理"中加一条。
设计会话写出选项，maintainer 决定；设计会话修改 DESIGN.md，再把条目移到"已解决"（WORKFLOW.md "修改设计"）。

实现会话只添加条目，不修改已有的条目。DESIGN.md 有意留给实现去定的细节（例如 ID 的格式），写在提交信息里，不写在这里。

模板：

```markdown
### <简短的标题>

- 章节：DESIGN.md §x.y
- 发现者：<任务或审查>
- 问题：<哪里不清楚、缺了什么、或者为什么看起来有错>
- 选项：<可能的理解或改法，以及各自的代价>
- 阻塞：<哪些工作要等这个答案>
```

## 待处理

### `min_agent_version` 存在哪里、怎么比较

- 章节：DESIGN.md §5
- 发现者：设计会话编写 B（2026-12-02）
- 问题：§5 说 agent 版本低于 `min_agent_version` 时返回 426，但没有写这个值存在哪里，也没有写怎么比较版本。release.yml 给不是 tag 的构建打的版本是 `dev-<commit>`。
- 选项：
  - `settings` 表中的 `min_agent_version`，没有这一项就不检查。按 `x.y.z` 逐段比较数字（`0.10.0` 大于 `0.9.0`）。不是 `x.y.z` 形式的版本（例如 `dev-<commit>`）不检查，这样测试用的构建总能连上。（建议，bench 按这一条编写）
  - 放在 wrangler 的 `[vars]` 中。每次修改都要重新部署 Worker。
- 阻塞：T2b。

### agent 认领的节点用什么端口

- 章节：DESIGN.md §5 第 2 步
- 发现者：设计会话编写 B（2026-12-02）
- 问题：agent 上报的节点中没有端口，但 `nodes.port` 不能为空。
- 选项：
  - 443，settings 取该协议的默认值。认领的节点是 `off`，operator 启用之前会在网页上修改。（建议）
  - agent 也上报端口。要修改协议和已经合并的 agent。
- 阻塞：T2b。

### 不限流量时 `Subscription-Userinfo` 的 `total`

- 章节：DESIGN.md §6.5
- 发现者：设计会话编写 B（2026-12-02）
- 问题：`quota_bytes` 为 NULL 时，响应头中的 `total` 写什么。
- 选项：
  - `total=0`。四个字段都在，按字段解析的客户端不会出错。各个客户端怎么显示，在 P3 用真实客户端确认。（建议，bench 按这一条编写）
  - 省略 `total`。多数客户端把缺少的字段当作 0，效果和上一条差不多，但少数客户端可能解析失败。
  - 写一个很大的数，例如 1 PiB。客户端会显示一个并不存在的上限。
- 阻塞：T2b。

### 新用户的默认配额

- 章节：DESIGN.md §6.1
- 发现者：T2a
- 问题：`settings` 表中没有 `default_quota_bytes` 时用什么值。T2a 用了 50 GiB。
- 选项：
  - 50 GiB，写进 §6.1。（建议）
  - 不限流量（NULL）。新部署的站点会对所有人开放不限量的代理。
  - 0，operator 设置之前谁都不能用。新部署者容易困惑。
- 阻塞：无。

### 公开接口 `GET /api/config`

- 章节：DESIGN.md §6.8
- 发现者：T2a
- 问题：页面是静态 HTML，需要从服务端取得 `SITE_NAME`、`SOURCE_URL`、Turnstile site key 和 `signup_mode`。T2a 新增了这个只读接口，§6.8 中没有。
- 选项：
  - 接受，写进 §6.8。（建议）
  - 构建时把这些值写进静态文件。每次修改 `[vars]` 都要重新构建页面。
- 阻塞：T4。

### CSP 的具体内容

- 章节：DESIGN.md §6.9
- 发现者：T2a
- 问题：§6.9 只写了 `default-src 'self'`。但二维码是 `data:` 图片，Turnstile 需要加载 `challenges.cloudflare.com` 的脚本和 iframe。T2a 输出的是：
  - `default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`
  - 配置了 Turnstile 时，再加上 `script-src` 和 `frame-src`，两者都允许 `'self'` 和 `https://challenges.cloudflare.com`。
- 选项：
  - 接受，写进 §6.9。（建议）
  - 二维码改成服务端生成 SVG 文本，去掉 `data:`。要多改一处页面代码，安全上差别很小。
- 阻塞：T4。

### 关闭 2FA 需要什么

- 章节：DESIGN.md §6.4
- 发现者：T2a
- 问题：T2a 沿用 chatroom，关闭 2FA 只校验当前密码。拿到会话又知道密码的人，可以先关掉 2FA。
- 选项：
  - 密码加 TOTP 码或恢复码。operator 必须开启 2FA，所以这一条对 operator 账号尤其重要。（建议）
  - 只要密码（现状）。
- 阻塞：无。

### `@cloudflare/vitest-pool-workers` 已经改名

- 章节：PLAN.md "开工前的决定"
- 发现者：T2a
- 问题：npm 提示这个包已改名为 `@cloudflare/vitest-plugin`，旧包不再更新。
- 选项：
  - 换成新包名。维护者和功能都相同，只是改了名字。（建议）
  - 暂时保留旧包。以后的安全修复拿不到。
- 阻塞：无。

### 旧订阅地址的重定向保留多久

- 章节：DESIGN.md §8.2 第 6 步
- 发现者：设计会话（原 §13 "待决定"第 1 项）
- 问题：`room.caffeine.ink/sub/*` 的 308 重定向要保留多久。
- 选项：
  - 永久保留。chatroom 里多几行代码。
  - 保留到旧路径基本没有访问为止，再改成提示页。需要先在 chatroom 上看几周访问量。
- 阻塞：T6 之后的清理。

## 已解决

### 2FA 锁定可以被并发请求绕过

- 章节：DESIGN.md §6.4
- 发现者：T2a.1 审查（2026-12-02）。用一张票据并发提交了 58 个错误的码，之后锁仍为 NULL，正确的码立即登录成功。
- 结论：选项 A，先占用一次尝试再校验。带条件的 UPDATE 加计数，到 5 时同时设锁；每次尝试写一次 D1。见 §6.4。

### dash 不可达时重启 oolong，代理不会启动

- 章节：DESIGN.md §4.3
- 发现者：T1 审查（2026-12-02）
- 结论：agent 把最近一次成功的 sync 响应保存为 `last-sync.json`。启动时先用它启动子进程并执行本地配额，再做第一次 sync。见 §4.3。

### sing-box 的 `ip_is_private` 不匹配域名目标

- 章节：DESIGN.md §4.6
- 发现者：T1 审查（2026-12-02）。经 TUIC 请求 `http://localhost:<端口>`，拿到了本机服务的内容。
- 结论：在 reject 规则之前加一条 `{action: resolve}`。xray 26.11.9 的 freedom 出站在解析域名之后会拦截私有地址，不需要额外规则。见 §4.6。

### 2FA 第二步没有尝试次数限制

- 章节：DESIGN.md §6.4
- 发现者：T2a 审查（2026-12-02）。一张票据在 5 分钟内可以无限次尝试，拿到密码的人可以暴力猜出 6 位码。
- 结论：按用户记录连续失败的次数，满 5 次锁定 15 分钟。见 §6.2、§6.4。

### 暂存配置的文件名

- 章节：DESIGN.md §4.5
- 发现者：T1
- 结论：`xray.new.json`、`sing-box.new.json`。xray 按扩展名判断配置格式，不接受 `xray.json.new`。

### TUIC 证书的生成时机

- 章节：DESIGN.md §4.7
- 发现者：T1
- 结论：SNI 由 dash 下发，所以证书在第一次收到 `server_name` 时生成。之后 SNI 改变，证书也不重新生成：客户端用指纹固定证书或者跳过验证，不校验证书中的名字。

### `listen` 为 null 时的默认地址

- 章节：DESIGN.md §4.6、§5
- 发现者：T1
- 结论：xray 用 `0.0.0.0:<port>`，sing-box 用 `[::]:<port>`。以 §4.6 为准，§5 已改正。
