# UQL 后端

`ontology::uql` 通过 `build_query(QueryAst) -> Query` 渲染共享 `QueryAst`。
实现移植自 Semora 提交 `bf30a9b` 的 UQL 方言契约，复用现有本体准备和转换流程，包括初始化优化。

在构造服务处理函数时选择渲染器：

```telora
use ontology::intent as intent;
use ontology::uql as uql;

def lower: Fn(Value) -> Value =
    intent::query_request_method_factory(payload, uql::build_query);
```

`payload` 是模型已有的 `PreparedPayload`；`Value` 从 `std::value` 导入。
后端由服务选择，所有请求使用同一后端。现有 SQLite 服务入口保留当前渲染器，无需依赖 Semora。

## 类型化模型协议

`ontology::publication` 发布的 `ontology/model` 服务按请求信封选择方言：`input.dialect` 取 `Sqlite`、`Postgres` 或 `Uql`，缺省为 `Sqlite`。`Uql` 由 `typed_query::build_query` 路由到 `uql::build_query_projected`，后者在 `columns` 非空时于最终结果选择之前包装非空投影过滤，不新增绑定；`typed_projection` 非空时把类型化投影并入结果选择层，最终 SQL 不再出现 `__dari_result` 包装。

- `union_all` 包装在 UQL 下使用反引号引用标识符，并输出 `ASC NULLS FIRST`／`DESC NULLS LAST`
- `pivot` 检查坐标唯一性和行列上界，Dari 通过 `DENSE_RANK` 分配全局列序号，以条件聚合输出键值对。排名在列序号分配前完成。
- 检查与执行必须使用同一方言；宿主按纯位置 `?` 绑定 `Query.bindings`

## 渲染契约

- 标识符使用反引号，必须通过共享标识符校验
- 参数使用纯位置 `?` 占位符，`Query.bindings` 为出现顺序展开数组：每个 `?` 按其在 SQL 文本中的位置追加其句柄的值，重复引用重复追加值，未出现在 SQL 中的句柄不进入数组
- 时间函数重述子表达式时每次重述独立渲染，同句柄产生多个 `?` 并多次展开
- 处理全部七种 `QueryPlan`：Rows、DistinctRows、GroupCount、SetRows、SetCount、JoinedGroups、JoinedGroupCount；也处理限定作用域的源、连接、EXISTS、标量／排名比较、Latest、分区 Top-N 和最终结果选择
- 筛选聚合在聚合内部使用 `CASE`，谓词先于聚合参数渲染，占位符按文本顺序展开
- `fixed_bucket` 按起点、宽度和桶数计算半开窗口，结果以纪元毫秒传输。时间参数 `:__dari_epoch_<index>` 由宿主转换为整数毫秒。
- `Count` 聚合渲染为 `COALESCE(count(...), 0)`，在 SQL 侧消掉空窗 `NULL`，保持非空 `Int` 契约；`GroupCount`／`SetCount`／`JoinedGroupCount` 的外层 `count(1)` 包装不在此列
- 排序使用 `ASC NULLS FIRST`／`DESC NULLS LAST` 表达升序 NULL 在前、降序 NULL 在后
- 大小写折叠直接使用 `lower()`（引擎 `lower` 只折叠 A-Z）
- `BinaryText` 渲染为 `(expr COLLATE binary)`：collation 用裸标识符，整个被修饰表达式加括号，满足谓词上下文的解析要求；仅作用于字符串类型，IPv4 子网筛选的二进制前缀范围比较据此保持字节序
- `UtcDaysAgo` 将日期与时间两半各自 `date_format` 后用 `concat` 连接，`concat` 从任一参数传播 NULL
- `EpochMillisToUtc` 按出现顺序重述值五次（日期半两次、时间半两次、毫段一次），毫段为负安全余数 `mod(mod(v, 1000) + 1000, 1000)`，秒段 `CAST((v - rem) / 1000 AS BIGINT)` 整除无小数且防 `/` 产生小数类型；墙钟为纪元锚点日历算术 `date_format(timestampadd('SECOND', 秒段, TIMESTAMP '1970-01-01 00:00:00'), '%Y-%m-%d'／'%H:%i:%s')`，不依赖会话时区（DST 会话下 `from_unixtime` 类渲染会在跨偏移期输入上偏移一个 DST 量）；毫段经 `right(concat('000', CAST(rem AS varchar)), 3)` 左补零取三位；`concat` 从任一参数传播 NULL
- UTC 时间桶仅支持时／日／月三个单位与三种编码：`DateTimeUtc` 的时／日桶在毫秒输出模式下按 UTC 纪元对齐。普通时桶用 `time_floor`，日／月桶用 `date_trunc`；`Date` 桶直接取 `date_trunc` 的日期结果；`EpochMillis` 桶在日历范围守卫 `CASE` 内按出现顺序重述值，纪元锚点为 `TIMESTAMP '1970-01-01 00:00:00'`，月桶用整日 `timestampadd` 加月截断 `timestampdiff`
- 地区时间桶渲染为三参 `date_trunc('day'/'month', ts, zone)`，单位开放 Day／Month：`DateTimeUtc` 成员外包 `CAST(... AS TIMESTAMP)`（naive 值按 UTC 解释）；`EpochMillisToUtc` 组合传入时直接渲染原始整型毫秒值（引擎按纪元毫秒解释）；时区符号参数渲染为宿主绑定记号 `:__dari_<index>`，不进入出现序绑定，返回值为桶起点的绝对时刻
- 联结组对齐使用固定语义别名 `__q_left`／`__q_right` 与 NULL 安全等值算子 `<=>`；计数包装、分区 Top-N、结果选择分别使用 `__q_count`、`__q_partitioned`（含 `__q_pk_<i>`／`__q_ok_<j>`／`__q_rn`）、`__q_result`
- 排名键比较渲染为直接标量子查询，键在 SELECT 与 GROUP BY 中各自重述
- 无 GROUP BY 的 HAVING 原生渲染；OFFSET 要求同层显式 LIMIT，外层结果选择独立应用
- 结果选择（`ResultSelection`）在查询外包装 `SELECT <列> FROM (…) AS __q_result ORDER BY … LIMIT <take 字面量>`，take 经 `public_take` 限定在 1..500；带类型化投影时该层即最终结果层，ORDER BY 与 LIMIT 位于最外层，投影列以 `` `from` AS `to` `` 重命名输出
- 时间值按 `?` 位置占位符和绑定发布。OneQuery 提交端接收 SQL 全文，实际内联由集成方的 `UqlExecutor` 实现。`uql::datetime_literal` 提供 RFC3339 UTC 文本到 `YYYY-MM-DD HH:MM:SS` 的格式转换，截去毫秒并拒绝非规范输入。对带毫秒的比较值直接截断会改变查询边界。提交端采用秒精度时，需根据比较运算符和源字段精度确定边界，再通过实际引擎验证半开窗口

## 拒绝场景

- 时间桶单位 `Year`／`Quarter`／`Week` 均显式失败；符号参数 `Expr::Parameter` 与 SQL 方言一样渲染为宿主绑定记号 `:__dari_<index>`（负索引失败），不进入出现序绑定
- 渲染失败通过现有带索引的批量诊断返回

执行适配器必须支持所生成的 UQL 函数（含 `EpochMillisToUtc` 用到的 `timestampadd`、`date_format`、`right` 与 `CAST … AS BIGINT`／`AS varchar`，以及地区时间桶的三参 `date_trunc(unit, ts, timezone)`）、窗口函数、位置绑定和 `COLLATE binary` 文本排序规则。
能完成渲染并不证明不同 UQL 引擎或底层数据源的执行等价性。

## 验证

从仓库根目录使用 release 版 Telora：

```sh
TELORA=../telora/target/release/telora
"$TELORA" --with-memory-limit 1024 --request-fuel 100000 -C ontology test uql
"$TELORA" --with-memory-limit 1024 --request-fuel 100000 -C ontology test publication
node scripts/check-uql.mjs "$TELORA"
```

`uql` 覆盖渲染契约、位置绑定和类型化协议的方言路由；`publication` 覆盖 transform 信封接受 `Uql`。默认请求燃料会在用例跑完前耗尽并给出 `all fuel consumed by WebAssembly`，验证时显式给出 `--request-fuel`。
Node.js 参考测试在 SQLite 内执行生成的 UQL，核对结果及日期边界。OneQuery 执行需要对应引擎的集成测试。
SQLite 参考执行属本地验证工具，不随仓库交付；真实 UQL 引擎的日历／格式化函数和引擎专有正则行为仍需引擎集成检查。

## 受检整数解析

`checked_parse_unsigned_text` 探针覆盖前导零、越界与非数字。每次解析通过 `emit_n` 重述输入 26 次，按出现顺序绑定参数。可在目标引擎上按 [能力包回放说明](../../evaluations/uql-capabilities/README.md) 复核 CASE、char_length、instr 与 BIGINT 行为。
