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
