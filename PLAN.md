# oolong PLAN

剩下的工作和当前进度。设计见 [docs/DESIGN.md](docs/DESIGN.md)。

oolong 只是自用：把 chatroom 的代理功能拆成独立的站点。2026-12-04 起不再做双实现、staging 压测和 chatroom 重定向，也不再维护 WORKFLOW.md 和 ISSUES.md（DESIGN.md §13）。

## 已完成

- agent（T1、T1.1）、dash 的账号和管理接口（T2a、T2a.1）、部署脚本和 release（T3），都已合并（2026-12-02）。
- `bench/`：sync 和订阅的一致性测试（2026-12-02）。

## 剩下的

1. **dash 小修**：完成（2026-12-04）。2FA 先占用一次尝试再校验；关闭 2FA 要验证码；换用 `@cloudflare/vitest-plugin`；operator 改名为 admin，新增 mod。
2. **sync 和订阅**（分支 `sync`，`dash/src/agent.ts`、`dash/src/sub.ts`、`dash/templates/`）
   - 按 §5、§4.4、§6.3、§6.5 实现。订阅的规则参考 chatroom 的 `routes/proxy.ts`。
   - sync 和订阅已完成，已合并（2026-12-04）：bench 29 项通过，`mihomo -t` 通过；3 个用户、2 个节点的 sync 写 9 行，空闲的 sync 写 1 行。
   - 还差 mihomo 模板和分流规则的 API（§6.5、§6.8）。加测试：
     - 改模板后订阅随之变化，恢复默认后变回来；缺少占位符的模板被拒绝。
     - mod 能改规则，不能改模板；规则中带换行、冒号或 YAML 结构时，输出仍是一行字符串。
     - 每次修改都写入审计日志。
   - 完成标准：`bench/` 全部通过（设置 `MIHOMO_BIN`）；`tsc --noEmit`、`gts lint` 通过；每次 sync 的 D1 写入是 1 + 2k + 节点数（§6.10），在提交信息中说明是怎么数的。
3. **网页**（`dash/public/`）
   - 账号页面、用户的 `/proxy` 页面（§6.6）、operator 页面（§6.7），包括编辑 mihomo 模板和分流规则的页面。外观沿用 chatroom。
   - 开工前和 maintainer 确认页面范围，能省的页面就省。
   - 数据只用 `textContent` 或转义后插入；没有内联脚本（§6.9）。浏览器控制台中没有 CSP 报错。
4. **迁移**（`dash/scripts/`，只在本机做）
   - 按 §8.1 把 chatroom 的数据转成 oolong 的 INSERT 语句，包括用户的全部月度用量历史。
   - 导入前检查只差大小写的重名用户和重复的邮箱，有冲突就报错列出。
   - 完成标准：导入本地 D1 后，各表行数一致；每个用户每个月的用量与 chatroom 一致（`proxy_usage_history` 加上未归档的 `static_used`）；迁移过来的用户能用原来的密码和 TOTP 登录，旧的 sub token 能拉到订阅。
   - 导出文件含密码哈希和加密的 TOTP 密钥，用完就删，不进 git。
5. **端到端**：在一台测试 VPS 上用 `install.sh` 装 agent，对着 staging 的 dash 走一遍 §8.2 第 5 步的验证；再试一次停掉 dash，代理照常工作，恢复后用量补报且不重复计算。
6. **切换 oregon**：按 §8.2。

## 当前

- 下一步：mihomo 模板和分流规则的 API。
