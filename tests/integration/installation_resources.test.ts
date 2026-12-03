import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { build, type Options } from 'tsup';
import { describe, expect, it } from 'vitest';
import { COMPILER_RULE_MANIFEST, loadCompilerRuleCatalogue } from '../../src/infrastructure/rules/compiler_rule_catalogue.js';
import npmBuildConfig from '../../tsup.config.js';
import standaloneBuildConfig from '../../tsup.pkg.config.js';

const execute = promisify(execFile);
const repositoryRoot = path.resolve(__dirname, '..', '..');
const npmLayouts = Array.isArray(npmBuildConfig) ? npmBuildConfig : [npmBuildConfig];
const layouts = [...npmLayouts, standaloneBuildConfig] as Options[];
// Every compiler RuleList the loader requires is a required release source.
const requiredRuleSources = COMPILER_RULE_MANIFEST.map((entry) => entry.relativePath);

describe('installed knowledge and compiler rule resources', () => {
  for (const layout of layouts) {
    it(`loads the installation's resources from ${layout.outDir} without trusting cwd or environment rules`, async () => {
      const temporaryRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-installed-resources-')));
      const installationRoot = path.join(temporaryRoot, 'installation');
      const unrelatedRoot = path.join(temporaryRoot, 'working-directory');
      try {
        await fs.mkdir(installationRoot, { recursive: true });
        await fs.mkdir(unrelatedRoot);
        await fs.writeFile(path.join(installationRoot, 'package.json'), JSON.stringify({ type: 'module' }));
        const installedRules = path.join(installationRoot, 'rules');
        const unrelatedRules = path.join(unrelatedRoot, 'rules');
        const executableInstallation = path.join(temporaryRoot, 'executable-installation');
        const executableRules = path.join(executableInstallation, 'rules');
        await fs.cp(path.join(repositoryRoot, 'rules'), installedRules, { recursive: true });
        await fs.cp(path.join(repositoryRoot, 'rules'), executableRules, { recursive: true });
        // A valid duplicate makes an accidental cwd/environment fallback observable after removal.
        await fs.cp(path.join(repositoryRoot, 'rules'), unrelatedRules, { recursive: true });
        // Neither a directory scan nor an environment override may grant this file authority.
        await fs.writeFile(path.join(installedRules, 'unexpected.yaml'), 'unregistered rule: [');
        const sourceCatalogue = await loadCompilerRuleCatalogue(path.join(repositoryRoot, 'rules'));
        expect(sourceCatalogue.lists).toHaveLength(requiredRuleSources.length);
        const expectedRules = sourceCatalogue.lists.map(({ definition }) => ({
          id: definition.id,
          version: definition.version,
          slot: definition.slot,
          ruleIds: definition.rules.map((rule) => rule.id),
        }));
        for (const layer of ['system', 'agent']) {
          await fs.cp(
            path.join(repositoryRoot, 'debug-wiki', 'wiki', layer),
            path.join(installationRoot, 'debug-wiki', 'wiki', layer),
            { recursive: true },
          );
        }

        const entry = path.join(temporaryRoot, 'probe.ts');
        await fs.writeFile(entry, `
import { FileDebugWiki, defaultDebugWikiPath, bundledDebugWikiPath } from ${JSON.stringify(path.join(repositoryRoot, 'src/infrastructure/knowledge/file_debug_wiki.ts'))};
import { installedCompilerRulesRoot } from ${JSON.stringify(path.join(repositoryRoot, 'src/config/installation_root.ts'))};
import { loadCompilerRuleCatalogue } from ${JSON.stringify(path.join(repositoryRoot, 'src/infrastructure/rules/compiler_rule_catalogue.ts'))};
async function main() {
  if (process.argv.includes('--packaged-rules')) {
    // Exercise only the resolver branch in this child; this is not a real pkg executable.
    Object.defineProperty(process, 'pkg', { value: { entrypoint: 'probe' } });
    Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(path.join(executableInstallation, 'xcompiler'))} });
  }
  const ruleRoot = installedCompilerRulesRoot();
  const catalogue = await loadCompilerRuleCatalogue(ruleRoot);
  const rules = catalogue.lists.map(({ definition }) => ({
    id: definition.id,
    version: definition.version,
    slot: definition.slot,
    ruleIds: definition.rules.map((rule) => rule.id),
  }));
  if (process.argv.includes('--rules-only')) {
    process.stdout.write(JSON.stringify({ ruleRoot, rules }));
    return;
  }
  const wiki = new FileDebugWiki(defaultDebugWikiPath());
  await wiki.load();
  process.stdout.write(JSON.stringify({
    wikiRoot: wiki.rootPath,
    bundledRoot: bundledDebugWikiPath(),
    ruleRoot,
    rules,
  }));
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
`);
        expect(layout.outDir).toBeTypeOf('string');
        const outDir = path.join(installationRoot, layout.outDir!);
        // Keep the real output layout, format and shims. Inline this probe's dependencies so it
        // can execute outside the checkout without borrowing the repository's node_modules. The
        // real ESM layouts keep dependencies external, where Node loads CommonJS packages itself;
        // once inlined into ESM, those packages need a real `require` to load builtins such as
        // `process`, so the probe (only) supplies one.
        const esm = [layout.format].flat().includes('esm');
        const banner = (layout.banner && typeof layout.banner === 'object' ? layout.banner.js : undefined) ?? '';
        await build({
          ...layout,
          entry: { probe: entry },
          outDir,
          config: false,
          dts: false,
          silent: true,
          noExternal: [/^(?!node:).*/],
          ...(esm ? { banner: { js: [banner, "import { createRequire as __probeRequire } from 'node:module';",
            'const require = __probeRequire(import.meta.url);'].filter(Boolean).join('\n') } } : {}),
        });
        const outputs = (await fs.readdir(outDir)).filter((file) => /^probe\.(?:js|mjs|cjs)$/u.test(file));
        expect(outputs.length).toBeGreaterThan(0);
        for (const output of outputs) {
          const { stdout } = await execute(process.execPath, [path.join(outDir, output)], {
            cwd: unrelatedRoot,
            env: { ...process.env, XC_PATH: '', XCOMPILER_PATH: '' },
            timeout: 10_000,
          });
          expect(JSON.parse(stdout)).toEqual({
            wikiRoot: path.join(installationRoot, '.xcompiler', 'debug-wiki'),
            bundledRoot: path.join(installationRoot, 'debug-wiki'),
            ruleRoot: installedRules,
            rules: expectedRules,
          });
          const adversarial = await execute(process.execPath, [path.join(outDir, output), '--rules-only'], {
            cwd: unrelatedRoot,
            env: { ...process.env, XC_PATH: unrelatedRoot, XCOMPILER_PATH: unrelatedRoot },
            timeout: 10_000,
          });
          expect(JSON.parse(adversarial.stdout)).toEqual({ ruleRoot: installedRules, rules: expectedRules });
          const packaged = await execute(process.execPath, [path.join(outDir, output), '--rules-only', '--packaged-rules'], {
            cwd: unrelatedRoot,
            env: { ...process.env, XC_PATH: unrelatedRoot, XCOMPILER_PATH: unrelatedRoot },
            timeout: 10_000,
          });
          expect(JSON.parse(packaged.stdout)).toEqual({ ruleRoot: executableRules, rules: expectedRules });
        }
        const wikiRoot = path.join(installationRoot, '.xcompiler', 'debug-wiki');
        const index = JSON.parse(await fs.readFile(path.join(wikiRoot, 'index.json'), 'utf8')) as {
          layers: Record<string, { entries: number }>;
        };
        for (const layer of ['system', 'agent']) {
          expect(index.layers[layer]?.entries).toBeGreaterThan(0);
          const sourceFiles = (await fs.readdir(path.join(installationRoot, 'debug-wiki', 'wiki', layer))).sort();
          const copiedFiles = (await fs.readdir(path.join(wikiRoot, 'wiki', layer))).sort();
          expect(copiedFiles).toEqual(sourceFiles);
        }
        expect(await fs.readdir(unrelatedRoot)).toEqual(['rules']);
        for (const source of requiredRuleSources) {
          await fs.unlink(path.join(installedRules, source));
          for (const output of outputs) {
            await expect(execute(process.execPath, [path.join(outDir, output), '--rules-only'], {
              cwd: unrelatedRoot,
              env: { ...process.env, XC_PATH: unrelatedRoot, XCOMPILER_PATH: unrelatedRoot },
              timeout: 10_000,
            })).rejects.toMatchObject({ code: 1 });
          }
          await fs.copyFile(path.join(repositoryRoot, 'rules', source), path.join(installedRules, source));
        }
      } finally {
        await fs.rm(temporaryRoot, { recursive: true, force: true });
      }
    });
  }
});

describe('compiler rule release attachments', () => {
  const readmeDiagram = 'docs/assets/iterative-v-model-pipeline.svg';

  it('includes every released compiler Rule source in the npm package file list', async () => {
    const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-npm-resources-'));
    try {
      const { stdout } = await execute(process.platform === 'win32' ? 'npm.cmd' : 'npm', [
        'pack', '--dry-run', '--json', '--ignore-scripts', '--cache', path.join(temporaryRoot, 'cache'),
      ], { cwd: repositoryRoot, timeout: 30_000 });
      const packages = JSON.parse(stdout) as Array<{ files: Array<{ path: string }> }>;
      expect(packages).toHaveLength(1);
      expect(packages[0]!.files.map((file) => file.path)).toEqual(expect.arrayContaining(
        requiredRuleSources.map((source) => `rules/${source}`),
      ));
    } finally {
      await fs.rm(temporaryRoot, { recursive: true, force: true });
    }
  }, 40_000);

  it('lists exactly the compiler Rule manifest as required standalone release sources', async () => {
    const script = await fs.readFile(path.join(repositoryRoot, 'scripts', 'package.sh'), 'utf8');
    const listed = /REQUIRED_RULE_SOURCES=\(([^)]*)\)/u.exec(script)?.[1]?.split(/\s+/u).filter(Boolean);
    expect(listed).toEqual(requiredRuleSources.map((source) => `rules/${source}`));
  });

  const allExcept = (missing: string) => requiredRuleSources.filter((source) => source !== missing);
  it.each([
    { layout: 'absent directory', missing: 'genesis.yaml', installed: [] as string[] },
    { layout: 'empty directory', missing: 'genesis.yaml', installed: [] as string[] },
    { layout: 'missing genesis', missing: 'genesis.yaml', installed: allExcept('genesis.yaml') },
    { layout: 'missing a role list', missing: 'role-planner.yaml', installed: allExcept('role-planner.yaml') },
    { layout: 'missing scenario rubric', missing: 'scenario-outcome.yaml', installed: allExcept('scenario-outcome.yaml') },
  ])(
    'stops standalone packaging before building with $layout',
    async ({ layout, missing, installed }) => {
      const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-missing-rule-resource-'));
      try {
        const scripts = path.join(temporaryRoot, 'scripts');
        await fs.mkdir(scripts);
        for (const name of ['package.sh', 'script_i18n.mjs']) {
          await fs.copyFile(path.join(repositoryRoot, 'scripts', name), path.join(scripts, name));
        }
        if (layout !== 'absent directory') await fs.mkdir(path.join(temporaryRoot, 'rules'));
        for (const source of installed) {
          await fs.copyFile(path.join(repositoryRoot, 'rules', source), path.join(temporaryRoot, 'rules', source));
        }
        // No package.json, build tools or npm executable is needed to reject this invalid release.
        await expect(execute('bash', [path.join(scripts, 'package.sh'), 'linux-x64'], {
          cwd: temporaryRoot,
          env: { ...process.env, XC_LANG: 'en' },
          timeout: 10_000,
        })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(`rules/${missing}`) });
        await expect(fs.stat(path.join(temporaryRoot, 'dist'))).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await fs.rm(temporaryRoot, { recursive: true, force: true });
      }
    },
  );

  async function prepareStandaloneFixture(temporaryRoot: string) {
    const scripts = path.join(temporaryRoot, 'scripts');
    const tools = path.join(temporaryRoot, 'fixture-tools');
    const pkgDirectory = path.join(temporaryRoot, 'node_modules', '.bin');
    await fs.mkdir(scripts);
    await fs.mkdir(tools);
    await fs.mkdir(pkgDirectory, { recursive: true });
    await fs.cp(path.join(repositoryRoot, 'rules'), path.join(temporaryRoot, 'rules'), { recursive: true });
    await fs.mkdir(path.join(temporaryRoot, path.dirname(readmeDiagram)), { recursive: true });
    await fs.writeFile(path.join(temporaryRoot, 'docs', 'agent_skills.md'), 'Fixture skill documentation');
    await fs.copyFile(path.join(repositoryRoot, readmeDiagram), path.join(temporaryRoot, readmeDiagram));
    for (const name of ['README.md', 'LICENSE', 'NOTICE', 'config.example.yaml', '.env.example']) {
      await fs.writeFile(path.join(temporaryRoot, name), 'Fixture attachment');
    }
    await fs.writeFile(path.join(temporaryRoot, 'package.json'), JSON.stringify({
      version: '0.3.0',
      files: requiredRuleSources.map(source => `rules/${source}`),
    }));
    await fs.writeFile(path.join(temporaryRoot, 'package-lock.json'), '{}');
    for (const name of ['package.sh', 'script_i18n.mjs', 'package-assets.mjs']) {
      await fs.copyFile(path.join(repositoryRoot, 'scripts', name), path.join(scripts, name));
    }
    // Run the real shell, smoke test and archiver using a fixture CLI and a fixed host target.
    await fs.writeFile(path.join(tools, 'uname'), `#!/usr/bin/env bash
case "$1" in
  -s) printf '%s\\n' Linux ;;
  -m) printf '%s\\n' x86_64 ;;
  *) exec /usr/bin/uname "$@" ;;
esac
`, { mode: 0o755 });
    await fs.writeFile(path.join(tools, 'npm'), `#!/usr/bin/env bash
set -eu
if [[ "$*" == "run --silent build:pkg" ]]; then
  mkdir -p dist/pkg-build
  printf 'fixture entry\\n' > dist/pkg-build/xcompiler.cjs
  if [[ -n "\${RULE_RESOURCE_TO_REMOVE:-}" ]]; then
    rm -- "rules/$RULE_RESOURCE_TO_REMOVE"
  fi
fi
`, { mode: 0o755 });
    await fs.writeFile(path.join(pkgDirectory, 'pkg'), `#!/usr/bin/env bash
set -eu
output=''
while [[ $# -gt 0 ]]; do
  if [[ "$1" == '--output' ]]; then output="$2"; shift 2; else shift; fi
done
cat > "$output" <<'PROGRAM'
#!/usr/bin/env bash
case "$1" in
  --version) printf '%s\\n' '0.3.0' ;;
  --help) [[ "\${FIXTURE_HELP_FAILURE:-}" != 1 ]] ;;
esac
PROGRAM
`, { mode: 0o755 });
    return (env: NodeJS.ProcessEnv = {}) => execute('bash', [path.join(scripts, 'package.sh'), 'linux-x64'], {
      cwd: temporaryRoot,
      env: { ...process.env, PATH: `${tools}${path.delimiter}${process.env.PATH ?? ''}`, XC_LANG: 'en', ...env },
      timeout: 10_000,
    });
  }

  it.each(['genesis.yaml', 'work-code-implement.yaml', 'scenario-outcome.yaml'])('rejects staging publication when %s disappears after source preflight', async (missing) => {
    const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-missing-staged-rule-'));
    try {
      const runPackage = await prepareStandaloneFixture(temporaryRoot);
      await expect(runPackage({ RULE_RESOURCE_TO_REMOVE: missing })).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(`rules/${missing}`),
      });
      await expect(fs.stat(path.join(temporaryRoot, 'dist', 'pkg'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('keeps the published archive and checksums when a replacement fails its help smoke test', async () => {
    const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-failed-package-smoke-'));
    try {
      const runPackage = await prepareStandaloneFixture(temporaryRoot);
      await runPackage();
      const output = path.join(temporaryRoot, 'dist', 'pkg');
      const archive = path.join(output, 'xcompiler-linux-x64.tar.gz');
      const checksums = path.join(output, 'SHA256SUMS');
      const { stdout: archivedDiagram } = await execute('tar', [
        '-xOzf', archive, `xcompiler-linux-x64/${readmeDiagram}`,
      ], { encoding: 'buffer', timeout: 10_000 });
      expect(archivedDiagram).toEqual(await fs.readFile(path.join(repositoryRoot, readmeDiagram)));
      const originalArchive = await fs.readFile(archive);
      const originalChecksums = await fs.readFile(checksums, 'utf8');

      await expect(runPackage({ FIXTURE_HELP_FAILURE: '1' })).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('--help'),
      });
      expect(await fs.readFile(archive)).toEqual(originalArchive);
      expect(await fs.readFile(checksums, 'utf8')).toBe(originalChecksums);
    } finally {
      await fs.rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});
