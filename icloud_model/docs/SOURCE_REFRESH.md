# 来源与模型维护

## 事实来源

`data/source_catalog.json` 保存来源表、字段、关系条件及文件散列。`data/source_exceptions.json` 记录已审查的补充字段、身份依据、枚举恢复和无效来源关系。数据库结构是输入现状。

从元数据快照刷新目录时，导入器排除已退役的逻辑实体，并同时排除以这些实体为起点或终点的关系。

目录中的 `table` 使用来源 YAML 的逻辑实体名。`properties` 保留原始元数据，包括来源声明的 `dte.twin.tableName`。每条记录的 `file` 和 `sha256` 对应原始 YAML。

`src/typed/` 是业务模型的声明来源，维护存储映射、业务类型、可用算子、统计总体和关系。来源字段类型不自动授予业务运算能力；模型作者根据证据显式增强 Property。

## 单位声明

目录的 `unitName` 与 `unitType` 是单位的唯一来源，`just check-link` 逐列核对模型单位与目录单位。目录没有声明单位的列，按 `data/source_exceptions.json` 中的台账管理：`unit_overrides` 登记已审查的单位差异，`legacy_unit_debt` 登记模型声明而目录没有依据的单位，`unit_unconfirmed` 登记没有单位或声明存在争议的列。每条记录携带推断依据，台账前提不再成立时检查报告过期。各列的依据汇总见 [单位推断记录](UNIT_INFERENCES.md)。

## 更新步骤

1. 更新 source_catalog 并核对源文件散列
2. 在对应声明模块维护类型、字段映射、能力与外置关系
3. 执行 [模型验收](TYPED_MIGRATION.md#验收)
4. 涉及合成数据合同的变更，同步 generation-contract.json 并核对生成数据

## 对账规则与例外账本

`scripts/check-source-link.mjs` 在常规表、列、标量、可空性、单位与外键对账之外，额外执行两项语义发布核对。

### 封闭枚举发布核对（`UNPUBLISHED_CATALOG_ENUM`）

当来源目录中的列满足封闭枚举启发式条件（值数量在 1 到 64 之间、去除纯哨兵项 `-1` / `--` 后非空，且来源为 `dte.enum.values` 时至少包含一个有效的非哨兵 `valueDesc_cn` 标签），并且该物理列已映射到模型字段但模型尚未发布任何非空 `wires` 维度时，对账脚本会报告 `UNPUBLISHED_CATALOG_ENUM`。已有非空 `wires` 的维度继续由 `MISSING_ENUM_WIRE` 校验值覆盖完整性。

### 知识图谱中文别名核对（`MISSING_CN_IN_KNOWLEDGE`）

当传入 `--wasm` 且 Wasm 自定义段 `telora.build.information` 中的 `entries['ontology.knowledge']` 包含 `program` 与 `data` 时，脚本通过 `new Function('data', publication.program)(publication.data)` 执行知识构建程序得到 `graph` 与 `vocabulary`，并核对以下三类中文语义发布：

- 度量中文名称：来源 `columnType` 为 `measure` 且 `businessName_cn` 包含中文（排除 `ID`、`名称`、`名字`、`编码`、`编号`、`备注`、`描述`、`说明` 等通用噪声词）的列，在已发布的非计数度量词条（`name`、`aliases`、`doc`）中须覆盖该中文名称，或在 `data/knowledge_term_mappings.json` 中声明已验证的改写映射
- 枚举值中文别名：封闭枚举列上包含可核对中文描述 `valueDesc_cn` 的枚举项，在对应已发布维度 `canonical_values` 关联类型值词条（`id`、`label`、`name`、`aliases`、`doc`）中须存在包含中文字符（CJK）的文本并按正向子串匹配该中文描述，或在 `data/knowledge_term_mappings.json` 中声明对应编码的改写映射
- 布尔语义中文标签：来源标量为 `Bool` 且 `description_cn` 包含 `{true: '...', false: '...'}` 业务标签的列，须在对应已发布维度词条覆盖可核对的 `businessName_cn`；若该列通过 `@v::map` 发布了闭域枚举取值词条，则 `true` / `false` 标签须分别在对应 `true` / `false` 取值词条中匹配（或通过 `knowledge_term_mappings.json` 映射），否则在维度词条组合文本中核对

脚本同时输出非阻断的可观测性指标 `dimensionCnChecked` 与 `dimensionCnMatched`，用于统计来源 `columnType` 为 `dimension` 且 `businessName_cn` 可核对的已发布维度的中文名称覆盖情况。仅传入 `--contract` 或使用不含 `program` 的 Wasm 时，不执行知识图谱中文核对，也不检查中文映射与例外账本。

### 词条改写映射与例外账本

- `data/knowledge_term_mappings.json`：一等公民的目录词条消歧与规范化映射表，按 `measures`、`enum_values`、`boolean_semantics` 维护 `catalog_cn` 到 `published_cn` 的显式改写关系。当映射的 `published_cn` 未出现在知识词条时触发 `UNMATCHED_TERM_MAPPING`；当 `catalog_cn` 与当前目录不一致、知识词条已直接覆盖原始目录名或映射未命中有效目录列/编码时触发 `STALE_TERM_MAPPING`
- `data/source_exceptions.json`：通过互斥账本管理尚未修复或确认豁免的差异，条目均以 `table.column` 为键；已修复或重叠的条目会触发对应的 `STALE_*` 报错：
  - `enum_overrides` / `legacy_enum_debt`：分别记录已确认豁免和遗留待治理的 `UNPUBLISHED_CATALOG_ENUM` 列；二者同时存在或来源/模型状态已变化时触发 `STALE_ENUM_OVERRIDE` 或 `STALE_ENUM_DEBT`
  - `knowledge_cn_overrides` / `legacy_knowledge_cn_debt`：分别记录已确认豁免和遗留待治理的 `MISSING_CN_IN_KNOWLEDGE` 列，支持可选字段 `kind`（`measure`、`enum_value` 或 `boolean_semantics`）校验；`kind` 不匹配、列已满足中文覆盖（含经 `knowledge_term_mappings.json` 映射覆盖）或键重叠时触发 `STALE_KNOWLEDGE_CN_OVERRIDE` 或 `STALE_KNOWLEDGE_CN_DEBT`
