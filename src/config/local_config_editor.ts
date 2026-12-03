import { randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseDotenv } from 'dotenv';
import { simpleGit } from 'simple-git';
import YAML, { type Document } from 'yaml';
import { DEFAULT_MODEL_POOLS, ROLE_PROFILES } from '../domain/workflow/role.js';
import { acquireLock, type AcquiredLock } from '../infrastructure/locking/file_lock.js';
import { GitService } from '../workspace/git.js';
import { Workspace } from '../workspace/workspace.js';
import { validateConfigValue } from './config.js';
import { installationRoot } from './installation_root.js';

export const ENV_VARIABLE_NAME = /^[A-Z_][A-Z0-9_]*$/u;

export interface LocalConfigEditor {
  configPath: string;
  /** dotenv uses the command's working directory unless DOTENV_CONFIG_PATH is configured. */
  envPath: string;
  document: Document;
  modelPools(): Array<{ name: string; roles: string[] }>;
  validate(credentialUpdates?: ReadonlyMap<string, string>): { missingEnv: string[] };
  save(credentialUpdates?: ReadonlyMap<string, string>): Promise<boolean>;
}

interface FileSnapshot {
  contents: Buffer;
  mode: number;
}

interface EnvironmentSnapshot {
  file?: FileSnapshot;
  text: string;
  values: Record<string, string>;
  encoding: BufferEncoding;
  error?: unknown;
}

interface PreparedWrite {
  target: string;
  before?: FileSnapshot;
  contents: Buffer;
  mode: number;
  stagingDirectory?: string;
}

export async function openLocalConfigEditor(options: {
  mode: 'init' | 'edit';
  configPath?: string;
  cwd?: string;
}): Promise<LocalConfigEditor> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const configPath = path.resolve(cwd, options.configPath ?? 'config.yaml');
  const override = process.env.DOTENV_CONFIG_PATH;
  const envPath = path.resolve(cwd, override?.startsWith('~')
    ? path.join(os.homedir(), override.slice(1))
    : override || '.env');
  let original = await readSnapshot(configPath);
  if (options.mode === 'init' && original) throw new Error(`Configuration already exists at ${configPath}. Use config edit.`);
  if (options.mode === 'edit' && !original) throw new Error(`Configuration does not exist at ${configPath}. Use config init.`);

  const template = path.join(installationRoot(), 'config.example.yaml');
  const source = original?.contents ?? await fs.readFile(template);
  const yaml = source.toString('utf8');
  if (!Buffer.from(yaml).equals(source)) throw new Error(`Configuration at ${original ? configPath : template} must be UTF-8.`);
  const document = YAML.parseDocument(yaml, { prettyErrors: false });
  if (document.errors.length > 0 || !YAML.isMap(document.contents)) {
    throw new Error(`The YAML configuration at ${original ? configPath : template} must be a single valid mapping.`);
  }
  let serialization = document.toString();
  let environment = await readEnvironment(envPath);
  const vaultPath = envPath.endsWith('.vault') ? envPath : `${envPath}.vault`;
  const usingVault = Boolean(process.env.DOTENV_CONFIG_DOTENV_KEY || process.env.DOTENV_KEY) &&
    await exists(vaultPath);

  function prepareEnvironment(updates?: ReadonlyMap<string, string>): EnvironmentSnapshot {
    if (!updates?.size) return environment;
    if (usingVault) throw new Error('An active dotenv vault owns credential loading. Select an existing environment variable.');
    if (environment.error) throw environment.error;
    const text = patchEnvironment(environment.text, updates);
    return { ...environment, text, values: parseDotenv(text) };
  }

  function validate(targetEnv: EnvironmentSnapshot, updates?: ReadonlyMap<string, string>): { missingEnv: string[] } {
    const secrets = new Set(updates?.values());
    let input: unknown;
    try { input = document.toJS(); }
    catch { throw new Error(`Cannot resolve YAML references in ${configPath}.`); }
    const providers: unknown = (input as { llm?: { providers?: unknown } })?.llm?.providers;
    if (providers && typeof providers === 'object') {
      for (const provider of Object.values(providers) as Array<{ api_key?: unknown } | null>) {
        if (typeof provider?.api_key === 'string' && provider.api_key) secrets.add(provider.api_key);
      }
    }
    const overrideEnv = Boolean(process.env.DOTENV_CONFIG_OVERRIDE);
    const lookupEnv = (name: string) => {
      const fromFile = !usingVault && Object.hasOwn(targetEnv.values, name) ? targetEnv.values[name] : undefined;
      const value = overrideEnv ? fromFile ?? process.env[name] : process.env[name] ?? fromFile;
      if (value && /(?:KEY|TOKEN|SECRET|PASSWORD)/u.test(name)) secrets.add(value);
      return value;
    };
    try {
      return { missingEnv: validateConfigValue(configPath, input, lookupEnv).missingEnv };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid configuration.';
      // eslint-disable-next-line preserve-caught-error -- A validation cause can contain expanded key values.
      throw new Error([...secrets].filter(Boolean).sort((a, b) => b.length - a.length).reduce(
        (result, secret) => result.replaceAll(secret, '[REDACTED]'), message,
      ));
    }
  }

  return {
    configPath, envPath, document,
    modelPools() {
      const draft = document.toJS() as { llm?: { pools?: unknown }; prompt_translate?: unknown };
      const pools = draft.llm?.pools;
      const names = new Set([
        ...DEFAULT_MODEL_POOLS,
        ...(pools && typeof pools === 'object' && !Array.isArray(pools) ? Object.keys(pools) : []),
        ...(draft.prompt_translate === 'on' ? ['translation'] : []),
      ]);
      return [...names].map((name) => ({
        name,
        roles: Object.values(ROLE_PROFILES).filter(({ defaultPool }) => defaultPool === name).map(({ id }) => id),
      }));
    },
    validate(updates) { return validate(prepareEnvironment(updates), updates); },
    async save(updates) {
      const targetEnv = prepareEnvironment(updates);
      validate(targetEnv, updates);
      const nextSerialization = document.toString();
      const envWrite: PreparedWrite | undefined = targetEnv.text !== environment.text ? {
        target: envPath, before: environment.file, contents: encodeEnvironment(targetEnv), mode: 0o600,
      } : undefined;
      const configWrite = !original || nextSerialization !== serialization ? {
        target: configPath, before: original, contents: Buffer.from(nextSerialization), mode: original?.mode ?? 0o600,
      } : undefined;
      if (!envWrite && !configWrite) return false;
      if (envWrite) {
        const configTarget = path.join(await fs.realpath(path.dirname(configPath)), path.basename(configPath));
        const envTarget = path.join(await fs.realpath(path.dirname(envPath)), path.basename(envPath));
        if (configTarget === envTarget) throw new Error('The YAML configuration and the local environment file must be different files.');
        envWrite.stagingDirectory = await credentialStagingDirectory(envTarget);
      }
      await withEditLocks(envWrite ? [configPath, envPath] : [configPath], async () => {
        // A credential-only update still belongs to the configuration the user inspected.
        await assertUnchanged(configPath, original);
        if (envWrite) await assertUnchanged(envPath, environment.file);
        await publishFiles(envWrite, configWrite);
      });
      if (configWrite) {
        original = { contents: configWrite.contents, mode: configWrite.mode };
        serialization = nextSerialization;
      }
      if (envWrite) {
        environment = { ...targetEnv, file: { contents: envWrite.contents, mode: envWrite.mode } };
      }
      return true;
    },
  };
}

async function exists(target: string): Promise<boolean> {
  try { await fs.lstat(target); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

async function readSnapshot(target: string): Promise<FileSnapshot | undefined> {
  let handle;
  try { handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`Expected a regular file at ${target}.`);
    return { contents: await handle.readFile(), mode: stat.mode & 0o777 };
  } finally { await handle.close(); }
}

async function readEnvironment(envPath: string): Promise<EnvironmentSnapshot> {
  try {
    const encoding = process.env.DOTENV_CONFIG_ENCODING || 'utf8';
    if (!Buffer.isEncoding(encoding)) throw new Error('DOTENV_CONFIG_ENCODING does not name a supported encoding.');
    const file = await readSnapshot(envPath);
    const text = file?.contents.toString(encoding) ?? '';
    if (file && !Buffer.from(text, encoding).equals(file.contents)) {
      throw new Error(`Cannot preserve the encoding of ${envPath}.`);
    }
    return { file, text, values: parseDotenv(text), encoding };
  } catch (error) {
    // The user can still edit YAML or reference an exported variable when the file cannot be edited.
    return { text: '', values: {}, encoding: 'utf8', error };
  }
}

function encodeEnvironment(environment: EnvironmentSnapshot): Buffer {
  const buffer = Buffer.from(environment.text, environment.encoding);
  if (buffer.toString(environment.encoding) !== environment.text) {
    throw new Error('The local environment file encoding cannot represent the API key.');
  }
  return buffer;
}

function encodeEnvAssignment(name: string, value: string): string {
  if (!ENV_VARIABLE_NAME.test(name)) throw new Error('Enter a valid uppercase environment variable name.');
  if (!value || /[\0\r\n]/u.test(value)) throw new Error('Enter a nonempty, single-line API key.');
  for (const quote of ["'", '"', '`', '']) {
    const candidate = `${name}=${quote}${value}${quote}`;
    const parsed = parseDotenv(candidate);
    if (Object.keys(parsed).length === 1 && parsed[name] === value) return candidate.slice(name.length + 1);
  }
  throw new Error('The API key cannot be represented in a dotenv assignment.');
}

function patchEnvironment(content: string, updates: ReadonlyMap<string, string>): string {
  const encoded = new Map([...updates].map(([key, value]) => [key, encodeEnvAssignment(key, value)]));
  const original = parseDotenv(content);
  const replaced = new Set<string>();
  // Match dotenv's assignment forms, including quoted values that span multiple lines. Keep the
  // surrounding comments and original line endings, and never reserialize unrelated entries.
  const assignments = /^([ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*(?:=[ \t]*|:[ \t]+))('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|`(?:\\`|[^`])*`|[^#\r\n]*?)([ \t]*(?:#[^\r\n]*)?)(\r?)$/gmu;
  let next = content.replace(assignments, (line, prefix: string, name: string, _value: string, suffix: string, cr: string) => {
    const replacement = encoded.get(name);
    if (replacement === undefined) return line;
    replaced.add(name);
    return `${prefix}${replacement}${suffix}${cr}`;
  });
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const additions: string[] = [];
  for (const [name, value] of encoded) {
    if (replaced.has(name)) continue;
    if (Object.hasOwn(original, name)) throw new Error(`Cannot safely update ${name} in the local environment file.`);
    additions.push(`${name}=${value}`);
  }
  if (additions.length > 0) {
    if (next && !next.endsWith('\n')) next += newline;
    next += `${additions.join(newline)}${newline}`;
  }
  const parsed = parseDotenv(next);
  const expected = { ...original, ...Object.fromEntries(updates) };
  if (Object.keys(parsed).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([key, value]) => parsed[key] !== value)) {
    throw new Error('Cannot update the local environment file while preserving its existing settings.');
  }
  return next;
}

async function credentialStagingDirectory(envPath: string): Promise<string> {
  const dir = path.dirname(envPath);
  let ancestor = dir;
  for (;;) {
    if (await exists(path.join(ancestor, '.git'))) break;
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return dir;
    ancestor = parent;
  }
  const name = path.basename(envPath);
  const git = simpleGit({ baseDir: dir });
  // A spelling variant can name the same file on a case-insensitive worktree.
  const indexed = await git.raw(['ls-files', '--', `:(icase,literal)${name}`]);
  if (indexed.length > 0 || !await new GitService(new Workspace(dir)).isIgnored(name)) {
    throw new Error(`The local credential file ${envPath} must be ignored and untracked in Git. Use an existing environment variable or configure the ignore rule.`);
  }
  // An anchored ignore rule (for example `/.env`) may leave sibling temporary files stageable.
  // Keep both the new credential and its rollback copy out of the worktree until publication.
  const privateDirectory = (await git.raw(['rev-parse', '--absolute-git-dir'])).trimEnd();
  if ((await fs.stat(privateDirectory)).dev !== (await fs.stat(dir)).dev) {
    throw new Error('The credential file and its Git worktree metadata are on different filesystems. Use an existing environment variable.');
  }
  return privateDirectory;
}

async function withEditLocks(targets: string[], write: () => Promise<void>): Promise<void> {
  const locks: Array<{ directory: string; lock: AcquiredLock }> = [];
  try {
    for (const target of [...targets].sort()) {
      const directory = `${target}.xcompiler-edit.lockdir`;
      const lock = await acquireLock(directory, 'xcompiler config', { completePublication: true });
      locks.push({ directory, lock });
    }
    await write();
  } finally {
    for (const { directory, lock } of locks.reverse()) {
      await lock.release();
      await fs.rmdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
      });
    }
  }
}

async function assertUnchanged(target: string, before?: FileSnapshot): Promise<void> {
  const latest = await readSnapshot(target);
  if (before ? !latest || latest.mode !== before.mode || !latest.contents.equals(before.contents) : latest) {
    throw new Error(`${target} changed while the configuration was open. Restart the editor to load its current contents.`);
  }
}

/** Stage both files before publishing either. If YAML publication fails, roll back the new key. */
async function publishFiles(environment?: PreparedWrite, config?: PreparedWrite): Promise<void> {
  const staged: string[] = [];
  async function stage(write: PreparedWrite, content = write.contents, mode = write.mode): Promise<string> {
    const directory = write.stagingDirectory ?? path.dirname(write.target);
    const temporary = path.join(directory, `.xcompiler-config-${randomUUID()}.tmp`);
    const handle = await fs.open(temporary, 'wx', mode);
    staged.push(temporary);
    try { await handle.writeFile(content); await handle.chmod(mode); await handle.sync(); }
    finally { await handle.close(); }
    return temporary;
  }
  async function publish(temporary: string, write: PreparedWrite): Promise<void> {
    await assertUnchanged(write.target, write.before);
    if (write.before) await fs.rename(temporary, write.target);
    else await fs.link(temporary, write.target);
  }
  try {
    const configStage = config && await stage(config);
    const envStage = environment && await stage(environment);
    const rollback = environment?.before && config &&
      await stage(environment, environment.before.contents, environment.before.mode);
    if (envStage && environment) await publish(envStage, environment);
    try {
      if (configStage && config) await publish(configStage, config);
    } catch (error) {
      if (environment) {
        await assertUnchanged(environment.target, { contents: environment.contents, mode: environment.mode });
        if (rollback) await fs.rename(rollback, environment.target);
        else await fs.unlink(environment.target);
      }
      throw error;
    }
  } finally {
    await Promise.all(staged.map(async (temporary) => {
      try { await fs.unlink(temporary); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }));
  }
}
