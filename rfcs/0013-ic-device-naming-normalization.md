# IC 受管设备对象与公共字段命名归一化

关联 [#209](https://github.com/hh9527/lab-ontology/issues/209)、[#193](https://github.com/hh9527/lab-ontology/issues/193)、[#105](https://github.com/hh9527/lab-ontology/issues/105)、[#182](https://github.com/hh9527/lab-ontology/issues/182) 与 [#200](https://github.com/hh9527/lab-ontology/issues/200)。

## 背景与目标

在按设备身份筛选、按厂商统计设备数以及跨设备切换查询模板时，IC 受管设备集合 `ic::DeviceBase::ALL` 覆盖的六类核心受管设备（网络、PON、服务器、FC 交换机、存储、协作）长期存在命名分裂：FC 交换机与协作设备使用来源表风格 Dataset ID `source_FCSwitchDevice` / `source_EntCollaborationElement` 与字段 `raw_id`，各设备的身份维度分散为 `device_id`、`pon_id`、`id`、`storage_device_id`，厂商字段与维度也混用 `manufacturer`、`raw_manufacturer`、`device_manufacturer`、`server_manufacturer`。同时，`server_device.id` 未标注筛选能力而处于 `filterable = false`。

本规范将 `ic::DeviceBase::ALL` 全部六类受管设备（含 PON 角色虚拟子集 `pon_olt_role` 与 `pon_onu_role`）的 Dataset ID、公共身份字段/维度以及物理表已有的厂商字段/维度统一到一致规则，对物理源客观缺失的项显式登记例外，同时严格保持物理表名、物理列名、身份类型、关系拓扑及公开 DARI 符号的兼容性。

## 三层命名边界

模型在仓库中显式区分以下三层命名：

| 层级 | 作用范围 | 命名规范 | 示例 |
|---|---|---|---|
| 物理表与物理列 | 源目录 `source_catalog.json` 与 SQL 执行层 | 保持上游数据库原生命名不变 | 表 `FCSwitchDevice` / `EntCollaborationElement`、列 `id` / `manufacturer` |
| 模型 Dataset ID 与模型字段 | `@domain::dataset` 第一参数、`ontology.knowledge` 与 `generation-contract.json` | 统一采用语义 `snake_case`，公共字段在数据集作用域内去前缀、去 `raw_` | `fc_switch_device`、`collaboration_device`、字段 `id` / `manufacturer`、维度 `id` / `manufacturer` |
| 公开 DARI 符号与行类型 | `icloud_model/src/lib.telora` 的 `dataset_symbols` 与领域类型 | 数据集用 `ic::UPPER_SNAKE_CASE`，行类型用 `ic::PascalCase`，成员优先保留归一化短名 | `ic::FC_SWITCH`、`ic::COLLABORATION_DEVICE`、`ic::FcSwitchById`、`ic::CollaborationById` |

## 公共 Dataset ID 规则与 `source_*` 盘点

### 命名规则

- 公共 Dataset ID 必须采用全小写语义 `snake_case`，受管设备台账数据集统一以 `<domain>_device` 命名，物理表名保留在 `@domain::dataset(<id>, <table>, <grain>)` 第二参数中
- 将 `source_FCSwitchDevice` 归一化为 `fc_switch_device`（保留物理表名 `FCSwitchDevice` 与身份类型 `FcSwitchById`），将 `source_EntCollaborationElement` 归一化为 `collaboration_device`（保留物理表名 `EntCollaborationElement` 与身份类型 `CollaborationById`）

### 其余 22 个 `source_*` 对象盘点与例外策略

当前模型共 46 个数据集。将 `source_FCSwitchDevice` 与 `source_EntCollaborationElement` 归一化后，其余 22 个保留 `source_*` Dataset ID 的对象如下（它们在 `icloud_model/src/lib.telora` 中已映射为语义 `ic::UPPER_SNAKE_CASE` 公开 DARI 符号，本变更作为历史来源 Dataset ID 例外暂予保留，避免一次性扩大契约破坏面）：

| 类别 | 数量 | Dataset ID 列表 | 已映射公开符号示例 |
|---|---|---|---|
| 非受管接入终端台账 | 1 | `source_EntTerminalElement` | `ic::TERMINAL_DEVICE` |
| 硬件部件台账 | 13 | `source_EnterpriseOpticalModule`、`source_PhysicalServerDisk`、`source_PhysicalServerNetworkAdapter`、`source_PhysicalServerOpticalModule`、`source_PhysicalServerPort`、`source_PhysicalServerProcessor`、`source_SYS_BackupPower`、`source_SYS_Chassis`、`source_SYS_Controller`、`source_SYS_Fan`、`source_SYS_PowerSupply`、`source_SYS_StorageDisk`、`source_SYS_StoragePort` | `ic::NETWORK_OPTICAL_MODULE`、`ic::SERVER_DISK`、`ic::STORAGE_DISK` |
| KPI 观测表 | 8 | `source_NetworkAPKPI`、`source_NetworkApRadioKPI`、`source_NetworkDeviceBoardKPI`、`source_NetworkDeviceOnlineKPI`、`source_PonDeviceEthernetPortKPI`、`source_PonDeviceKPI`、`source_StorageDeviceKPI`、`source_StorageHardDriveKPI` | `ic::NETWORK_AP_KPI`、`ic::PON_DEVICE_KPI`、`ic::STORAGE_DEVICE_KPI` |

## 六类受管设备公共字段与维度统一规范

在数据集作用域内，`ic::DeviceBase::ALL` 覆盖的六类受管设备（含 `pon_device` 派生的虚拟子集 `pon_olt_role`、`pon_onu_role`）的公共身份与厂商统一如下：

| Dataset ID | 公开数据集符号 | 物理表 | 身份类型 | 模型字段（身份 / 厂商） | 公开维度（身份 / 厂商） | 身份 `filterable` |
|---|---|---|---|---|---|---|
| `network_device` | `ic::NETWORK_DEVICE` | `EntNetworkElementView` | `ic::NetworkDeviceById` | `id` / `manufacturer` | `id` / `manufacturer` | `true` |
| `pon_device` | `ic::PON_DEVICE` | `EntPonElement` | `ic::PonElementById` | `id` / `manufacturer` | `id` / `manufacturer` | `true` |
| `pon_olt_role` | `ic::PON_OLT` | `EntPonElement` | `ic::PonElementById` | `id` / `manufacturer` | `id` / `manufacturer` | `true` |
| `pon_onu_role` | `ic::PON_ONU` | `EntPonElement` | `ic::PonElementById` | `id` / `manufacturer` | `id` / `manufacturer` | `true` |
| `server_device` | `ic::SERVER_DEVICE` | `PhysicalServerView` | `ic::ServerById` | `id` / `manufacturer` | `id` / `manufacturer` | `true` |
| `fc_switch_device` | `ic::FC_SWITCH` | `FCSwitchDevice` | `ic::FcSwitchById` | `id` / `manufacturer` | `id` / `manufacturer` | `true` |
| `storage_device` | `ic::STORAGE_DEVICE` | `HuaweiStorageDevice` | `ic::StorageById` | `id` / `manufacturer` | `id` / `manufacturer` | `true` |
| `collaboration_device` | `ic::COLLABORATION_DEVICE` | `EntCollaborationElement` | `ic::CollaborationById` | `id` / 无（物理表缺失） | `id` / 无（物理表缺失） | `true` |

说明与物理源客观例外如下：

- `server_device.id` 补充 `@g::filterable("id")`，使六类受管设备身份维度全部支持等值筛选，不再退化为 `filterable = false`
- `pon_olt_role` 与 `pon_onu_role` 继承自 `pon_device`，因此同步将 `pon_olt_id` / `pon_onu_id` 统一为 `id`，防止虚拟子集继承出重复身份维度
- 协作设备物理源客观例外：`EntCollaborationElement` 在 `source_catalog.json` 中仅包含 14 列，客观缺失 `manufacturer` 列，因此 `collaboration_device` 不虚构厂商字段/维度；`EnterprisePhysicalLink` 未定义协作设备连接端点，因此协作设备无物理链路关系
- PON 与 FC 厂商维度的 `groupable` 元数据标记与语义边界继续由 [#200](https://github.com/hh9527/lab-ontology/issues/200) 独立核对与收敛

## 旧名称迁移表与兼容策略

### 名称迁移表

| 类别 | 所属数据集 / 模块 | 旧名称 | 新名称 |
|---|---|---|---|
| Dataset ID | `fc_switch.telora` | `source_FCSwitchDevice` | `fc_switch_device` |
| Dataset ID | `collaboration.telora` | `source_EntCollaborationElement` | `collaboration_device` |
| 模型字段 / 粒度 | `fc_switch.telora`、`collaboration.telora` | `raw_id` | `id` |
| 模型字段 | `fc_switch.telora`、`pon_device.telora`、`pon_olt.telora`、`pon_onu.telora`、`storage.telora` | `raw_manufacturer` | `manufacturer` |
| 维度 / 公开成员 | `network_device` | `device_id`、`device_manufacturer` | `id`、`manufacturer` |
| 维度 / 公开成员 | `pon_device` | `pon_id` | `id` |
| 维度 / 公开成员 | `pon_olt_role` | `pon_olt_id` | `id` |
| 维度 / 公开成员 | `pon_onu_role` | `pon_onu_id` | `id` |
| 维度 / 公开成员 | `server_device` | `server_manufacturer` | `manufacturer` |
| 维度 / 公开成员 | `storage_device` | `storage_device_id` | `id` |

### 兼容策略与不变项

- Graph Intent（`nodes[].entity`）、`ontology.knowledge`（`datasets/<id>`）与 `generation-contract.json` 使用归一化后的新 Dataset ID（如 `fc_switch_device`、`collaboration_device`）；DARI 查询（`from(...)`）继续使用不变的公开数据集符号（如 `ic::FC_SWITCH`、`ic::COLLABORATION_DEVICE`），仅将公共身份与厂商成员名统一为 `.id` 与 `.manufacturer`
- `icloud_model/docs/public-symbol-renames.txt` 仅追踪公开 DARI 符号（`ic::*`）的变更记录；从未作为公开符号发布的模型内部字段（`raw_id`、`raw_manufacturer`）与 Dataset ID 迁移以本 RFC 迁移表为权威账本
- 物理表名与物理列名保持不变，现有物理库与合成数据表结构无需迁移
- 六类受管设备的身份锚点类型（`NetworkDeviceById`、`PonElementById`、`ServerById`、`FcSwitchById`、`StorageById`、`CollaborationById`）与公开 DARI 数据集符号（`ic::NETWORK_DEVICE`、`ic::PON_DEVICE`、`ic::SERVER_DEVICE`、`ic::FC_SWITCH`、`ic::STORAGE_DEVICE`、`ic::COLLABORATION_DEVICE`）保持不变
- 链路关系（`PHYSICAL_LINK_A_DEVICE`、`PHYSICAL_LINK_Z_DEVICE`、`PHYSICAL_LINK_ATTACHED_DEVICE`、`SERVER_DEVICE_AT_LINK_A_END` / `Z_END`、`PHYSICAL_LINK_ATTACHED_SERVER`、`STORAGE_DEVICE_AT_LINK_A_END` / `Z_END`、`STORAGE_DEVICE_ATTACHED_LINK`、`PON_DEVICE_AT_LINK_A_END` / `Z_END`、`PON_DEVICE_ATTACHED_LINK`、`FC_SWITCH_AT_LINK_A_END` / `Z_END`、`FC_SWITCH_ATTACHED_LINK`、`ic::DEVICE_ATTACHED_LINK`）、主设备告警关系（`ALARM_MAIN_*`）、抽象联合（`ic::DeviceBase::ALL`、`ic::DeviceCpuSample::ALL`）、终端多态引用（`references`）与 `ic::Vendor` 对齐已全部同步更新，方向与基数不变

## 统一查询示例

以下 DARI 查询模板仅需替换设备数据集名（以及筛选模板中的身份类型名），公共字段 `id` 在六类受管设备之间完全一致，`manufacturer` 在具备物理厂商列的五类设备之间完全一致：

### 身份筛选

```dari
data result = query_remote! {
    let d = from(ic::FC_SWITCH);
    let r = d |> filter(d.id == ic::FcSwitchById("dev-1"))
              |> project({id: d.id, maker: d.manufacturer});
    r |> order_by(asc(r.id)) |> truncate(20)
};
```

### 按厂商统计设备数

```dari
data result = query_remote! {
    let d = from(ic::FC_SWITCH);
    let g = d |> group_by({maker: d.manufacturer});
    let r = g |> project({maker: g.maker, n: count()});
    r |> order_by(asc(r.maker)) |> truncate(20)
};
```

### 任一端物理链路查询

```dari
data result = query_remote! {
    let d = from(ic::FC_SWITCH);
    let l = from(ic::PHYSICAL_LINK);
    let r = l |> filter(exists(ic::FC_SWITCH_ATTACHED_LINK, l, d, d.id == ic::FcSwitchById("dev-1")))
              |> project({link_id: l.physical_link_id, direction: l.physical_link_direction});
    r |> order_by(asc(r.link_id)) |> truncate(20)
};
```
