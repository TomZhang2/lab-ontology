import { buildAuditMatrix } from './registry.mjs';

const matrix = buildAuditMatrix();
if (process.argv.includes('--markdown')) {
    const header = '| 域模块 | 覆盖面 | 能力探针 | 能力规则 | 独立语义规则 | 已捕获缺陷 | 缺陷 ID |';
    const divider = '|---|---|---|---|---|---|---|';
    const rows = matrix.domains.map(d =>
        `| \`${d.id}\` | ${d.surface} | ${d.capabilityProbes} | ${d.capabilityRules} | ${d.executableSemanticRules} | ${d.totalDefects} | ${d.defectIds.length ? d.defectIds.map(id => `\`${id}\``).join(', ') : '-'} |`
    );
    const total = `| **合计 (${matrix.totals.domains} 域)** | - | **${matrix.totals.capabilityProbes}** | **${matrix.totals.capabilityRules}** | **${matrix.totals.executableSemanticRules}** | **${matrix.totals.totalDefects}** | - |`;
    console.log([header, divider, ...rows, total].join('\n'));
} else {
    console.log(JSON.stringify(matrix, null, 2));
}
