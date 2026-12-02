# oolong PLAN

本文件记录任务、顺序和当前进度。各组件对应的分支，以及任务如何下发和审查，见 [docs/WORKFLOW.md](docs/WORKFLOW.md)；系统设计见 [docs/DESIGN.md](docs/DESIGN.md)。

## 顺序

```mermaid
flowchart LR
  P0[P0 基线] --> T1[T1 agent] & T2a[T2a dash-core] & T3[T3 deploy] & B[B bench]
  T2a & B --> T2b[T2b 热路径，双实现]
  T2a --> T4[T4 dash-ui] & T6[T6 chatroom 重定向]
  T2b --> T5[T5 migrate]
  T1 & T2b & T3 & T4 --> P3[P3 端到端]
  T5 & T6 & P3 --> P4[P4 切换 oregon]
  P4 --> P5[P5 打磨]
```

- **P0**：设计会话在 `main` 上提交基线（文档、工具配置、LICENSE、.gitignore）。
- **P1**：T1、T2a、T3 三个会话并行。它们改动的路径互不重叠，彼此之间只通过 DESIGN.md §5 的协议约定连接。设计会话同时编写 B。
- **P2**：T2a 合并、B 提交后，T2b 由两个模型各实现一份（WORKFLOW.md "双实现"）。T4 和 T6 只依赖 T2a，与 T2b 并行。T5 的完成标准要用到旧的订阅路径，所以等 T2b 合并后开始。
- **P3**：端到端测试。由设计会话和 maintainer 完成，不单独开实现会话。
- **P4**：按 DESIGN.md §8.2 切换 oregon。由 maintainer 操作，设计会话指导。
- **P5**：打磨。

`.github/workflows/ci.yml` 由设计会话维护，内容是 WORKFLOW.md "审查"一节中第 2、3 步的检查。T2a 合并时加入了 dash 和 install.sh 的检查；T1 合并时加入 agent 的检查。

## 开工前的决定（2026-12-02 maintainer 确认）

1. **依赖清单**（DESIGN.md §13）。清单以外的依赖，仍须先在报告中提出：
   - agent：`gopkg.in/yaml.v3`、`google.golang.org/grpc`。salmonop 已经在用。
   - dash 运行时：`hono`、`bcryptjs`、`otplib`、`qrcode`。chatroom 已经在用。
   - dash 开发：`typescript`、`wrangler`、`@cloudflare/workers-types`（chatroom 已经在用），以及新增的 `gts`、`vitest`、`@cloudflare/vitest-pool-workers`。
2. **提交方式**：实现会话在自己的分支上提交，设计会话审查后合并到 `main`。这一条只在 oolong 中覆盖全局 CLAUDE.md 的"User commits themselves"（写在 AGENTS.md 中）。push 和打 tag 仍由 maintainer 做。

## 任务

### T1 agent（分支 `agent`，路径 `agent/`）

**运行位置**：本机或云端都可以。

**参考**（可选，只在本机可见）：`../chatroom/salmon-network/salmonop-xver-code/`（xray、stats 解码、xver）和 `../chatroom/salmon-network/oregonop/`（sing-box）。云端会话按 DESIGN.md §4.4、§4.6 以及 Xray-core 公开的 `app/stats/command/command.proto` 实现。

1. 建立 Go module `github.com/salmonization/oolong/agent`，Go 1.27 及以上。
2. 配置文件：§4.1。
3. 读取 stats：§4.4 的"读取"部分。解码 QueryStats 的响应（本机可以直接移植 salmonop 的代码），同时支持 xray 和 sing-box 两个服务路径。
4. 本地状态和 seq：§4.4。包括 state.json 的原子写入、inflight 和 pending、按去重表处理 409。
5. 本地密钥：§4.7。
6. 渲染配置并校验 dash 下发的字段：§4.6、§4.10。
7. 子进程管理、应用与回滚：§4.2、§4.5。
8. 主循环和 sync 客户端：§4.3、§5，以及 §4.4 的本地配额。

完成标准：

- §12 中 agent 的测试全部通过；`go test -race`、`go vet`、`golangci-lint run` 都没有报错。
- 用 `httptest` 写一个假 dash，跑通完整的一轮：认领节点 → 渲染配置 → 上报用量 → 用同一个 seq 重发 → 收到 409 后重新编号。
- 在 Linux 环境里（本机用容器，云端直接在沙箱中），用真实的 xray 和 sing-box 对着假 dash 运行：VLESS 和 TUIC 都能连上；能读到用量；错误的配置会被回滚。oolong 自己管理子进程，所以不需要 systemd。测试使用高位端口。sing-box 需要自己用 `with_quic with_v2ray_api` 编译（§9.2）。

### T1.1 agent 修复（分支 `agent`，接着 T1 的提交）

T1 的审查（2026-12-02）发现的问题。T1.1 通过审查后，T1 和 T1.1 一起合并。

1. 启动时先用 `last-sync.json` 运行，再做第一次 sync（§4.3、§4.8）。
2. sing-box 的 route 在 `ip_is_private` 之前加 `{action: resolve}`（§4.6），更新 golden。
3. 补测试：
   - `ack_seq` 小于在途批次的 seq 时，在途批次不被清空。
   - dash 不可达时启动：子进程用 `last-sync.json` 启动。
   - 有真实二进制时：经 VLESS 和 TUIC 访问 `127.0.0.1` 和 `localhost` 上的服务都被拦截。
4. 需要真实二进制或公网的测试，只在设置了 `OOLONG_XRAY_BIN`、`OOLONG_SINGBOX_BIN` 时运行，不从 PATH 中查找二进制（§12）。

完成标准：

- 上面的测试通过。去掉对应的检查后，至少一个测试失败。
- 不设置环境变量时，即使 PATH 中有不带 `with_v2ray_api` 的 sing-box，`go test -race ./...` 也通过。

### T2a dash-core（分支 `dash-core`，路径 `dash/`，不含 `public/`、`scripts/` 和 T2b 的路径）

**运行位置**：本机或云端都可以。

**参考代码**：chatroom 的 `src/`（本机在 `../chatroom/src/`，云端在 GitHub 的 `lachsargument/chatroom`），包括 `routes/auth.ts`、`routes/user.ts`、`middleware/auth.ts`、`utils/`、`templates/email.ts`。与迁移数据兼容的格式见 §6.4。

1. 脚手架：`package.json`、`tsconfig.json`、`wrangler.toml.example`、gts、测试框架。`dash/README.md` 写明构建和测试命令，并列出 API 一览（路径、请求、响应），供 T4 使用。
2. schema：§6.2，写成 `migrations/0001_init.sql`。
3. 账号体系：§6.4，从 chatroom 移植。开发环境没有 `RESEND_API_KEY` 时，把邮件内容打印到日志。
4. me 和 op 的 JSON API：§6.8。operator 的写操作写入审计日志（§6.7 最后一段）。
5. 安全：§6.9。
6. 给 T2b 留好接口：`src/agent.ts` 和 `src/sub.ts` 各导出一个 Hono app，由 `src/index.ts` 挂载到 `/api/agent/v1` 和 `/sub`。在 T2a 中，这两个文件只返回 501。

完成标准：

- 账号部分有测试，其中包括：按 §6.4 的格式构造 chatroom 风格的 TOTP 密文和恢复码，能正确解开和校验。
- `tsc --noEmit`、`gts lint` 都没有报错。
- 在 `wrangler dev` 下手工走通以下流程：注册 → 验证邮箱 → 登录 → 开启 2FA → 激活代理。

### T2a.1 dash-core 修复（分支 `dash-core`，T2a 合并后开始）

T2a 的审查（2026-12-02）发现的问题。不阻塞 T2b、T4、T6。

1. 2FA 尝试次数（§6.2、§6.4）。schema 的改动写在新的 `migrations/0002_totp_lockout.sql` 中，不修改 `0001_init.sql`。
2. 补测试：会话过期后被拒绝；已禁用账号的旧会话被拒绝；2FA 第二步拒绝已禁用的用户。
3. ISSUES.md 中已经解决、并且涉及 dash-core 的条目。移到 T2a.2。

完成标准：

- 去掉上面每一项检查后，至少一个测试失败。
- `tsc --noEmit`、`gts lint`、`prettier --check`、测试都通过。

### T2a.2 dash-core 修复（分支 `dash-core`）

T2a.1 的审查（2026-12-02）发现的问题。

1. 2FA 尝试次数改为先占用一次尝试、再校验（§6.4）。
2. 补测试：
   - 并发提交错误的码之后，锁仍然有效，正确的码也被拒绝。
   - 用恢复码校验成功后，计数清零。
3. ISSUES.md 中已经解决、并且涉及 dash-core 的条目。

完成标准：同 T2a.1。

### B bench（设计会话，路径 `bench/`，T2b 下发前完成）

T2b 的裁判。由设计会话编写，不交给参加比较的会话。只使用 Node 内置的 `node:test` 和 `fetch`，不引入新依赖。

1. `bench/seed.sql`：测试数据。
   - 100 个用户，其中有一个 operator，以及被禁用、被封禁、已超额的用户各一个。
   - 5 个 agent，每个 2 个节点，覆盖 `on`、`test`、`off` 和缺少字段的节点。
   - agent token 是测试值，表中只存它的 sha256。
2. 一致性测试：对着运行中的 Worker 发请求，地址由环境变量给出。需要检查表中数据时，用 `wrangler d1 execute --local`。
   - sync：错误的 token 返回 401；agent 版本过低返回 426；认领新节点；属于其他 agent 的节点不下发并报错；seq 大于、等于、小于 `last_seq` 三种情况（§4.4）；跨月；同一用户在两个节点上的用量合并为 `usage_daily` 中的一行；允许的用户列表（§5）；节点状态只在变化时才写。
   - 订阅：四个路径，以及按 User-Agent 选择格式；`on` 和 `test` 节点对谁可见；跳过缺少字段的节点；超额和被封禁的用户仍能拉到订阅；账号被禁用时返回 404；响应头；label 中带引号或换行时 YAML 结构不被破坏；mihomo YAML 能通过 `mihomo -t`（需要本机装有 mihomo）。
3. 压测脚本：5 个 agent 各 sync 60 次，每次有 20 个用户产生用量；再拉取 200 次订阅。
   - 先跑 10 次 sync，按实际写入的行数估算全程。估算超过 1.5 万行就停止，并把这一点直接记为结果。
   - D1 的免费额度按账号计算（§6.10），超出后同一账号下的 chatroom 当天也无法写入。按 §6.10 的公式，每份写入约 1.3 万行，两份合计约 2.6 万行。
4. `bench/README.md`：
   - 如何在本机运行一致性测试。
   - 如何把一个分支部署成 staging Worker（`oolong-bench-a`、`oolong-bench-b`，各用一个新的 D1），并运行压测。
   - 从哪里读取 D1 的读写行数，以及 Worker 的 CPU 时间和总耗时。
   - 测完后删除这两个 Worker 和 D1。

完成标准：

- `seed.sql` 能导入 T2a 的 schema。
- 对 T2a 的 501 桩运行一致性测试：sync 和订阅的每一项都失败，并且失败原因都是 501。这说明每一项都确实请求了对应的路径。

### T2b 热路径（双实现，分支 `sync-a` 和 `sync-b`）

**路径**：`dash/src/agent.ts`、`dash/src/sub.ts`、`dash/templates/`，以及测试目录中名为 `agent.*` 或 `sub.*` 的文件。

**开始条件**：T2a 已合并，B 已提交，ISSUES.md 中阻塞 T2b 的条目已决定。两个会话使用同一个基线提交。

**运行位置**：本机或云端都可以。两个会话必须互相隔离，见 WORKFLOW.md "双实现"。

**参考代码**：chatroom 的 `routes/proxy.ts` 中的订阅输出和 mihomo 规则。

1. agent sync API：§5、§4.4 的去重表、§6.3。
2. 订阅：§6.5，包括 `templates/mihomo.yaml`。
3. D1 的用量满足 §6.10 的预算。每次 sync 写入的行数应当接近 1 + 2k + 节点数。
4. 可以使用 T2a 导出的函数和类型，但不修改 T2a 的文件。需要修改时，写进报告。

完成标准：

- 在 `wrangler dev` 下，B 的一致性测试全部通过（命令见 `bench/README.md`）；`tsc --noEmit`、`gts lint` 都没有报错。
- 报告中附上一致性测试的完整输出。
- 两份都完成后，再比较性能并选出一份，见 WORKFLOW.md "双实现"。

### T3 deploy（分支 `deploy`，路径 `deploy/` 和 `.github/workflows/release.yml`）

**运行位置**：本机或云端都可以，最适合放在云端。这个任务不需要任何参考代码。

1. `deploy/oolong.service`：§4.9。
2. `deploy/install.sh`：§9.2。用 POSIX sh 编写，检查 `shellcheck`。
3. `deploy/examples/`：§7.4 的 Caddyfile 和 nginx 配置，以及 §7.5 的 nginx stream 配置。
4. `.github/workflows/release.yml`：§9.2。打 tag 时构建 oolong（linux amd64 和 arm64），以及启用 `with_quic with_v2ray_api` 的 sing-box，附上 SHA256SUMS 和对应的上游 tag。另外支持 `workflow_dispatch` 试运行：只上传 artifact，不发布 release。动手前先确认当前版本的 sing-box 仍然支持 v2ray_api。

完成标准：

- `shellcheck` 没有警告。
- 合并后，由 maintainer 触发一次 `workflow_dispatch` 试运行。
- `install.sh` 的完整安装需要一台带 systemd 的机器，放到 P3 的测试 VPS 上验证：xray 和 sing-box 下载并校验成功，unit 正常启动；没有 dash 时，oolong 会报告连接错误，但进程不退出。

### T4 dash-ui（分支 `dash-ui`，路径 `dash/public/`，T2a 合并后开始）

**运行位置**：本机。需要用浏览器逐页检查，并查看 CSP 报错。

**参考代码**：chatroom 的 `public/`。外观沿用 chatroom 的配色变量和深浅色主题。

1. 账号页面：登录（包括 2FA 第二步）、注册、验证邮箱、找回密码；账号设置，包括修改密码、修改邮箱、2FA、会话管理。
2. 用户页面：§6.6。
3. operator 页面：§6.7。
4. 每个页面的页脚都有源码链接（§9.3），页面标题使用 `SITE_NAME`。
5. 前端安全（§6.9）：数据只能用 `textContent` 插入，或者转义后插入；不使用内联脚本，也不使用 `onclick=` 这类内联事件处理器。

完成标准：

- 对着 `wrangler dev` 和种子数据，每个页面都能完成它的操作，并且浏览器控制台中没有 CSP 报错。
- 报告中列出 `dash/public` 里每一处 `innerHTML`，并说明为什么那里的数据是安全的。

### T5 migrate（分支 `migrate`，路径 `dash/scripts/`，T2b 合并后开始）

**运行位置**：只能在本机。需要真实的 chatroom 导出数据（包含密码哈希和加密的 TOTP 密钥）以及 chatroom 的 `ENCRYPTION_KEY`，这些都不能离开本机。

1. `dash/scripts/chatroom-export.sql`：按 §8.1 的映射，用 sqlite3 的 `.mode insert` 输出 oolong 各表的 INSERT 语句。
2. 导入前检查：用户名是否有只差大小写的重复、邮箱是否重复。发现冲突时报错并列出，不能静默丢弃。
3. `dash/scripts/README.md`：写明 §8.2 第 4 步中 2 的具体命令，以及事后如何删除导出文件。

完成标准：

- maintainer 在本机导出真实的 chatroom 数据（导出文件不进 git），导入本地 D1 成功，各表行数核对一致。
- 在 `wrangler dev` 中（`ENCRYPTION_KEY` 使用 chatroom 的值）：一个迁移过来的用户能用原来的密码和 TOTP 登录；旧的订阅路径 `/sub/{token}/shadowrocket` 能返回节点。

### T6 chatroom 重定向（chatroom 仓库，分支 `oolong-redirect`，T2a 合并后开始）

**运行位置**：本机或云端都可以（会话开在 chatroom 仓库中）。

1. `/sub/*` 返回 308，重定向到 `https://oolong.caffeine.ink` 的同一路径。
2. `/user/proxy` 和 `/admin/proxy` 改为提示新地址的页面。

在 P4 切换时部署。删除 chatroom 中 `proxy_*` 表的 migration，等切换完成几周后再做。

### P3 端到端（设计会话 + maintainer）

1. 准备一个 staging 环境：Worker `oolong-staging`（使用 workers.dev 子域名）和一个独立的 D1，再用 `install.sh` 在一台测试 VPS 上安装 agent。
2. 走一遍 §8.2 第 5 步的验证项。
3. 经 VLESS 和 TUIC 访问 VPS 内网和 169.254.169.254，用 IP 和域名各试一次，都应被拦截（§4.6）。
4. 故障演练：
   - 在网页上填一个错误的 SNI 或端口：agent 应当回滚，网页上应显示错误。
   - 停掉 dash：代理继续工作，本地配额生效；dash 恢复后用量补报上来，并且没有重复计算。
   - 用户用完配额：该用户被移除。
   - 跨月：改写 `period` 模拟进入下一个月。
   - 轮换 agent token：旧 token 返回 401。
   - 停掉 dash 后重启 VPS：代理用 `last-sync.json` 照常启动（§4.3）。
   - 新增一个用户：记录已连接的 VLESS 和 TUIC 客户端各自多久恢复（§4.5）。

发现的问题变成对应分支的修复任务。

### P5 打磨

- xray 用 HandlerService 在线添加用户（§4.5）。
- Workers Rate Limiting（§6.9）。
- 英文 README。完成标准：一个陌生人只看 README 就能部署成功。

## 当前

- P0：完成。
- T1（含 T1.1）、T2a（含 T2a.1）、T3：审查通过，已合并（2026-12-02）。合并时设计会话修了 release.yml 的两处和 agent 集成测试的一处（WORKFLOW.md "审查"）。
- CI 检查 agent、dash 和 install.sh。
- agent 在 P3 之前没有新任务。
- 下一步：
  - maintainer 下发 T2a.2。
  - B 已提交（2026-12-02）。maintainer 决定 ISSUES.md 中阻塞 T2b 的三条之后，设计会话修改 DESIGN.md，再下发 T2b 的两个会话。
  - T4、T6 现在可以开始。
  - maintainer 决定 ISSUES.md 中其他待处理的条目。
