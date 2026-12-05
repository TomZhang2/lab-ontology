import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runPreservationSuite } from './lib/nullability-preservation.mjs';
import { extractImportSignatureFromWasm } from './lib/source-link.mjs';

function parseArgs(argv) {
  const positionals = [];
  let catalogPath = fileURLToPath(new URL('../icloud_model/data/source_catalog.json', import.meta.url));
  let exceptionsPath = fileURLToPath(new URL('../icloud_model/data/source_exceptions.json', import.meta.url));
  let seed = 42;
  let json = false;
  let reportOnly = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--report-only') {
      reportOnly = true;
    } else if (arg === '--catalog') {
      catalogPath = resolve(argv[++i] ?? '');
    } else if (arg.startsWith('--catalog=')) {
      catalogPath = resolve(arg.slice('--catalog='.length));
    } else if (arg === '--exceptions') {
      exceptionsPath = resolve(argv[++i] ?? '');
    } else if (arg.startsWith('--exceptions=')) {
      exceptionsPath = resolve(arg.slice('--exceptions='.length));
    } else if (arg === '--seed') {
      seed = Number(argv[++i]);
    } else if (arg.startsWith('--seed=')) {
      seed = Number(arg.slice('--seed='.length));
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  if (!Number.isSafeInteger(seed)) {
    throw new Error(`Invalid --seed value: ${seed}`);
  }

  const [artifact, adapter] = positionals;
  if (!artifact || !adapter) {
    throw new Error(
      'Usage: node scripts/check-nullability-preservation.mjs <ic-model.wasm> <telora-model.ts> [--catalog ...] [--exceptions ...] [--seed 42] [--json] [--report-only]',
    );
  }

  return { artifact, adapter, catalogPath, exceptionsPath, seed, json, reportOnly };
}

const { artifact, adapter, catalogPath, exceptionsPath, seed, json, reportOnly } = parseArgs(process.argv.slice(2));

const adapterUrl = pathToFileURL(resolve(adapter));
const requireAdapter = createRequire(adapterUrl);
const corePackageName = Object.keys(requireAdapter('../package.json').dependencies ?? {}).find((name) =>
  name.endsWith('/dari-core'),
);
if (!corePackageName) {
  throw new Error('Could not locate */dari-core dependency next to adapter');
}
const { encodeIntent, verifyReceipt, proofTarget } = await import(pathToFileURL(requireAdapter.resolve(corePackageName)));
const { openModel } = await import(adapterUrl);

const catalogJson = JSON.parse(readFileSync(catalogPath, 'utf8'));
const exceptionsJson = JSON.parse(readFileSync(exceptionsPath, 'utf8'));
const relationMetadata = extractImportSignatureFromWasm(readFileSync(artifact));

const host = await openModel(artifact);
try {
  const result = runPreservationSuite({
    host,
    catalogJson,
    exceptionsJson,
    relationMetadata,
    seed,
    encodeIntent,
    verifyReceipt,
    proofTarget,
  });

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const status = result.ok ? 'PASSED' : 'FAILED';
    console.log(
      `Nullability preservation ${status}: checkedQueries=${result.checkedQueries}, violations=${result.violations.length}, seed=${result.seed}`,
    );
    for (const violation of result.violations.slice(0, 20)) {
      console.error(`  - [${violation.code}] ${JSON.stringify(violation)}`);
    }
    if (result.violations.length > 20) {
      console.error(`  ... and ${result.violations.length - 20} more violations`);
    }
  }

  if (!result.ok && !reportOnly) {
    process.exitCode = 1;
  }
} finally {
  await host.close();
}
