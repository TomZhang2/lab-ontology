# 编译器优先用 TELORA_BIN，其次用 PATH 上的 telora。
# 构建参数取自 USAGE.md 与 icloud_model/docs/TYPED_MIGRATION.md。

set shell := ["bash", "-euo", "pipefail", "-c"]

telora := env_var_or_default("TELORA_BIN", "telora")

_check_telora:
    #!/usr/bin/env bash
    set -euo pipefail
    command -v "{{telora}}" >/dev/null || { echo "找不到 telora：设置 TELORA_BIN 或把它放进 PATH" >&2; exit 1; }

# 默认制品：IC 领域的统一模型服务，产物为 dist/ic-model.wasm。
build: _check_telora
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p dist
    "{{telora}}" -C icloud_model build @src/lib --staged \
      --initialization-fuel 400000 --request-fuel 100000 --with-memory-limit 2048 \
      -o dist/ic-model.wasm
    ls -l dist/ic-model.wasm

clean:
    rm -rf dist

# 链接对账与可空性保持单测（零外部依赖）。
test-link:
    node --test scripts/tests/check-source-link.test.mjs scripts/tests/check-nullability-preservation.test.mjs

# 校验构建产物与源目录契约对齐。
check-link:
    node scripts/check-source-link.mjs --wasm dist/ic-model.wasm --contract icloud_model/data/generation-contract.json

# 校验 IC 六类受管设备命名归一化及统一查询模板（需传入 Wasm 与 DARI 适配器路径）。
check-device-naming wasm="dist/ic-model.wasm" adapter="":
    #!/usr/bin/env bash
    set -euo pipefail
    adapter_path="{{adapter}}"
    if [[ -z "$adapter_path" ]]; then
      adapter_path="${DARI_MODEL_ADAPTER:-}"
    fi
    [[ -n "$adapter_path" ]] || { echo "请传入 adapter 参数或设置 DARI_MODEL_ADAPTER" >&2; exit 1; }
    node --experimental-strip-types scripts/check-icloud-device-naming.mjs "{{wasm}}" "$adapter_path"

# L0：UQL 渲染契约与拒绝场景的 Telora AST 单元测试。
test-uql-ast: _check_telora
    "{{telora}}" --with-memory-limit 1024 --request-fuel 100000 -C ontology test uql

# 分区窗口必须重述表达式。复用 found.sql 会丢掉位置参数绑定。
test-uql-partition-restatement:
    node --test scripts/tests/check-uql-partition-restatement.test.mjs

# L1-L3：校验独立语义、不变量、能力包字节锁定、反例包与适配器回放测试。
test-uql-capabilities: _check_telora
    #!/usr/bin/env bash
    set -euo pipefail
    temp_dir=$(mktemp -d "${TMPDIR:-/tmp}/uql-capabilities.XXXXXXXX")
    trap 'rm -rf "$temp_dir"' EXIT
    suite=evaluations/uql-capabilities
    node "$suite/record.mjs" "{{telora}}" "$temp_dir/capabilities.json"
    cmp "$suite/capabilities.json" "$temp_dir/capabilities.json"
    node "$suite/record-counterexamples.mjs" "{{telora}}" "$temp_dir/counterexamples.json"
    cmp "$suite/counterexamples.json" "$temp_dir/counterexamples.json"
    node "$suite/check-rejection-parity.mjs" "{{telora}}"
    node --test "$suite/suite.test.mjs" "$suite/check-rejection-parity.test.mjs"

# L3 本地参考：基于共享 UQL shim 在 SQLite 中回放生成的 UQL 集成用例。
test-uql-reference: _check_telora
    node scripts/check-uql.mjs "{{telora}}"

# 输出按 QueryAst 域组织的覆盖与缺陷审计矩阵。
uql-audit-matrix:
    node evaluations/uql-capabilities/audit-matrix.mjs --markdown

# UQL 编译与方言验证全链路（AST 契约 + 能力探针与反例 + 本地参考执行）。
test-uql-all: test-uql-ast test-uql-capabilities test-uql-reference
