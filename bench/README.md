# bench

sync 和订阅（DESIGN.md §5、§6.5）的一致性测试。只使用 Node 内置的模块，不需要安装依赖；wrangler 用 `dash/node_modules` 中的那一份。

| 文件                            | 内容                                           |
| ------------------------------- | ---------------------------------------------- |
| `seed.sql`                      | 测试数据。开头先清空各表，所以可以反复导入     |
| `wrangler.toml`                 | 用 `../dash` 构建 Worker，连接 bench 自己的 D1 |
| `sync.test.mjs`、`sub.test.mjs` | 一致性测试                                     |

## 运行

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
