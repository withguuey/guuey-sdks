/**
 * Shared deploy plumbing — source-packing + authenticated REST helpers used
 * by both `guuey deploy` (code mode) and `guuey mcp deploy`.
 *
 * Both commands run the same tarball→presigned-S3-PUT→trigger→poll flow; the
 * only difference is the endpoint surface (app-scoped vs workspace-scoped).
 * The packing routine (workspace-dep BFS + tar/git-archive creation + sha256)
 * lives here so neither caller duplicates it.
 */

import {
  cpSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  mkdirSync,
  readdirSync,
  renameSync,
  existsSync,
  statSync,
} from 'node:fs';
import { join, basename, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { parse as parseYaml } from 'yaml';
import { cliApiAuthHeaders } from './cli-api-headers';
import * as out from './output';

/**
 * guuey#3502: the ONE list of what never leaves the builder's machine, at
 * any depth, on every packing path a code-mode deploy can take: the
 * working-tree tar (and its tar fallbacks) and the staging copy. Before this
 * list each path carried its own copy, and they drifted: the staging copy
 * kept `.npmrc`, a registry-token carrier.
 *
 * Each path derives its own form from the lists below, never a hand copy:
 * {@link WORKING_TREE_TAR_EXCLUDE_ARGV} (tar) and {@link isStagingExcluded}
 * (the staging copy).
 *
 * The `git archive HEAD` path (a project with its own Dockerfile and no
 * workspace dependencies) is deliberately left as it ships: it carries
 * committed files as they are. That path never feeds a shared-worker
 * package, and a project there may read a committed `.npmrc` in its own
 * build.
 * - `.env*` matches `.env.local`, `.env.production`, `.env.example`, etc.;
 * - `.npmrc`, `.netrc`, `.pypirc`, `.aws/credentials`, `.docker/config.json`
 *   and the default-named SSH private keys carry credentials;
 * - the rest are dev or build artifacts.
 *
 * This is a convenience that saves an upload, never the guard: the server
 * build is the guard for what may be deployed.
 *
 * NOTE: deliberately no `dist` here. See `workingTreeTarSourceArgs` below for
 * why the project's OWN root `dist/` is stripped by omitting it from the tar
 * source arguments instead of by a pattern.
 */
const PACK_EXCLUDED_NAMES = [
  'node_modules',
  '.git',
  '.guuey-dev',
  '.ggui',
  '.guuey',
  // Credential carriers: registry and login tokens, and SSH private keys under their default names. Exact names only,
  // because tar and git pathspecs cannot express "id_rsa* except *.pub". A key under another name is left to the
  // server build, which refuses it by name.
  '.npmrc',
  '.netrc',
  '.pypirc',
  'id_rsa',
  'id_ecdsa',
  'id_ed25519',
] as const;
const PACK_EXCLUDED_PREFIXES = ['.env'] as const;
const PACK_EXCLUDED_SUFFIXES = ['.tsbuildinfo'] as const;
/** A file excluded only inside a directory of the given name: `[directory, file]`. */
const PACK_EXCLUDED_IN_DIR = [
  ['.aws', 'credentials'],
  ['.docker', 'config.json'],
] as const;

/** Whether one path segment's name is on the shared never-packed list, whatever its parent. */
export function isPackExcludedName(name: string): boolean {
  return (
    PACK_EXCLUDED_NAMES.some((n) => name === n) ||
    PACK_EXCLUDED_PREFIXES.some((p) => name.startsWith(p)) ||
    PACK_EXCLUDED_SUFFIXES.some((s) => name.endsWith(s))
  );
}

/**
 * Whether a path, given as its segments from the project root, is on the shared never-packed list: by its own name,
 * or as one of the directory-qualified files (`.aws/credentials`, `.docker/config.json`) at any depth.
 */
export function isPackExcludedPath(segments: readonly string[]): boolean {
  const name = segments[segments.length - 1];
  if (name === undefined) return false;
  if (isPackExcludedName(name)) return true;
  const parent = segments[segments.length - 2];
  return PACK_EXCLUDED_IN_DIR.some(([dir, file]) => parent === dir && name === file);
}

/**
 * `tar --exclude` argv for every tar packing path (the working-tree tar and
 * both tar fallbacks), derived from the shared list. guuey#896 (CodeQL
 * #37/#38/#39): argv, not a shell string. The patterns reach tar unquoted on
 * every OS (`.env*` / `*.tsbuildinfo` are tar's own globs, matching at any
 * depth), and no interpreter ever sees a directory entry's name.
 */
export const WORKING_TREE_TAR_EXCLUDE_ARGV: readonly string[] = [
  ...PACK_EXCLUDED_NAMES.map((n) => `--exclude=${n}`),
  ...PACK_EXCLUDED_PREFIXES.map((p) => `--exclude=${p}*`),
  ...PACK_EXCLUDED_SUFFIXES.map((s) => `--exclude=*${s}`),
  // A directory-qualified file needs two patterns. bsdtar (macOS) drops the members' leading `./` before matching, so
  // a root `./.aws/credentials` is matched as `.aws/credentials`, and `*/.aws/credentials` misses it (the `*` needs a
  // leading segment). The bare form catches the root, and the `*/` form catches any depth on both bsdtar and GNU tar,
  // where an exclude wildcard matches `/`.
  ...PACK_EXCLUDED_IN_DIR.flatMap(([dir, file]) => [`--exclude=${dir}/${file}`, `--exclude=*/${dir}/${file}`]),
];

/** Root folders a pack leaves out by default: a project's own build output, which the build on guuey does not need. */
const ROOT_BUILD_OUTPUT: readonly string[] = ['dist'];

/**
 * Build the tar source-argument list for a working-tree tar invocation,
 * stripping the project's own root-level `dist/` WITHOUT touching a nested
 * `dist/` inside a vendored dependency (e.g. `vendor/some-dep/dist/`).
 *
 * A bare `--exclude=dist` flag is NOT anchored to the archive root on any
 * tar implementation this CLI runs under — it strips a `dist/` at ANY
 * depth. Confirmed empirically:
 *   - bsdtar 3.5.3 / libarchive 3.7.4 (macOS default `tar`, what a dev's
 *     local machine runs): `--exclude=dist` AND `--exclude='./dist'` both
 *     strip nested `dist/` too. `--anchored` is not supported at all.
 *   - GNU tar 1.35 (Linux, what CI/customer Linux machines run):
 *     `--exclude='./dist'` (member-name-prefixed) DOES anchor to the root
 *     when members are named `./...`, and `--anchored --exclude=dist`
 *     (without the `./` prefix) does NOT match the root entry — no single
 *     flag spelling behaves correctly on both.
 * Since the two tar implementations disagree on every pattern-anchoring
 * spelling, we don't use `--exclude` for `dist` at all: enumerate the
 * project's own top-level entries and simply never pass a top-level `dist`
 * to `tar` as a source argument. A nested `dist/` is never named directly —
 * it is only ever reached by tar recursing into a sibling like `vendor/`
 * that we DO pass — so it is preserved. The other exclude patterns
 * (`node_modules`, `.git`, `.env*`, …) are intentionally left depth-matching:
 * they are the *desired* behavior at any depth (a nested `node_modules` or
 * `.env.local` inside a vendored dep is still junk/a leak risk to strip),
 * and `tar --exclude` still applies to these explicitly-named top-level
 * arguments, not just implicit recursion.
 */
export function workingTreeTarSourceArgs(cwd: string, omitTopLevel: readonly string[] = ROOT_BUILD_OUTPUT): string[] {
  return readdirSync(cwd)
    .filter((entry) => !omitTopLevel.includes(entry))
    .map((entry) => `./${entry}`);
}

/**
 * Every child process in this module is `execFileSync` with a bound argv
 * (guuey#896 for the working-tree tar, guuey#907 for the rest — git status,
 * tar -xOzf, tar czf, git archive): no shell on any platform, so a path or
 * an entry name is a byte string the tool receives verbatim. The two
 * package-manager calls (pnpm pack, npm's lockfile) are the exception on
 * Windows only, where a `.cmd` shim needs cmd.exe: see
 * {@link packageManagerSpawn}, which quotes or refuses each argument. The working-tree tar's own note follows — `execFileSync` with a
 * bound argv — no shell on any platform, so an entry name is a byte string
 * tar receives verbatim (CodeQL js/shell-command-injection-from-environment
 * #37/#38/#39 named the three `execSync('tar czf …')` strings this replaces;
 * the single-quote escaping they carried was POSIX-only and passed literal
 * quotes to tar on Windows).
 */
export function tarWorkingTree(tarballPath: string, cwd: string, omitTopLevel: readonly string[] = ROOT_BUILD_OUTPUT): void {
  execFileSync(
    'tar',
    ['czf', tarballPath, ...WORKING_TREE_TAR_EXCLUDE_ARGV, ...workingTreeTarSourceArgs(cwd, omitTopLevel)],
    { stdio: 'pipe', cwd },
  );
}

/**
 * The project's LOCAL web app (guuey#3504, N3): a top-level `web/` that is a
 * member of the project's own pnpm workspace (`pnpm-workspace.yaml` lists
 * `web`), has its own `package.json`, and that `guuey.json` does not point
 * into (`referencedPaths`: the worker, the agent entry and every MCP server
 * `source`). That is the create-agentic-app scaffold's `web/`: it runs on the
 * builder's machine (`pnpm dev`) and never on guuey, yet a code deploy
 * uploaded it, and a build that installs dependencies installed its
 * production dependencies into the agent. Returns the top-level entries a
 * code deploy leaves out: `['web']`, or `[]` when any condition fails, so a
 * builder's own `web/` that the agent uses still ships.
 *
 * N-1 (measured 2026-11-16, pnpm 11.2.2 and 12.16.0, offline, on a scaffold
 * copy): `pnpm install --prod --frozen-lockfile` accepts the lockfile with the
 * `web` member absent ("Lockfile is up to date"), so a server that installs
 * from the lockfile builds the upload without it.
 */
export function localWebAppEntries(cwd: string, referencedPaths: readonly string[]): string[] {
  const workspaceFile = join(cwd, 'pnpm-workspace.yaml');
  if (!existsSync(workspaceFile) || !existsSync(join(cwd, 'web', 'package.json'))) return [];
  const parsed: unknown = parseYaml(readFileSync(workspaceFile, 'utf-8'));
  if (parsed === null || typeof parsed !== 'object' || !('packages' in parsed)) return [];
  const members = parsed.packages;
  if (!Array.isArray(members)) return [];
  const listsWeb = members.some((m) => typeof m === 'string' && (m === 'web' || m === './web'));
  if (!listsWeb) return [];
  const pointsIntoWeb = referencedPaths.some((p) => {
    const rel = relative(cwd, resolve(cwd, p)).split(sep);
    return rel[0] === 'web';
  });
  return pointsIntoWeb ? [] : ['web'];
}

/** Result of packing a project's source into an upload-ready tarball. */
export interface PackResult {
  /** Absolute path of the gzip tarball on disk (caller must `cleanup`). */
  tarballPath: string;
  /** Tarball size in bytes (used for `contentLength`). */
  tarballSize: number;
  /** SHA-256 hex digest of the tarball buffer. */
  sourceHash: string;
}

/**
 * Pack the project at `cwd` into a gzip source tarball ready for upload.
 *
 * Resolves `workspace:*` dependencies by packing each into a local tarball
 * (`pnpm pack`) and rewriting the package.json refs to `file:./.ggui-deps/*`,
 * so the remote Docker build can `npm ci` without the pnpm workspace. When
 * there are no workspace deps, ships committed files via `git archive`
 * (fastest), falling back to a `tar` of the tree — UNLESS `includeWorkingTree`
 * is set (see below).
 *
 * `includeWorkingTree` (opt-in, default `false`): tars the actual working
 * tree instead of `git archive`'s committed-files-only snapshot. The
 * code-orchestrated agent leg (`commands/deploy.ts`) needs this — it builds
 * `guuey.worker.js` locally right before packing, and the scaffold's
 * `.gitignore` ignores that build artifact, so `git archive HEAD` would ship
 * a tarball with no worker in it. SECURITY-CRITICAL: this path excludes
 * `.env*`, `.npmrc`, `node_modules`, `.git`, `.guuey-dev`, the root `dist` (unless `entry` is in it), and
 * `*.tsbuildinfo` explicitly — a working-tree tar is the one packing path
 * that could otherwise leak an uncommitted local secret file into a build
 * image.
 *
 * Behavior is byte-identical to the logic that was previously inline in
 * `deploy()` — this is a pure extraction so `guuey mcp deploy` can reuse it.
 */
export function packSource(opts: {
  buildId: string;
  cwd: string;
  /** Tar the working tree instead of `git archive` (committed-only). Default `false`. */
  includeWorkingTree?: boolean;
  /**
   * Top-level entries to leave out of the tarball (e.g. {@link localWebAppEntries}).
   * Working-tree packing only: `git archive` ships committed files as they are,
   * so passing this without `includeWorkingTree` is a programming error.
   */
  omitTopLevel?: readonly string[];
  /**
   * The built file the deploy runs, relative to `cwd`. When it is under the root `dist/`, that folder ships: left out, the
   * upload would carry no worker, and nothing before the first message would say so.
   */
  entry?: string;
}): PackResult {
  const { buildId, cwd, includeWorkingTree = false, entry } = opts;
  if ((opts.omitTopLevel ?? []).length > 0 && !includeWorkingTree) {
    throw new Error('packSource: omitTopLevel needs includeWorkingTree');
  }
  const entryFolder = entry === undefined ? undefined : relative(cwd, resolve(cwd, entry)).split(sep)[0];
  const omitTopLevel = [...ROOT_BUILD_OUTPUT.filter((name) => name !== entryFolder), ...(opts.omitTopLevel ?? [])];
  const tarballPath = join(tmpdir(), `ggui-deploy-${buildId}.tar.gz`);

  console.log('  Packaging source...');
  // Check for uncommitted changes — committed-files-only packing paths only.
  // A working-tree run ships uncommitted files by design, so this warning
  // would state the opposite of reality there.
  if (!includeWorkingTree) {
    try {
      const status = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf-8', cwd });
      if (status.trim()) {
        console.log('  Warning: uncommitted changes detected — only committed files will be deployed.');
      }
    } catch {
      // Not a git repo — fallback to tar
    }
  }

  // Resolve workspace:* dependencies — pack them as local tarballs so the
  // remote Docker build can install them without access to the pnpm workspace.
  const stagingDir = join(tmpdir(), `ggui-deploy-staging-${buildId}`);
  mkdirSync(stagingDir, { recursive: true });
  const pkgJsonPath = join(cwd, 'package.json');
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'));
  let hasWorkspaceDeps = false;

  // The legacy (non-orchestrated) code-mode deploy requires a user-committed
  // Dockerfile — default-Dockerfile injection was retired with
  // @ggui-ai/build-templates, and mode detection by the caller already
  // proved one exists, so this is a defensive log line only. It does NOT
  // apply to the code-orchestrated agent leg (`includeWorkingTree`): that
  // shape is built from guuey's own Kaniko Dockerfile template, so there is
  // no user Dockerfile in play, and printing this line there would be false.
  if (!includeWorkingTree) {
    console.log("  Using your project's Dockerfile.");
  }

  // Build a {pkgName → sourceDir} map for every workspace package in the
  // monorepo so we can recursively resolve transitive workspace deps. Without
  // this, a packed @ggui-ai/server still references @ggui-ai/protocol@0.0.2
  // at a real version number (pnpm pack converts workspace:* → version), and
  // npm tries to fetch that from the public registry where it isn't published.
  const workspaceMap = discoverWorkspacePackages(cwd);

  // BFS: pack direct workspace deps, inspect each packed tarball for
  // transitive workspace deps, queue those too.
  const packedByName = new Map<string, string>();
  const queue: string[] = [];
  for (const depType of ['dependencies', 'devDependencies'] as const) {
    const deps = pkgJson[depType] as Record<string, string> | undefined;
    if (!deps) continue;
    for (const [name, version] of Object.entries(deps)) {
      if (version.startsWith('workspace:')) queue.push(name);
    }
  }

  while (queue.length > 0) {
    const name = queue.shift()!;
    if (packedByName.has(name)) continue;
    const sourceDir = workspaceMap.get(name);
    if (!sourceDir) {
      console.warn(`  Warning: workspace dep ${name} not found in monorepo`);
      continue;
    }
    try {
      const pack = packageManagerSpawn('pnpm', ['pack', '--pack-destination', stagingDir]);
      const packOutput = execFileSync(pack.file, [...pack.args], {
        encoding: 'utf-8',
        stdio: 'pipe',
        cwd: sourceDir,
        shell: pack.shell,
      }).trim();
      const tgzName = packOutput.split('\n').pop()!.trim();
      const tgzBase = basename(tgzName);
      packedByName.set(name, tgzBase);
      console.log(`  Packed workspace dep: ${name} → ${tgzBase}`);
      hasWorkspaceDeps = true;

      const packedPkgJson = JSON.parse(
        // `tgzBase` is what `pnpm pack` printed — derived from the app's own
        // package name/version, i.e. builder-controlled: argv, never a string.
        execFileSync('tar', ['-xOzf', join(stagingDir, tgzBase), 'package/package.json'], {
          encoding: 'utf-8',
          stdio: 'pipe',
        }),
      );
      for (const depType of ['dependencies', 'peerDependencies'] as const) {
        const deps = packedPkgJson[depType] as Record<string, string> | undefined;
        if (!deps) continue;
        for (const depName of Object.keys(deps)) {
          if (workspaceMap.has(depName) && !packedByName.has(depName)) {
            queue.push(depName);
          }
        }
      }
    } catch (err) {
      console.warn(`  Warning: failed to pack ${name}: ${err instanceof Error ? err.message : err}`);
    }
  }

  if (hasWorkspaceDeps) {
    // Rewrite top-level deps to file: refs.
    for (const depType of ['dependencies', 'devDependencies'] as const) {
      const deps = pkgJson[depType] as Record<string, string> | undefined;
      if (!deps) continue;
      for (const [name, version] of Object.entries(deps)) {
        if (!version.startsWith('workspace:')) continue;
        const tgz = packedByName.get(name);
        if (tgz) deps[name] = `file:./.ggui-deps/${tgz}`;
      }
    }
    // Overrides force npm to resolve transitive workspace deps to our packed
    // tarballs too (e.g. @ggui-ai/server → @ggui-ai/protocol dep).
    const overrides = (pkgJson.overrides ??= {}) as Record<string, string>;
    for (const [name, tgz] of packedByName) {
      overrides[name] = `file:./.ggui-deps/${tgz}`;
    }
  }

  // Staging path is only needed when packing workspace deps — user always
  // commits their own Dockerfile (no injection path).
  const useStagingPath = hasWorkspaceDeps;

  // Create the tarball — use tar (not git archive) to include staged workspace deps
  try {
    if (useStagingPath) {
      // Copy the project FIRST, so our later writes (modified package.json,
      // generated package-lock.json) are not clobbered by the source's
      // workspace:* package.json. A Node copy, not rsync (guuey#3285): rsync
      // is usually absent on Windows.
      copyStagingTree(cwd, stagingDir, omitTopLevel);
      // Move packed tarballs to .ggui-deps/ inside staging
      mkdirSync(join(stagingDir, '.ggui-deps'), { recursive: true });
      for (const f of readdirSync(stagingDir)) {
        if (f.endsWith('.tgz')) {
          renameSync(join(stagingDir, f), join(stagingDir, '.ggui-deps', f));
        }
      }
      if (hasWorkspaceDeps) {
        // Now write the modified package.json (with file:./.ggui-deps/*.tgz
        // refs + overrides) and generate its matching lockfile. Order matters
        // — must be after the copy so the copy doesn't overwrite it.
        writeFileSync(join(stagingDir, 'package.json'), JSON.stringify(pkgJson, null, 2));
        try {
          // stderr is piped (the shell form's `2>/dev/null`).
          const lock = packageManagerSpawn('npm', ['install', '--package-lock-only', '--ignore-scripts', '--legacy-peer-deps']);
          execFileSync(lock.file, [...lock.args], { stdio: 'pipe', cwd: stagingDir, shell: lock.shell });
        } catch {
          // lockfile gen may warn but still produce a valid file
        }
      }
      execFileSync('tar', ['czf', tarballPath, '-C', stagingDir, '.'], { stdio: 'pipe' });
    } else if (includeWorkingTree) {
      // Opt-in working-tree tar (see doc comment) — NOT git archive, so
      // uncommitted/gitignored files (e.g. the freshly built
      // `guuey.worker.js`) are included. SECURITY-CRITICAL: exclude secrets
      // and build/dev artifacts explicitly, since this is the one packing
      // path that ships more than `git archive`'s committed-files snapshot.
      tarWorkingTree(tarballPath, cwd, omitTopLevel);
    } else {
      // User has their own Dockerfile and no workspace deps — git archive
      // is fastest (only ships committed files). CRITICAL: run git archive
      // to a temp tar FIRST (not piped into gzip) — a `git archive | gzip`
      // pipeline masks git's failure behind gzip's success and silently
      // writes a 0-byte tarball. Verify a non-empty result before trusting
      // it; otherwise fall back to a working-tree tar (covers non-git dirs
      // and repos with no HEAD — e.g. a freshly scaffolded `--no-git` app).
      let archived = false;
      try {
        execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { stdio: 'pipe', cwd });
        execFileSync('git', ['archive', '--format=tar.gz', '-o', tarballPath, 'HEAD'], {
          stdio: 'pipe',
          cwd,
        });
        archived = statSync(tarballPath).size > 0;
      } catch {
        archived = false;
      }
      if (!archived) {
        tarWorkingTree(tarballPath, cwd, omitTopLevel);
      }
    }
  } catch {
    // Fallback: use tar directly
    tarWorkingTree(tarballPath, cwd, omitTopLevel);
  }

  const tarballBuffer = readFileSync(tarballPath);
  const tarballSize = tarballBuffer.length;
  const sourceHash = createHash('sha256').update(tarballBuffer).digest('hex');
  console.log(`  Packaged ${(tarballSize / 1024).toFixed(0)} KB`);

  return { tarballPath, tarballSize, sourceHash };
}

/** What to hand `execFileSync` to run one package-manager call on this machine. */
export interface PackageManagerSpawn {
  readonly file: string;
  readonly args: readonly string[];
  readonly shell: boolean;
}

/**
 * How to spawn `pnpm`/`npm` here (guuey#3285), create-agentic-app's rule
 * (`pnpmSpawn`). On Windows both are `.cmd` shims: a spawn without a shell
 * searches PATH for `.com`/`.exe` only and never finds them, and Node refuses
 * to spawn a `.cmd` without one (EINVAL since the CVE-2024-27980 fix). So on
 * Windows the call is ONE command line through cmd.exe (arguments beside
 * `shell: true` are deprecated, DEP0190). Unlike the scaffold's fixed pieces,
 * an argument here can be a path (the staging dir under the user's temp
 * folder, which may hold a space), so each one that is not plainly safe is
 * double-quoted; one carrying `"`, `%` or `!` (which cmd.exe expands even
 * inside quotes, `!` when delayed expansion is on in the registry) or a line
 * break cannot be passed safely and throws instead.
 */
export function packageManagerSpawn(
  file: 'pnpm' | 'npm',
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): PackageManagerSpawn {
  if (platform !== 'win32') return { file, args, shell: false };
  return { file: [file, ...args.map((arg) => cmdArg(file, arg))].join(' '), args: [], shell: true };
}

function cmdArg(file: string, arg: string): string {
  if (/^[\w\-.,:/\\=@+]+$/.test(arg)) return arg;
  if (/["%!\r\n]/.test(arg)) {
    throw new Error(`cannot pass ${JSON.stringify(arg)} to ${file} through cmd.exe`);
  }
  return `"${arg}"`;
}

/**
 * What the staging copy leaves out (guuey#3285, guuey#3502):
 * - the shared never-packed list ({@link isPackExcludedPath}) at any depth;
 * - the `omitTopLevel` entries at the project ROOT only ({@link ROOT_BUILD_OUTPUT} unless told otherwise), so a vendored
 *   dependency's `vendor/some-dep/dist/` still ships.
 *
 * `relPath` is relative to the project root, in this platform's separators.
 */
export function isStagingExcluded(relPath: string, omitTopLevel: readonly string[] = ROOT_BUILD_OUTPUT): boolean {
  if (relPath === '') return false;
  const parts = relPath.split(sep);
  const name = parts[parts.length - 1]!;
  if (parts.length === 1 && omitTopLevel.includes(name)) return true;
  return isPackExcludedPath(parts);
}

/**
 * Copy the project at `cwd` into `stagingDir` (which may already hold the
 * packed workspace tarballs), minus {@link isStagingExcluded}. Symlinks are
 * copied as links with their target text unchanged, and timestamps are kept,
 * as `rsync -a` did.
 */
export function copyStagingTree(cwd: string, stagingDir: string, omitTopLevel: readonly string[] = ROOT_BUILD_OUTPUT): void {
  cpSync(cwd, stagingDir, {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    filter: (src) => !isStagingExcluded(relative(cwd, src), omitTopLevel),
  });
}

/** Remove the temporary tarball file, ignoring errors. */
export function cleanup(tarballPath: string): void {
  try {
    unlinkSync(tarballPath);
  } catch {
    /* ignore */
  }
}

/**
 * Parse a cliApi error response body into a human-readable message.
 *
 * `backend/amplify/functions/shared/response.ts#httpError` serializes every
 * error NESTED — `{ error: { code, message } }` — but every CLI call site
 * used to read `data.error` as though it were a flat string, which prints
 * `[object Object]` on every real API error. This is the one parser every
 * caller should use: it tries the nested `{error:{message}}` shape first,
 * then a flat `{error: string}` shape (for any legacy/ad-hoc response that
 * isn't `httpError`-shaped), then a top-level `message` field, and finally
 * falls back to the caller-supplied default (typically `HTTP <status>`).
 *
 * The nested shape's `code` is PRINTED, as a `[CODE] ` prefix. Two of the
 * codes a CLI user meets are only actionable once named — `AGENT_MAX_PODS`
 * (the plan/admin replica ceiling) and `COLOCATED_STATE_UNARMED` (durable
 * state not armed for this env), both 409s off the same `--max-pods` write —
 * and the message alone gives a support thread nothing to grep for.
 */
export function parseApiError(data: unknown, fallback: string): string {
  if (data === null || typeof data !== 'object') return fallback;
  const record = data as Record<string, unknown>;
  const err = record.error;
  if (err !== null && typeof err === 'object') {
    const nested = (err as Record<string, unknown>).message;
    if (typeof nested === 'string' && nested.length > 0) {
      const code = (err as Record<string, unknown>).code;
      return typeof code === 'string' && code.length > 0 ? `[${code}] ${nested}` : nested;
    }
  }
  if (typeof err === 'string' && err.length > 0) return err;
  if (typeof record.message === 'string' && record.message.length > 0) return record.message;
  return fallback;
}

/**
 * Walk up from `startDir` to find `pnpm-workspace.yaml`, then enumerate
 * every package.json under the common workspace top-levels and return a
 * `{ pkgName → absolute dir }` map. Used by the deploy packer to resolve
 * transitive workspace deps (e.g. @ggui-ai/server → @ggui-ai/protocol)
 * so the remote `npm ci` can install them from packed tarballs.
 */
function discoverWorkspacePackages(startDir: string): Map<string, string> {
  const map = new Map<string, string>();
  let dir = startDir;
  let root: string | null = null;
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) {
      root = dir;
      break;
    }
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  if (!root) return map;

  const candidates = ['packages', 'core', 'cloud', 'agents', 'internal'];
  for (const top of candidates) {
    const topDir = join(root, top);
    if (!existsSync(topDir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(topDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const pkgDir = join(topDir, entry);
      const pkgJsonPath = join(pkgDir, 'package.json');
      try {
        if (!statSync(pkgDir).isDirectory()) continue;
        if (!existsSync(pkgJsonPath)) continue;
        const pj = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'));
        if (typeof pj.name === 'string') map.set(pj.name, pkgDir);
      } catch {
        // ignore
      }
    }
  }
  return map;
}

/**
 * A response's JSON body, or exit 1 with the server's own message (its
 * `[CODE]` included, via {@link parseApiError}) and `Could not read <what>:
 * HTTP <status>` when it sent none (guuey#3284). The CLI's one way to read a
 * response that must succeed: an inline `if (!res.ok)` copy of this is
 * retired the next time its file is touched. Callers pass their own literal
 * route to {@link apiRequest}, so the release gate's route derivation still
 * reads every route.
 */
export async function readOk<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) {
    const data: unknown = await res.json().catch(() => ({}));
    out.error(parseApiError(data, `Could not read ${what}: HTTP ${res.status}`));
    process.exit(1);
  }
  return (await res.json()) as T;
}

/** Make an authenticated JSON request to the CLI API. */
export async function apiRequest(
  pat: string,
  config: { apiUrl?: string },
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  if (!config.apiUrl) {
    throw new Error('REST API URL not configured. Ensure amplify_outputs.json is present or set GUUEY_API_URL.');
  }
  const baseUrl = config.apiUrl.replace(/\/$/, '');
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...cliApiAuthHeaders(pat),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

/**
 * The CLI's one rule for which `GET /apps/:id/deployments` row is SERVING
 * (guuey#3283): status `'live'`. In-flight rows (`queued`/`building`/
 * `deploying`) and terminal ones (`superseded`/`undeployed`/`failed`) are not.
 * Every "what is this app running" read in the CLI goes through this and
 * {@link newestBuild}, so the rule has one definition on this side of the
 * publish boundary (the console's is `pickLatestLiveDeployment`).
 */
export function isServingBuild(row: { status: string }): boolean {
  return row.status === 'live';
}

/**
 * The newest (highest `buildNumber`) row that `keep` accepts, whatever order
 * the list came in (an older backend in a rolling release sorts by
 * `updatedAt`), or `null` when none does.
 */
export function newestBuild<T extends { buildNumber: number }>(
  rows: ReadonlyArray<T>,
  keep: (row: T) => boolean,
): T | null {
  let newest: T | null = null;
  for (const row of rows) {
    if (!keep(row)) continue;
    if (newest === null || row.buildNumber > newest.buildNumber) newest = row;
  }
  return newest;
}
