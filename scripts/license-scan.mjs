import { readFileSync } from 'node:fs';

const { packages } = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
if (!packages || !Object.hasOwn(packages, '')) {
  throw new Error('License Scan requires an npm lockfile with a packages map.');
}

const unresolved = new Set(['', 'NONE', 'NOASSERTION', 'UNKNOWN', 'UNLICENSED']);
const productionPaths = Object.keys(packages).filter((path) => path && packages[path].dev !== true).sort();

for (const path of productionPaths) {
  const { name, version, license } = packages[path];
  if (typeof version !== 'string' || !version) {
    throw new Error(`License Scan cannot identify the version at ${JSON.stringify(path)}.`);
  }

  const packageName = name ?? path.split('node_modules/').at(-1);
  const id = JSON.stringify(`${packageName}@${version}`);
  const location = JSON.stringify(path);
  const declaration = typeof license === 'string' ? license.trim() : '';
  if (unresolved.has(declaration.toUpperCase())) {
    console.error(`Missing or unresolved license declaration for ${id} at ${location}: ${JSON.stringify(declaration || '(missing)')}`);
    process.exitCode = 1;
  } else {
    console.log(`${id} at ${location}: ${JSON.stringify(declaration)}`);
  }
}

if (!process.exitCode) {
  console.log(`License Scan passed: ${productionPaths.length} production dependency declarations checked.`);
}
