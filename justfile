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
