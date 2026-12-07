# 单位推断记录

本文汇总来源目录没有声明单位、或声明与其他上游证据不一致的列，以及每一列的推断依据。机器可校验的版本在 `data/source_exceptions.json`，`just check-link` 逐项核对其前提是否仍成立。

证据取自 `icloud-corpus@19afe36`（元数据快照、历史快照、人工用例、数据包生成器）和本仓目录快照。数据包是合成数据，生成器取值只能说明造数者的理解，不能作为真实单位的证据。

## 记录方式

| 台账 | 含义 | 前提 |
|---|---|---|
| `legacy_unit_debt`，`kind` 为 `model_only` | 模型声明了单位，目录没有声明，`assumed_unit` 写明所采用的单位 | 目录仍无单位，模型单位等于 `assumed_unit` |
| `unit_unconfirmed`，`kind` 为 `undeclared` | 目录和模型都没有单位，推断单位写在 `inference.conclusion` | 目录和模型仍都无单位 |
| `unit_unconfirmed`，`kind` 为 `disputed` | 目录和模型声明了同一单位，但其他上游证据与之矛盾 | 目录与模型仍声明同一单位 |

每条记录都带 `reason` 和 `inference`。`inference` 包含结论、置信度、证据列表 `evidence`、反证 `counter_evidence`、待确认问题 `open_question` 和记录日期。缺少 `reason` 或 `evidence` 的 `unit_unconfirmed` 条目报 `UNIT_UNCONFIRMED_NO_RECORD`，前提不再成立的条目报 `STALE_UNIT_UNCONFIRMED`。

上游确认单位后，删除对应条目，并在模型中声明单位或在目录中补齐。

## 已在模型中声明、目录无依据的单位

| 列 | 模型单位 | 置信度 | 依据 |
|---|---|---|---|
| `SYS_StorageDisk.wearRate` | `%`，ratio，scale 0.01，字符串存储 | 单位种类高，数值刻度中 | 目录描述为 "in percentage"；上游 v0.1.0 快照声明 `percent/ratio`，2026-11-28 导出未声明；人工用例"磨损率为13%"对应 `wearRate = 13`；同类列 `remainingLifespan` 目录声明 percent |
| `EnterpriseNetworkLTP.ifMtu` | `byte`，data_size，scale 1 | 中 | MTU 按定义以字节计；能力归纳文档写"MTU（integer，字节）"；用例中的 ifMtu 常量不一致，不作为证据 |
| `NetworkDeviceInterfaceKPI` 的六个包速率列：`ifInPktSpeed`、`ifOutPktSpeed`，以及多播、广播各 In 与 Out | `packets/s`，packet_rate，scale 1 | 高 | 上游显示单位 `valueFormat.unit` 为 `packets/s`；人工用例以 packets/s 给出阈值，例如"接收包速率不低于90.3178packets/s"；合成数据按字节速率折算的包长不到 1.3 字节，不能反证也不能确认 |

## 未声明单位的列

| 列 | 推断单位 | 置信度 | 依据与缺口 |
|---|---|---|---|
| `PhysicalServerView.serviceDuration` | 秒 | 低 | 用例值 31536000 等于 365 x 86400；没有任何文本写明单位；设计决定不推断未确认的时间角色 |
| `PhysicalServerMemory.bitWidth` | 位 | 中 | 名称为位宽，用例值 64 和 72 符合总线位宽；模型没有位宽量纲，不借用 data_size |
| `PhysicalServerMemory.frequency` | MHz | 低 | 示例值 2400 至 3200 属 MHz 量级；没有文本写明单位 |
| `SYS_StorageDisk.speed` | rpm | 低 | 描述为硬盘转速；字符串存储；没有文本写明单位 |
| `SYS_Chassis.height` | 机架单位 U | 低 | 描述为高度；字符串存储；合成数据把 `2U` 写进值本身 |

## 声明与证据矛盾的列

| 列 | 现行声明 | 矛盾证据 | 待确认 |
|---|---|---|---|
| 八个 `*OctetsSpeed`（`NetworkDeviceInterfaceKPI`、`PonDeviceEthernetPortKPI`、`PonDeviceOnuKPI`、`PonDevicePonPortKPI` 各 In 与 Out） | `bytes_per_second`，模型 byte/s | 同一元数据的显示单位为 `bps`；2026-11-30 快照迁移前，`NetworkDeviceInterfaceKPI`、`PonDeviceOnuKPI`、`PonDevicePonPortKPI` 的六列目录单位为 `bits_per_second` | 存储值是字节每秒还是位每秒，`bps` 是否只是显示标签 |
| `PhysicalServerProcessor.frequency` | `hertz`，模型 Hz | 缺陷台账 MD-7 记录的取值为 2600、2800、2900、3200，属 MHz 量级；考题 C8-022 按 MHz 读取 | 生产数据单位；若为 MHz，模型单位改为 MHz |
| `PhysicalServerDisk.capacity` | `megabyte`，模型 MB | MD-7 记录的取值为 480、960、2000、3740、4000、4800、7480，按 MB 读不到 8 GB，对服务器硬盘偏小 | 对照已知型号的生产行，例如 960 GB 固态盘 |

这三项只是反证信号，取值来自合成数据包，不构成测量。模型当前沿用目录声明。

## 验证真实单位的方法

- `serviceDuration`：取真实行，计算（采集时刻 − `serviceStartTime`）/ `serviceDuration`，`serviceStartTime` 为毫秒时间点时，比值接近 1000 表示秒；合成数据包中两者互不关联，不能用于这项核对
- `capacity` 与 `frequency`：取已知型号的生产行，对照存储值与型号标称值
- `*OctetsSpeed`：取已知带宽的接口，对照存储值与接口速率
