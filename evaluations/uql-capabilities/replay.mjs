import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { replay } from './runner.mjs';

const args = process.argv.slice(2);
let profile = 'all';
const positional = [];
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--profile') {
        profile = args[++i];
        if (!profile) throw Error('Missing value for --profile');
    } else if (args[i].startsWith('--profile=')) {
        profile = args[i].slice('--profile='.length);
    } else {
        positional.push(args[i]);
    }
}

const [file, adapterFile] = positional;
if (positional.length !== 2 || !file || !adapterFile || !['portable', 'onequery_native', 'all'].includes(profile)) {
    throw Error('Usage: node replay.mjs [--profile portable|onequery_native|all] PACK.json ADAPTER.mjs');
}

const adapter = await import(pathToFileURL(resolve(adapterFile)));
const options = profile === 'all' ? {} : { profiles: [profile] };
const report = await replay(JSON.parse(readFileSync(file, 'utf8')), adapter, options);
console.log(JSON.stringify(report));
if (!report.passed) process.exitCode = 1;
