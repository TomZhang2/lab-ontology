#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  checkImportAgainstContract,
  checkKnowledgeChinese,
  checkSourceLink,
  extractImportSignatureFromContract,
  extractImportSignatureFromWasm,
  extractKnowledgeFromWasm,
  extractProviderSignatureFromCatalog,
  verifySqliteAgainstSignature,
} from './lib/source-link.mjs';

function parseArgs(argv) {
  const opts = {
    wasm: null,
    contract: null,
    catalog: 'icloud_model/data/source_catalog.json',
    catalogExplicit: false,
    exceptions: 'icloud_model/data/source_exceptions.json',
    exceptionsExplicit: false,
    termMappings: 'icloud_model/data/knowledge_term_mappings.json',
    termMappingsExplicit: false,
    sqlite: null,
    json: false,
    reportOnly: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextValue = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      return argv[++i];
    };

    switch (arg) {
      case '--wasm':
        opts.wasm = nextValue();
        break;
      case '--contract':
        opts.contract = nextValue();
        break;
      case '--catalog':
        opts.catalog = nextValue();
        opts.catalogExplicit = true;
        break;
      case '--exceptions':
        opts.exceptions = nextValue();
        opts.exceptionsExplicit = true;
        break;
      case '--term-mappings':
        opts.termMappings = nextValue();
        opts.termMappingsExplicit = true;
        break;
      case '--sqlite':
        opts.sqlite = nextValue();
        break;
      case '--json':
        opts.json = true;
        break;
      case '--report-only':
        opts.reportOnly = true;
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function usage() {
  return [
    'Usage: node scripts/check-source-link.mjs (--wasm <path> | --contract <path>) [options]',
    '',
    'Options:',
    '  --wasm <path>        Path to compiled Telora model .wasm',
    '  --contract <path>    Path to generation-contract.json',
    '  --catalog <path>       Path to source_catalog.json (default: icloud_model/data/source_catalog.json)',
    '  --exceptions <path>    Path to source_exceptions.json (default: icloud_model/data/source_exceptions.json)',
    '  --term-mappings <path> Path to knowledge_term_mappings.json (default: icloud_model/data/knowledge_term_mappings.json)',
    '  --sqlite <path>        Optional SQLite database to verify non-null assumptions',
    '  --json               Emit structured JSON report',
    '  --report-only        Always exit 0 even when errors are found',
  ].join('\n');
}

function groupByCode(items) {
  const grouped = new Map();
  for (const item of items) {
    if (!grouped.has(item.code)) {
      grouped.set(item.code, []);
    }
    grouped.get(item.code).push(item);
  }
  return grouped;
}

function formatHumanSummary(result) {
  const { ok, summary, errors, warnings, sqlite } = result;
  const lines = [];
  lines.push(`Source-Link Check: ${ok ? 'OK' : 'FAILED'}`);
  lines.push(
    `Tables: ${summary.tablesInModel} model / ${summary.tablesInCatalog} catalog | Physical columns checked: ${summary.physicalColumnsChecked}`,
  );
  lines.push(
    `Overrides active: ${summary.nonNullOverridesActive} | Stale entries: ${summary.staleEntries} | Enums matched: ${summary.enumColumnsMatched}/${summary.enumColumnsWithValues} (${summary.enumColumnsTotal} total) | Unpublished: ${summary.unpublishedCatalogEnums} | Enum overrides: ${summary.enumOverridesActive} | Enum debt: ${summary.enumDebtActive}`,
  );
  lines.push(
    `Units: ${summary.unitColumnsMatched}/${summary.unitColumnsInSource} matched | Unit overrides: ${summary.unitOverridesActive} | Unit debt: ${summary.unitDebtActive} | Unit unconfirmed: ${summary.unitUnconfirmedActive} | Model-only: ${summary.modelOnlyUnits}`,
  );
  if (summary.knowledgeChecked) {
    lines.push(
      `Knowledge CN: measures ${summary.measureCnMatched}/${summary.measureCnChecked} | enum values ${summary.enumValueCnMatched}/${summary.enumValueCnChecked} | dimensions ${summary.dimensionCnMatched ?? 0}/${summary.dimensionCnChecked ?? 0} | bool semantics ${summary.booleanSemanticsCnMatched ?? 0}/${summary.booleanSemanticsCnChecked ?? 0} | missing ${summary.missingCnInKnowledge ?? 0} | mappings ${summary.termMappingsActive ?? 0} | overrides ${summary.knowledgeCnOverridesActive ?? 0} | debt ${summary.knowledgeCnDebtActive ?? 0}`,
    );
  }
  if (sqlite) {
    lines.push(
      `SQLite check: ${sqlite.ok ? 'OK' : 'FAILED'} (${sqlite.checkedColumns} columns checked, ${sqlite.errors.length} errors)`,
    );
  }
  lines.push(`Errors: ${errors.length} | Warnings: ${warnings.length}`);

  if (errors.length > 0) {
    lines.push('');
    lines.push('Errors by code:');
    for (const [code, items] of groupByCode(errors)) {
      lines.push(`  ${code}: ${items.length}`);
      const preview = items.slice(0, 5);
      for (const item of preview) {
        lines.push(`    - ${item.message}`);
      }
      if (items.length > preview.length) {
        lines.push(`    ... and ${items.length - preview.length} more`);
      }
    }
  }

  if (warnings.length > 0) {
    lines.push('');
    lines.push('Warnings by code:');
    for (const [code, items] of groupByCode(warnings)) {
      lines.push(`  ${code}: ${items.length}`);
      const preview = items.slice(0, 5);
      for (const item of preview) {
        lines.push(`    - ${item.message}`);
      }
      if (items.length > preview.length) {
        lines.push(`    ... and ${items.length - preview.length} more`);
      }
    }
  }

  return lines.join('\n');
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    console.error(usage());
    process.exit(1);
  }

  if (opts.help) {
    console.log(usage());
    return;
  }

  if (!opts.wasm && !opts.contract) {
    console.error('Error: at least one of --wasm or --contract is required.');
    console.error(usage());
    process.exit(1);
  }

  const wasmBytes = opts.wasm ? readFileSync(resolve(opts.wasm)) : null;
  const wasmSig = wasmBytes ? extractImportSignatureFromWasm(wasmBytes) : null;
  const contractSig = opts.contract
    ? extractImportSignatureFromContract(JSON.parse(readFileSync(resolve(opts.contract), 'utf8')))
    : null;

  const importSig = wasmSig ?? contractSig;
  const catalogJson = JSON.parse(readFileSync(resolve(opts.catalog), 'utf8'));
  const exceptionsJson = JSON.parse(readFileSync(resolve(opts.exceptions), 'utf8'));
  const useDefaultTermMappings = !opts.catalogExplicit && !opts.exceptionsExplicit;
  const termMappingsPath =
    opts.termMappings && (opts.termMappingsExplicit || useDefaultTermMappings)
      ? resolve(opts.termMappings)
      : null;
  const termMappingsJson =
    termMappingsPath && (opts.termMappingsExplicit || existsSync(termMappingsPath))
      ? JSON.parse(readFileSync(termMappingsPath, 'utf8'))
      : null;
  const providerSig = extractProviderSignatureFromCatalog(
    catalogJson,
    exceptionsJson,
    termMappingsJson,
  );

  const linkResult = checkSourceLink(importSig, providerSig);
  const errors = [...linkResult.errors];
  const warnings = [...linkResult.warnings];

  const knowledge = wasmBytes ? extractKnowledgeFromWasm(wasmBytes) : null;
  const knowledgeResult = knowledge ? checkKnowledgeChinese(knowledge, providerSig) : null;
  if (knowledgeResult) {
    errors.push(...knowledgeResult.errors);
  }

  const drift = wasmSig && contractSig ? checkImportAgainstContract(wasmSig, contractSig) : [];
  if (drift.length > 0) {
    errors.push(...drift);
  }

  let sqlite = null;
  if (opts.sqlite) {
    sqlite = verifySqliteAgainstSignature(resolve(opts.sqlite), importSig, providerSig);
    if (sqlite.errors.length > 0) {
      errors.push(...sqlite.errors);
    }
  }

  const errorsByCode = {};
  const tablesWithErrors = new Set(linkResult.summary.tablesWithErrors);
  for (const err of errors) {
    errorsByCode[err.code] = (errorsByCode[err.code] ?? 0) + 1;
    if (err.table) tablesWithErrors.add(err.table);
    if (err.fromTable) tablesWithErrors.add(err.fromTable);
    if (err.toTable) tablesWithErrors.add(err.toTable);
  }

  const output = {
    ok: errors.length === 0,
    summary: {
      ...linkResult.summary,
      ...(knowledgeResult ? knowledgeResult.summary : {}),
      staleEntries: linkResult.summary.staleEntries + (knowledgeResult?.summary.staleEntries ?? 0),
      errorCount: errors.length,
      errorsByCode,
      tablesWithErrors: [...tablesWithErrors].sort(),
    },
    errors,
    warnings,
    ...(opts.wasm && opts.contract ? { drift } : {}),
    ...(sqlite ? { sqlite } : {}),
  };

  if (opts.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(formatHumanSummary(output));
  }

  if (errors.length > 0 && !opts.reportOnly) {
    process.exit(1);
  }
}

main();
