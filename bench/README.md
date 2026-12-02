# bench

T2b 的裁判（PLAN.md B，WORKFLOW.md "双实现"）。只使用 Node 内置的模块，不需要安装依赖；wrangler 用 `dash/node_modules` 中的那一份。

| 文件                            | 内容                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------- |
| `seed.sql`                      | 测试数据。开头先清空各表，所以可以反复导入                                                  |
| `wrangler.toml`                 | 用 `../dash` 构建 Worker，连接 bench 自己的 D1。顶层用于本机，`[env.a]`、`[env.b]` 用于压测 |
| `sync.test.mjs`、`sub.test.mjs` | 一致性测试                                                                                  |
| `load.mjs`                      | 压测                                                                                        |

## 一致性测试（本机）

需要 Node 22 或更新的版本，并且已经在 `dash/` 中运行过 `npm ci`。在 `bench/` 中：

```sh
../dash/node_modules/.bin/wrangler d1 migrations apply oolong-bench --local --persist-to .state
../dash/node_modules/.bin/wrangler dev --persist-to .state
```

在另一个终端中，回到仓库根目录：

```sh
node --test --test-concurrency=1 bench/
```

- 每个测试文件开始时都会重新导入 `seed.sql`。两个文件共用一个数据库，所以必须 `--test-concurrency=1`。
- 测试通过 `wrangler d1 execute --local` 读写 `bench/.state` 中的数据库。
- Worker 地址默认是 `http://localhost:8787`，可以用 `BENCH_URL` 修改。
- 设置 `MIHOMO_BIN`（mihomo 可执行文件的路径）后，会再用 `mihomo -t` 检查生成的 YAML。第一次运行时 mihomo 会下载 geo 数据，保存在 `bench/.mihomo/` 中。
- migration 有变化时，删除 `bench/.state` 再重新执行上面的第一条命令。

## 压测（staging）

两份实现分别部署为 `oolong-bench-a` 和 `oolong-bench-b`，各用一个新的 D1。下面以 a 为例，b 把所有的 `a` 换成 `b`。命令都在对应分支检出的 `bench/` 中运行。

D1 的免费额度按账号计算，超出后同一账号下的 chatroom 当天也无法写入（DESIGN.md §6.10）。每份压测约写入 1.3 万行。`load.mjs` 先发 10 次 sync，按实际写入的行数估算全程；估算超过 1.5 万行就停止（退出码 2），这本身就是结果。

1. 创建 D1，把输出中的 `database_id` 填进 `wrangler.toml` 的 `[env.a]`。不要提交这个改动。

   ```sh
   ../dash/node_modules/.bin/wrangler d1 create oolong-bench-a
   ```

2. 部署，并导入 schema 和测试数据。记下 `deploy` 输出中的 `Total Upload`（打包后的体积）。

   ```sh
   ../dash/node_modules/.bin/wrangler deploy --env a
   ../dash/node_modules/.bin/wrangler d1 migrations apply oolong-bench-a --remote --env a
   ../dash/node_modules/.bin/wrangler d1 execute oolong-bench-a --remote --env a --file seed.sql
   ```

3. 运行压测：5 个 agent 各 sync 60 次，每次 20 个用户在 2 个节点上产生用量；然后拉取 200 次订阅。大部分时间花在等待 D1 的统计数据更新上，全程大约 15 到 30 分钟。

   ```sh
   BENCH_URL=https://oolong-bench-a.<子域名>.workers.dev BENCH_ENV=a node load.mjs
   ```

   结束时输出一段 JSON：
   - `sync_ms`、`sub_ms`：客户端测得的总耗时 p50 和 p99。
   - `d1_rows_per_sync`：每次 sync 写入和读取的 D1 行数，来自 `wrangler d1 info`。写入的下限是 1 + 2k + 节点数 = 43（k = 20）。
   - `windows`：每个阶段的起止时间（UTC），用于下一步查询 CPU 时间。

4. 查询 CPU 时间。Workers 的 GraphQL Analytics API 按时间段给出 CPU 时间的分位数（单位微秒）。需要一个带 Account Analytics Read 权限的 API token：

   ```sh
   curl -s https://api.cloudflare.com/client/v4/graphql \
     -H "Authorization: Bearer $CF_API_TOKEN" \
     -d '{"query":"query($a:String!,$s:String!,$from:Time!,$to:Time!){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:10,filter:{scriptName:$s,datetime_geq:$from,datetime_leq:$to}){sum{requests}quantiles{cpuTimeP50 cpuTimeP99}}}}}","variables":{"a":"<account id>","s":"oolong-bench-a","from":"<windows.sync[0]>","to":"<windows.sync[1]>"}}'
   ```

   订阅用 `windows.sub` 再查一次。也可以在 dashboard 的 Workers → oolong-bench-a → Metrics 中，按这两个时间段查看 CPU 时间。

5. 测完删除 Worker 和 D1：

   ```sh
   ../dash/node_modules/.bin/wrangler delete --name oolong-bench-a
   ../dash/node_modules/.bin/wrangler d1 delete oolong-bench-a
   ```

## 结果

按 WORKFLOW.md "评判"的顺序填写，附进合并报告：

| 指标                                | a   | b   |
| ----------------------------------- | --- | --- |
| 一致性测试                          |     |     |
| sync CPU 时间 p99（必须低于 10 ms） |     |     |
| 每次 sync 写入的 D1 行数（下限 43） |     |     |
| 每次 sync 读取的 D1 行数            |     |     |
| sync 总耗时 p99                     |     |     |
| 订阅 CPU 时间 p99                   |     |     |
| 订阅总耗时 p99                      |     |     |
| 打包后的体积（gzip）                |     |     |
