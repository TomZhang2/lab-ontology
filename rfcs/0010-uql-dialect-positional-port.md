# RFC 0010：UQL 方言位置参数契约移植

- 状态：设计草案
- 范围：ontology/src/uql.telora、ontology/tests/uql.telora、scripts/check-uql.py、ontology/docs/UQL.md 及既有断言适配；不改动 query/intent/sqlite/postgres 模块

## 目的

UQL 方言面向 OneQuery 引擎。方言以纯位置 `?` 占位符加出现顺序 bindings 展开交付查询：每个渲染出的 `?` 追加其句柄值，重复引用重复出现，未渲染的句柄不进入数组。排序、对齐与分页使用引擎原生语法（`ASC NULLS FIRST`、`DESC NULLS LAST`、`<=>`）。语义与 Semora 的 UQL 方言实现（契约 v8.2）保持一致。

## 方言语义

| 能力 | 渲染 |
| --- | --- |
| 占位符 | 纯位置 `?`；bindings 为出现顺序展开 |
| 排序 NULL 语义 | 原生 `ASC NULLS FIRST` / `DESC NULLS LAST` |
| 大小写折叠 | `lower()`（引擎仅折叠 A-Z，与 AST 契约一致） |
| BinaryText | `(expr COLLATE binary)`；collation 用裸标识符，整个被修饰表达式加括号以满足谓词上下文解析；IPv4 子网筛选的二进制前缀范围据此保持字节序 |
| UtcDaysAgo | `concat(timestamp_format(...,'%Y-%m-%d'),'T',timestamp_format(...,'%H:%i:%s'),'Z')`；子表达式按文本顺序重述，每次重述独立渲染 `?` |
| EpochMillisToUtc | `concat(timestamp_format(timestampadd('SECOND',CAST((v-rem)/1000 AS BIGINT),TIMESTAMP '1970-01-01 00:00:00'),'%Y-%m-%d'),'T',timestamp_format(...,'%H:%i:%s'),'.',right(concat('000',CAST(rem AS varchar)),3),'Z')`；负安全余数 `mod(mod(v,1000)+1000,1000)` 分解秒段与毫秒段；纪元锚点日历算术不依赖会话时区（`from_unixtime` 类渲染在 DST 会话跨偏移期输入上会偏移一个 DST 量）；值重述 5 次（每墙钟半 2、毫段 1），每次重述独立渲染 `?` |
| DatetimeUtc 桶 | Hour→`time_floor(CAST(x AS TIMESTAMP),'PT1H')`；Day/Month→`CAST(date_trunc(...) AS TIMESTAMP)` |
| Date 桶 | Day/Month→`date_trunc('day'/'month', ...)`；Hour→拒绝 |
| EpochMillis 桶 | 日历范围守卫 CASE；守卫与偏移算术各自重述；epoch 锚点为类型化字面量 `TIMESTAMP '1970-01-01 00:00:00'`；月桶走 timestampdiff 秒差 |
| 地区桶（ZonedTimeBucket） | `date_trunc('day'/'month', CAST(x AS TIMESTAMP), :__dari_z)`；时区为宿主绑定记号，不进入出现序绑定；`EpochMillisToUtc` 组合直接传原始整型毫秒；Year/Quarter/Week/Hour→拒绝 |
| 聚合 filter | `count(CASE WHEN pred THEN arg ELSE NULL END)`；谓词先于参数渲染 |
| 未分组 HAVING | 原生渲染 |
| ranked key 比较 | 直接标量子查询 `outer op (SELECT key ... GROUP BY key ORDER BY ... LIMIT 1)` |
| 对齐键 | NULL-safe `<=>` |
| 分区 Top-N | 语义别名 `__q_pk_<i>`、`__q_ok_<j>`、`__q_rn`、`__q_partitioned`；window 与 GROUP BY 重述表达式 |
| 对齐组 | 固定别名 `__q_left`、`__q_right` |
| 计数包装 | `SELECT count(1) FROM (...) AS __q_count` |
| 裸 OFFSET | 无 selection 时拒绝；selection 提供单层 `LIMIT <take 字面量> OFFSET ?` |
| 内部计数别名 | `__q_<n>`（与保留别名集无冲突） |

## 适配边界

本仓库 QueryAst 采用 selection 模型（`ResultSelection{order_by, take: Int}`，上界 1..500），最终形状由方言内部包装：

- `build_query` 在 selection 为 Some 时输出 `SELECT <output_columns|*> FROM (query) AS __q_result ORDER BY <key> <native nulls> ... LIMIT <take 字面量>`；排序键按出现顺序展开
- take 是字面整数（`result_bound` 已在构造侧验证 1..500），不占 `?`

本仓库 qb 词汇表相对 Semora 契约多出的能力，UQL 一律 fail-closed：

| 词汇 | UQL 行为 |
| --- | --- |
| UtcBucketUnit::Year/Quarter/Week | 拒绝（OneQuery 桶矩阵仅 Hour/Day/Month） |
| Expr::Parameter | 拒绝（符号参数须先绑定） |
| ComposedTable | 不移植（本仓库 intent 无 GraphTable 构造方） |

UtcBucketEncoding 枚举名沿用本仓库现名 `DateTimeUtc/Date/EpochMillis`，语义对应 Semora 契约的 `DatetimeUtc/DateUtc/EpochMillis`。

## 改动清单

| 文件 | 改动 |
| --- | --- |
| ontology/src/uql.telora | 按本 RFC 语义重写；RenderCtx 增加 occurrences；删除 ascii_lower 替换链、CASE-null 双列、`$n` 占位符 |
| ontology/tests/uql.telora | 以 Semora 用例集为骨架：全 plan 形状 occurrence 展开、placeholder 计数、文本顺序绑定、直接标量子查询、结构语义别名、epoch 边界 24 例、selection 包装；删除 ComposedTable/cap 用例 |
| scripts/check-uql.py | 位置绑定执行：9 个引用 shim（mod/concat/char_length/regexp_count/date_trunc/timestampadd/timestampdiff/timestamp_format/time_floor）；`<=>`→` IS `、`TIMESTAMP 'x'`→CAST、CAST AS TIMESTAMP 解包归一化 |
| ontology/docs/UQL.md | 重写为位置契约与验证命令 |
| ontology/docs/DIALECT-CONTRACT.md、ontology/docs/QUERY.md | 绑定契约陈述更新：UQL 为纯位置 `?` 加出现序展开，bindings 不再按句柄索引寻址 |
| tests/result_bound.telora | 三方言 bindings 一致断言改为 sqlite==postgres 保留，UQL 单独断言 `?` 计数等于 bindings 长度 |
| tests/uql_intent.telora | 断言字符串更新为 `?` 形态（该文件因 edsl 装饰器迁移已编译失败，修复不在本 RFC 范围） |

## 验收

- `telora -C ontology check --lib` 通过
- `telora -C ontology test uql` 通过
- `python3 scripts/check-uql.py` 全部用例通过
- sqlite/postgres/intent 相关测试不回归（result_bound 等）

## 修订记录

- 2026-12-10：`ZonedTimeBucket` 由 fail-closed 改为渲染，UQL 输出三参 `date_trunc('day'/'month', ts, zone)`，见 [#187](https://github.com/hh9527/lab-ontology/issues/187)。时区走 `:__dari_<index>` 宿主绑定记号；`EpochMillisToUtc` 组合直接传原始纪元毫秒（引擎按整型毫秒解释）。SQLite 参考执行 shim 扩展三参 `date_trunc`（Intl 时区数据，DST 逐行正确），check-uql 把 `:__dari_` 记号替换为时区字面量后按位置执行
- 2026-12-09：方言语义表新增 `BinaryText` 行，UQL 渲染为 `(expr COLLATE binary)`，见 [#179](https://github.com/hh9527/lab-ontology/issues/179)
- 2026-12-09：`EpochMillisToUtc` 由 fail-closed 改为渲染（[#174](https://github.com/hh9527/lab-ontology/issues/174)）。OneQuery 侧已验证 `from_unixtime` 组合实现；毫段用负安全余数分解，`unix_timestamp` 差项在求值时点抵消会话时区，值按出现顺序重述三次，每次重述独立渲染 `?`。SQLite 参考执行补 `from_unixtime`／`unix_timestamp`／`utc_timestamp`／`date_format`／`right` shim 与 `CAST … AS varchar`／`AS DATETIME` 归一化
- 2026-12-09：`EpochMillisToUtc` 渲染改为纪元锚点日历算术（PR #175 review）：`from_unixtime` 的会话时区补偿在 DST 会话下按执行时点采样偏移、按输入时刻应用偏移，跨偏移期输入的墙钟偏移一个 DST 量；改用 `timestamp_format(timestampadd('SECOND', CAST((v - rem) / 1000 AS BIGINT), TIMESTAMP '1970-01-01 00:00:00'), …)`，无会话时区依赖，值重述增至五次。引擎侧已确认 `timestampadd` 的 `SECOND` 值参数接受 `BIGINT`（覆盖 RFC3339 值域秒数 39 位（幅值 38 位 + 符号位））

## 受检解析的位置参数

`CheckedParse(NonNegativeInt)` 通过 `emit_n` 逐次渲染子表达式。即使同一表达式混合普通绑定和符号参数，重述后也须按 SQL 出现顺序消费绑定。
