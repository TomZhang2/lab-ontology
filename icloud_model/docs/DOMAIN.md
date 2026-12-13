# IC 领域边界

模型从现有数据库与来源目录出发，通过类型和 Property 表达允许的业务查询空间。

- 身份、Reference 与外置 Relation 表达指代与连接；名称字段不自动成为身份
- 关系基数与连接键分别声明，数据表有同名字段不构成连接证明
- 称谓、指代、分类、指标各自具有显式查询能力
- newtype 限定代数能力；样本统计由模型声明，物理数字类型不自动允许 Sum
- 原始值字段保留 wire 表达，分类计算字段保留具名业务值；排序单独授权
- 同一主体可在多个数据集承载属性；统计总体与聚合规则属于具体承载场景
- 没有唯一性证据的来源表可发布字段与主体知识，但不虚构 grain

[类型模型](TYPED_MIGRATION.md)说明入口与验收，[来源维护](SOURCE_REFRESH.md)说明事实来源及更新方法。

## 资源范围与接入身份

`ic::DeviceBase::ALL` 的七个成员覆盖六类受管设备。OLT 和 ONU 来自同一份 PON 台账，属于同一资源域。按 PON 资源全集查询时使用 `ic::PON_DEVICE`，其中也包含无源分光器。接入终端独立计数。跨域的设备键由 `resource_kind` 与 `device_id` 共同构成。

终端的 `access_device_id` 可指向网络和 PON 台账。模型用公开关系匹配各自的完整主键。只有唯一命中时，`access_resource_kind` 与 `access_target_id` 才能确定接入设备。用 `access_resolution` 核对原始引用为空、无命中、跨域歧义和唯一命中的数量。先按设备键确定排名，再按同一对键获取指标，能保留缺采设备的入选资格。

## 观测与事实边界

| 对象 | 依据及边界 |
|---|---|
| 整机 CPU | `ic::DeviceCpuSample::ALL` 保留各来源的原始采样频率，以 `ts` 为观测时间，使用同一百分比类型。网络、服务器、PON 各有采样源，存储与 FC 共用采样源。仅纳入唯一匹配到台账主体的采样，单板观测独立发布 |
| 设备属性 | 采样关联的名称、IP、站点和状态取自当前台账。不能据此推断采样时刻的台账历史 |
| PON 当日不可达比率 | 保留采样时刻记录的当日指标。来源没有声明日内累计起点与分母 |
| 告警状态 | `T_CURRENT_ALARM` 的清除与确认分别由 `CLEARED` 和 `ACKED` 表达，数据集包含已清除和未清除记录 |
| 服务启动 | `service_start_time` 按 UTC 毫秒时间戳（`EpochMillis`）发布，表示服务启动时间，支持时间过滤与比较；它不等于设备投入使用时间，非空不能证明已录入投运时间 |
| 硬盘 | 硬盘台账分为 `ic::SERVER_DISK` 与 `ic::STORAGE_DISK` 两张独立表，未指明来源或单侧按盘名落空时应检查两源；跨源容量比较使用 `capacity` 与 `total_capacity_mb`（同为 MB）。存储盘来源枚举 `disk_type` 同时包含 SAS、SATA、SSD、M.2 等类别，仅凭接口类型不能确定机械或固态介质 |
| 电源状态 | 电源部件分布在 `ic::NETWORK_SLOT`（`function_type = Pwr`）、`ic::SERVER_POWER_SUPPLY` 与 `ic::STORAGE_POWER_SUPPLY` 三源。健康状态 `unified_health_status` 中 `Fault`（2）仅表示故障，异常或非正常为排除 `Unknown`（0）与 `Normal`（1）后的其余状态（含 `Offline` 等）；存储电源另有独立运行状态轴 `running_status`（`Offline` 为 28） |
