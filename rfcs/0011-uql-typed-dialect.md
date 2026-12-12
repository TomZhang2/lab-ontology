# RFC 0011：类型化模型协议开放 UQL 方言

- 状态：实施中
- 范围：ontology/src/typed_query.telora、ontology/src/typed_query_protocol.telora、ontology/src/uql.telora、对应测试与文档；不改动 intent/sqlite/postgres 模块，不提供引擎执行实现
- 关联：[RFC 0010](0010-uql-dialect-positional-port.md)（UQL 渲染器与位置参数契约）

## 目的

RFC 0010 把 UQL 渲染器移植到本仓库，但只到渲染层：`typed_query::Dialect` 仍是 `enum { Sqlite, Postgres }`，`ontology/model` 的 transform 收到 `dialect: "Uql"` 时在信封解码阶段失败。DARI 引擎因此无法选择 UQL 方言。

本 RFC 把 UQL 接入类型化模型协议：transform 信封接受 `Uql`，模型按 UQL 渲染 SQL 并以出现顺序展开绑定，执行由宿主侧的集成方完成。

## 设计

- `typed_query::Dialect` 增加 `Uql`；`typed_query::build_query` 按 dialect 路由到 `uql::build_query_deny_none`
- `uql::build_query_deny_none(ast, columns)` 与 SQLite、PostgreSQL 入口同形：`columns` 为空时等于 `build_query`；否则在计划渲染之后、最终结果选择之前包装 `SELECT * FROM (…) AS __dari_nonnull WHERE __dari_nonnull.<col> IS NOT NULL …`，标识符使用反引号，包装不新增绑定，位置绑定随包装后的渲染上下文按出现顺序输出
- transform 的 `union_all` 包装按方言引用标识符：UQL 使用反引号，SQL 方言保持双引号；UQL 与 PostgreSQL 一样输出 `ASC NULLS FIRST` / `DESC NULLS LAST`
- 分支常量参数保持 `:__dari_<index>` 形态，由宿主按方言绑定；UQL 走纯位置 `?`
- 符号参数 `Expr::Parameter(index)` 由 UQL 渲染器渲染为宿主绑定记号 `:__dari_<index>`，与 SQLite、PostgreSQL 渲染器一致；负索引失败。RFC 0010 把该词汇列为 fail-closed，但类型化协议把筛选常量、阈值与分支常量都作为符号参数下发，拒绝它会让 UQL 方言无法服务任何带条件的查询。记号不进入出现序绑定，宿主在 UQL 模式下按文本顺序把 `:__dari_<index>` 与裸 `?` 一并绑定为位置参数

## 拒绝场景

- `pivot` 步骤在 `dialect` 为 `Uql` 时于检查期显式失败（`UQL dialect does not support remote pivot`）：远端透视由宿主用 SQL 方言生成包装查询，UQL 没有对应的透视渲染契约
- RFC 0010 列出的其余 fail-closed 词汇（年／季／周桶）行为不变，通过带索引的批量诊断返回
- 能完成渲染不证明引擎执行等价性；执行适配器必须支持所生成的 UQL 函数、窗口函数与位置绑定，并按模型发布的存储编码返回值（例如 `DateTimeUtc` 的 ISO 毫秒带偏移文本）

## 改动清单

| 文件 | 改动 |
| --- | --- |
| ontology/src/uql.telora | 拆出 `render_plan` 与 `finish_query`；新增 `build_query_deny_none`；`Expr::Parameter` 渲染为 `:__dari_<index>` |
| ontology/src/typed_query.telora | `Dialect` 增加 `Uql`，`build_query` 路由 |
| ontology/src/typed_query_protocol.telora | `union_all` 标识符引用与 NULL 排序按方言；`pivot` 在 UQL 下拒绝 |
| ontology/tests/uql.telora | 非空包装与位置绑定、非法列名、类型化路由、符号参数记号用例 |
| ontology/tests/publication.telora | transform 接受 `dialect: "Uql"` 并到达 UQL 渲染器 |
| ontology/docs/UQL.md、DIALECT-CONTRACT.md、QUERY.md、DARI-INPUT.md | 同步协议陈述与验证命令 |

## 验收

- `telora --with-memory-limit 1024 -C ontology check --lib` 通过
- `telora --with-memory-limit 1024 --request-fuel 100000 -C ontology test uql`、`test publication`、`test uql_intent` 通过
- `node scripts/check-uql.mjs <telora>` 通过
- 下游 DARI 引擎以 `dialect: "Uql"` 打开 IC 模型时，`transform` 不再返回 `expected a declared enum variant`

## 修订记录

- 2026-12-10：`ZonedTimeBucket` 在 UQL 方言下渲染为三参 `date_trunc`（[#187](https://github.com/hh9527/lab-ontology/issues/187)），类型化协议的 `calendar_bucket` 投影随渲染放行；本 RFC 拒绝场景中地区桶随 RFC 0010 修订移出 fail-closed 清单
- 2026-12-09：`BinaryText` 从 fail-closed 清单移除，UQL 渲染为 `(expr COLLATE binary)`，见 [#179](https://github.com/hh9527/lab-ontology/issues/179)
- 2026-12-09：`EpochMillisToUtc` 在 UQL 方言下渲染（[#174](https://github.com/hh9527/lab-ontology/issues/174)），类型化协议的 `to_datetime_utc(EpochMillis)` 直投影与 `utc_bucket` 内层转换随渲染放行；本 RFC 拒绝场景中该词汇随 RFC 0010 修订移出 fail-closed 清单

## 受检解析的授权边界

`ScalarFunction::CheckedParse(kind)` 只表达编码和值域。单位守恒在模型准备期校验，查询计划按具体 kind 授权。参见[方言契约](../ontology/docs/DIALECT-CONTRACT.md)。
