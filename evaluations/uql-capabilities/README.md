# UQL 编译与方言能力验证体系

参考 [Q*cert](https://github.com/querycert/qcert) 的分层验证架构，本套件把查询 AST 到 UQL（OneQuery 方言）的验证拆分为四层，每条探针由同一棵 `QueryAst` 同时渲染 SQLite 与 UQL，将编译期结构不变量、独立可执行源语义与目标引擎回放解耦。

## 四层验证流水线

| 层级 | 负责模块 | 验证目标 | 入口 |
|---|---|---|---|
| L0 AST 与方言契约 | `ontology/tests/uql.telora` | 渲染形状、fail-closed 拒绝列表、类型化路由 | `just test-uql-ast` |
| L1 独立可执行语义 | `evaluations/uql-capabilities/semantics.mjs` | 直接解释输入行的 JS 真值模型 + 有界见证集，拦截双端共错 | `record.mjs` 前置校验 |
| L2 能力探针与结构不变量 | `capability_probes/`、`suites/`、`invariants.mjs`、`check-rejection-parity.mjs` | 按域组织的前置／组合规则依赖图、占位符守恒、外层关联 `OR` 作用域检查与拒绝一致性 | `just test-uql-capabilities` |
| L3 隔离回放与反例集 | `sqlite.mjs`、`sqlite-uql-shim.mjs`、`counterexamples.json` | 纯 SQLite（`portable`）、显式本地 shim（全量）与线上 OneQuery 适配器回放 | `just test-uql-all` |

## 模块化域组织方式

测试生成与校验采用 Telora 与 JS 对称的域模块结构：

- Telora 探针定义按语义域拆分在 `ontology/tests/capability_probes/*.telora`（共享构造在 `common.telora`，由 `capability_probes.telora` 统一聚合导出）
- JS 语义真值、规则依赖与声明式反例断言按同一域结构拆分在 `evaluations/uql-capabilities/suites/*.mjs`，组合探针在同一处声明前置探针、方言行为和求值函数，由 `registry.mjs` 校验名称与模型
- 两个记录命令共用 `record-pack.mjs` 执行 SQLite 并写包。能力包记录通过源语义校验的参考结果，反例包分别记录契约预期和 SQLite 实测值
- `audit-matrix.mjs` 汇总各域的覆盖规则数、独立语义覆盖与已捕获缺陷，可通过 `just uql-audit-matrix` 输出
- `capabilities.json`、`counterexamples.json`、`replay.mjs`、`runner.mjs`、`contract.mjs` 与 `invariants.mjs` 保持扁平零外部依赖，可直接复制到目标引擎环境执行

扩展新语义域只需成对新增 `ontology/tests/capability_probes/<domain>.telora` 与 `evaluations/uql-capabilities/suites/<domain>.mjs` 并登记到两个聚合入口，无需修改 `record.mjs`、`record-counterexamples.mjs`、`check-rejection-parity.mjs` 或 `suite.test.mjs`。

## 运行方式

从仓库根目录通过 `just` 运行各层、审计矩阵或全链路验证（可用 `TELORA_BIN` 或参数覆盖编译器路径）：

```sh
just telora=/path/to/telora test-uql-ast
just telora=/path/to/telora test-uql-capabilities
just telora=/path/to/telora test-uql-reference
just telora=/path/to/telora test-uql-all
just uql-audit-matrix
```

在当前目录更新测试包或回放（能力包与反例包采用同一标准契约，均可直接回放）：

```sh
node record.mjs /path/to/telora capabilities.json
node record-counterexamples.mjs /path/to/telora counterexamples.json
node replay.mjs --profile portable capabilities.json ./sqlite.mjs
node replay.mjs --profile onequery_native capabilities.json ./sqlite-uql-shim.mjs
node replay.mjs capabilities.json ./sqlite-uql-shim.mjs
node replay.mjs counterexamples.json ./sqlite-uql-shim.mjs
```

## 交付真实 OneQuery 引擎

目标环境复制 `capabilities.json`、`counterexamples.json`、`replay.mjs`、`runner.mjs`、`contract.mjs` 与 `invariants.mjs`，并提供自定义适配器。适配器导出 `open(fixture)`，在隔离数据集中执行 `fixture.create` 并按 `fixture.insert` 与 `fixture.rows` 装载数据；返回的 `query(sql, bindings)` 原样执行 UQL 并返回 `{ columns, rows }`，`close()` 释放资源。三个接口均支持异步。执行 `node replay.mjs capabilities.json ./onequery-adapter.mjs` 可在目标引擎验证全部 8 个域的 13 条规则与 20 个探针；执行 `node replay.mjs counterexamples.json ./onequery-adapter.mjs` 可直接复核已知反例在目标端的真实表现。

## 已捕获的当前问题与反例

`counterexamples.json`（标准 v4 可回放包）分别保存契约预期 `expected` 与 SQLite 实测 `sqliteObserved`，与生成端 `check-rejection-parity.mjs` 共同固定记录当前在 8 个语义域中捕获的 7 项反例与静态约束：

| 缺陷编号 | 所属方言／端 | 问题现象 | 定位位置 | 捕获方式 |
|---|---|---|---|---|
| `nested_comparison_grouping` | SQLite、UQL | 两边将 (2 = 2) = (3 = 3) 渲染为连续等号，本地执行时过滤掉所有行 | 两端的标量比较渲染 | L1 独立源语义与 L3 反例回放 |
| `count_plan_missing_alias` | UQL | `GroupCount`、`SetCount`、`JoinedGroupCount` 均输出裸 `count(1)` 而缺失 `AS \`count\``，导致外层 `selection` 与 `output_columns: ["count"]` 报错 | `ontology/src/uql.telora`（`count_over`、`emit_joined_groups`） | L3 反例回放（列名不匹配与 `no such column`） |
| `peer_exchange_disjunctive_correlation` | UQL | `PeerCorr`（`exchange: True`）在 `EXISTS` 子查询内部直接输出跨外层键的 `OR`，命中合取关联静态规则；本地行值通过，OneQuery 执行待验证 | `ontology/src/uql.telora`（`render_peer`） | L2 作用域感知不变量（`conjunctive_exists_correlation`） |
| `empty_order_selection` | UQL | `ResultSelection` 传入空 `order_by` 时，SQLite 与 Postgres 按契约拒绝，而 UQL 静默省略 `ORDER BY` 并输出无序 `LIMIT` | `ontology/src/uql.telora`（`render_selection`） | 生成端拒绝一致性脚本（`check-rejection-parity.mjs`） |
| `partition_internal_alias_collision` | 双端共错（UQL + SQLite） | `PartitionedTopN` 允许用户投影列命名为 `__q_rn`，与窗口行号列冲突导致外层 `WHERE __q_rn <= 1` 错筛用户列并仅返回 `[[1]]` | `ontology/src/query.telora`（`partition_structure_ok`）及两套渲染器 | L1 独立源语义拦截双端共错 |
| `typed_projection_without_selection_dropped` | 双端共错（UQL + SQLite） | `build_query_projected` 在 `selection` 为 `None` 时静默丢弃 `typed_projection` 列重命名，返回源列名而非目标别名 | `ontology/src/uql.telora`（`finish_query`）与 `query.telora`（`select_result`） | L1 独立源语义拦截双端共错 |
| `utc_days_ago_null_days_divergence` | SQLite 参考端 | `UtcDaysAgo(ts, NULL)` 在 SQLite 因 `printf('-%d days', NULL)` 退化为原时间戳，而契约预期 `expected` 与 UQL 均返回 `NULL` | `ontology/src/sqlite.telora`（`render_scalar_sql::UtcDaysAgo`） | L1 独立源语义与 `expected` / `sqliteObserved` 对账 |

第 4 版包以 expected.columns 中的 null 表示匿名列，回放按位置比较列数、显式列名与行值，并记录 observedColumns。GroupCount 的 count 列名来自 intent::result_columns 公布的结果元数据。回放报告的 executor 来自适配器导出的 engine 名称；目标端适配器可设置 engine 为 onequery。
