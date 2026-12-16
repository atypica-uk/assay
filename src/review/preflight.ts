import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AssayError } from "../errors.js";

/**
 * Name-based credential preflight for isolated mode.
 *
 * Isolated mode must not expose credential-shaped workspace files to the
 * agent. Instead of refusing the run, Assay builds a filtered view of the
 * workspace without matching files and mounts that view read-only into the
 * agent container. The host checkout is left unchanged. Matching is
 * name-based and bounded, not a full secret scanner: it covers environment
 * files, persisted git auth, Google credential files and service-account keys,
 * keeps conventional placeholder environment files, and in dependency/cache
 * directory names keeps tracked files while omitting untracked content. File
 * contents are never read, logged or included in errors.
 */

/** Dependency and cache directory names filtered to tracked files when inside git. */
const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  ".venv",
  "venv",
  "vendor",
  "__pycache__",
  ".gradle",
  ".m2",
  ".cargo",
  "target",
  ".next",
  ".cache",
]);

/** Conventional placeholder environment files that are safe by convention. */
const ENV_PLACEHOLDER = /^\.env\.(example|sample|template|dist|defaults)$/i;

/** High-confidence credential basenames; the first matching rule wins. */
const CREDENTIAL_BASENAMES: ReadonlyArray<[RegExp, string]> = [
  [/^\.env$/i, "environment file"],
  [/^\.env\..+/i, "environment file"],
  [/^(\.git-credentials|_netrc|\.netrc)$/i, "persisted git auth"],
  [/^application_default_credentials\.json$/i, "Google application-default credentials"],
  [/^client_secret[^/]*\.json$/i, "Google OAuth client secret"],
  [/^google[-_]credentials[^/]*\.json$/i, "Google credential file"],
  [/^gha-creds-[^/]*\.json$/i, "Google GitHub Actions credential file"],
  [/service-account[^/]*\.json$/i, "Google service-account key"],
];

/** Environment variables whose target files must stay out of the agent view. */
const CREDENTIAL_ENV_VARS = [
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
  "GOOGLE_GHA_CREDS_PATH",
] as const;

/** Bound on walked entries so a pathological workspace cannot hang the run. */
const MAX_SCAN_ENTRIES = 50_000;

/** Bound on path listings in warnings and prompts. */
const MAX_LISTED_HIDDEN = 50;

/** One credential-shaped workspace file: its workspace-relative path and why. */
export interface CredentialFinding {
  path: string;
  reason: string;
}

interface TrackedWorkspace {
  files: ReadonlySet<string>;
  directories: ReadonlySet<string>;
}

/** A filtered workspace view safe to mount read-only into the agent container. */
export interface IsolatedWorkspaceView {
  /** Absolute host path of the filtered workspace view. */
  workspace: string;
  /** Credential-shaped paths withheld from the agent view, sorted by path. */
  hidden: CredentialFinding[];
  /** Dependency/cache directories omitted or filtered to tracked files. */
  omittedDirectories: string[];
  /** Removes the temporary filtered view from the host. */
  cleanup(): void;
}

/** Options for preparing an isolated workspace view. */
export interface PrepareIsolatedWorkspaceOptions {
  /** Parent directory for the temporary view; defaults to the OS temp directory. */
  tempRoot?: string;
  /** Environment used to resolve Google credential-file variables; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Maximum walked/copied entries; defaults to 50,000 and overridable for tests. */
  maxScanEntries?: number;
}

function preflightError(message: string, cause?: unknown): AssayError {
  return new AssayError({ code: "CONFIG_INVALID", message, cause });
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ]) {
    delete env[key];
  }
  return env;
}

function readTrackedWorkspace(workspace: string): TrackedWorkspace {
  const files = new Set<string>();
  const directories = new Set<string>();
  try {
    const output = execFileSync("git", ["-C", realpathSync(workspace), "ls-files", "-z"], {
      encoding: "utf8",
      env: gitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16_000_000,
    });
    for (const raw of output.split("\0")) {
      if (raw === "") continue;
      const normalized = path.normalize(raw);
      if (
        normalized === "." ||
        normalized === ".." ||
        normalized.startsWith(`..${path.sep}`) ||
        path.isAbsolute(normalized)
      ) {
        continue;
      }
      files.add(normalized);
      let directory = path.dirname(normalized);
      while (directory !== "." && directory !== "" && !directories.has(directory)) {
        directories.add(directory);
        directory = path.dirname(directory);
      }
    }
  } catch {
    return { files, directories };
  }
  return { files, directories };
}

function classifyBasename(basename: string): string | undefined {
  if (ENV_PLACEHOLDER.test(basename)) return undefined;
  for (const [pattern, reason] of CREDENTIAL_BASENAMES) {
    if (pattern.test(basename)) return reason;
  }
  return undefined;
}

/** Returns the credential reason for a repository-relative or absolute path. */
export function credentialReasonForPath(filePath: string): string | undefined {
  return classifyBasename(path.posix.basename(filePath));
}

/**
 * Walks a workspace and returns credential-shaped files by name. Symlinks are
 * never followed, dependency/cache-named directories are filtered to tracked
 * files and the walk is bounded; an unbounded or unreadable workspace fails
 * closed with `CONFIG_INVALID`.
 */
export function findCredentialFiles(
  workspace: string,
  tracked: TrackedWorkspace = readTrackedWorkspace(workspace),
  maxScanEntries: number = MAX_SCAN_ENTRIES,
): CredentialFinding[] {
  const findings: CredentialFinding[] = [];
  let scanned = 0;
  const countEntry = (): void => {
    scanned += 1;
    if (scanned > maxScanEntries) {
      throw preflightError(
        `Credential preflight scanned more than ${maxScanEntries} workspace entries without completing; the workspace is too large or contains a cycle`,
      );
    }
  };
  const stack: Array<{ directory: string; inSkippedDirectory: boolean }> = [
    { directory: workspace, inSkippedDirectory: false },
  ];
  while (stack.length > 0) {
    const { directory, inSkippedDirectory } = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      throw preflightError(
        `Credential preflight could not read the workspace directory: ${directory}`,
        error,
      );
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      const relative = path.relative(workspace, full);
      if (entry.isSymbolicLink()) {
        if (inSkippedDirectory && !tracked.files.has(relative)) continue;
        countEntry();
        const reason = classifyBasename(entry.name);
        if (reason !== undefined) {
          findings.push({ path: relative, reason });
        }
        continue;
      }
      if (entry.isDirectory()) {
        const skipped = inSkippedDirectory || SKIPPED_DIRECTORIES.has(entry.name);
        if (skipped && !tracked.directories.has(relative)) continue;
        countEntry();
        stack.push({ directory: full, inSkippedDirectory: skipped });
        continue;
      }
      if (inSkippedDirectory && !tracked.files.has(relative)) continue;
      countEntry();
      const reason = classifyBasename(entry.name);
      if (reason !== undefined) {
        findings.push({ path: relative, reason });
      }
    }
  }
  findings.sort((left, right) => left.path.localeCompare(right.path));
  return findings;
}

function normalizeRepositoryPath(value: string): string {
  const normalized = path.posix.normalize(value);
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

function normalizeHiddenPaths(paths: readonly string[] = []): Set<string> {
  return new Set(paths.map(normalizeRepositoryPath));
}

/** Returns credential-shaped findings for a collection of paths, deduped by path. */
export function findCredentialPaths(
  paths: readonly string[],
  knownHidden: readonly string[] = [],
): CredentialFinding[] {
  const hidden = normalizeHiddenPaths(knownHidden);
  const found = new Map<string, CredentialFinding>();
  for (const filePath of paths) {
    const reason = hidden.has(normalizeRepositoryPath(filePath))
      ? "hidden workspace credential file"
      : credentialReasonForPath(filePath);
    if (reason !== undefined && !found.has(filePath)) {
      found.set(filePath, { path: filePath, reason });
    }
  }
  return [...found.values()].sort((left, right) => left.path.localeCompare(right.path));
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

function workspaceRelativePath(
  root: string,
  rootReal: string,
  candidate: string,
): string | undefined {
  for (const base of [root, rootReal]) {
    if (!isInside(base, candidate)) continue;
    const relative = path.relative(base, candidate);
    if (relative !== "") return relative;
  }
  return undefined;
}

interface EnvironmentCredentialScan {
  findings: CredentialFinding[];
  inodeReasons: Map<string, string>;
}

function findEnvironmentCredentialFiles(
  root: string,
  rootReal: string,
  env: NodeJS.ProcessEnv,
): EnvironmentCredentialScan {
  const found = new Map<string, CredentialFinding>();
  const inodeReasons = new Map<string, string>();
  const addFinding = (relative: string, reason: string): void => {
    if (relative !== "" && !found.has(relative)) {
      found.set(relative, { path: relative, reason });
    }
  };
  const inspectCandidate = (candidate: string, variable: string): void => {
    const reason = `credential file referenced by ${variable}`;
    const relative = workspaceRelativePath(root, rootReal, candidate);
    if (relative !== undefined) {
      const sourcePath = path.join(root, relative);
      let stats;
      try {
        stats = lstatSync(sourcePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw preflightError(
          `Isolated workspace scan could not inspect credential path referenced by ${variable}`,
          error,
        );
      }
      if (stats.isDirectory()) return;
      if (!stats.isFile() && !stats.isSymbolicLink()) return;
      addFinding(relative, reason);
    }
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch {
      return;
    }
    let targetStats;
    try {
      targetStats = statSync(real, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw preflightError(
        `Isolated workspace scan could not inspect credential path referenced by ${variable}`,
        error,
      );
    }
    if (!targetStats.isFile()) return;
    const inode = `${targetStats.dev}:${targetStats.ino}`;
    if (!inodeReasons.has(inode)) inodeReasons.set(inode, reason);
    const realRelative = workspaceRelativePath(root, rootReal, real);
    if (realRelative !== undefined) addFinding(realRelative, reason);
  };
  for (const variable of CREDENTIAL_ENV_VARS) {
    const raw = env[variable];
    if (raw === undefined || raw.trim() === "") continue;
    const value = raw.trim();
    const candidates = path.isAbsolute(value)
      ? [path.resolve(value)]
      : [...new Set([path.resolve(root, value), path.resolve(value)])];
    for (const candidate of candidates) inspectCandidate(candidate, variable);
  }
  return {
    findings: [...found.values()].sort((left, right) => left.path.localeCompare(right.path)),
    inodeReasons,
  };
}

function findInodeMatches(
  workspace: string,
  inodeReasons: ReadonlyMap<string, string>,
  tracked: TrackedWorkspace,
  maxScanEntries: number = MAX_SCAN_ENTRIES,
): CredentialFinding[] {
  if (inodeReasons.size === 0) return [];
  const findings: CredentialFinding[] = [];
  let scanned = 0;
  const countEntry = (): void => {
    scanned += 1;
    if (scanned > maxScanEntries) {
      throw preflightError(
        `Credential preflight scanned more than ${maxScanEntries} workspace entries without completing; the workspace is too large or contains a cycle`,
      );
    }
  };
  const stack: Array<{ directory: string; inSkippedDirectory: boolean }> = [
    { directory: workspace, inSkippedDirectory: false },
  ];
  while (stack.length > 0) {
    const { directory, inSkippedDirectory } = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      throw preflightError(
        `Credential preflight could not read the workspace directory: ${directory}`,
        error,
      );
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(directory, entry.name);
      const relative = path.relative(workspace, full);
      if (entry.isDirectory()) {
        const skipped = inSkippedDirectory || SKIPPED_DIRECTORIES.has(entry.name);
        if (skipped && !tracked.directories.has(relative)) continue;
        countEntry();
        stack.push({ directory: full, inSkippedDirectory: skipped });
        continue;
      }
      if (inSkippedDirectory && !tracked.files.has(relative)) continue;
      countEntry();
      let stats;
      try {
        stats = lstatSync(full, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw preflightError(
          `Isolated workspace scan could not inspect a workspace file`,
          error,
        );
      }
      if (!stats.isFile()) continue;
      const reason = inodeReasons.get(`${stats.dev}:${stats.ino}`);
      if (reason !== undefined) {
        findings.push({ path: relative, reason });
      }
    }
  }
  findings.sort((left, right) => left.path.localeCompare(right.path));
  return findings;
}

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  const simple: Record<string, number> = {
    a: 7,
    b: 8,
    t: 9,
    n: 10,
    v: 11,
    f: 12,
    r: 13,
    '"': 34,
    "\\": 92,
  };
  for (let index = 0; index < inner.length; index += 1) {
    const codePoint = inner.codePointAt(index);
    if (codePoint === undefined) break;
    const character = String.fromCodePoint(codePoint);
    if (character !== "\\") {
      for (const byte of Buffer.from(character, "utf8")) bytes.push(byte);
      index += character.length - 1;
      continue;
    }
    const next = inner[index + 1];
    if (next === undefined) break;
    index += 1;
    if (Object.hasOwn(simple, next)) {
      bytes.push(simple[next]!);
    } else if (next >= "0" && next <= "7") {
      let octal = next;
      for (let count = 0; count < 2; count += 1) {
        const digit = inner[index + 1];
        if (digit !== undefined && digit >= "0" && digit <= "7") {
          octal += digit;
          index += 1;
        } else {
          break;
        }
      }
      bytes.push(Number.parseInt(octal, 8));
    } else {
      for (const byte of Buffer.from(next, "utf8")) bytes.push(byte);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripGitPrefix(raw: string): string {
  const unquoted = unquoteGitPath(raw);
  if (unquoted.startsWith("a/") || unquoted.startsWith("b/")) {
    return unquoted.slice(2);
  }
  return unquoted;
}

function mapDiffHeaderPath(line: string): string | undefined {
  const rest = line.slice(4).trim();
  if (rest === "" || rest === "/dev/null") return undefined;
  if (rest.startsWith('"')) {
    let escaped = false;
    for (let index = 1; index < rest.length; index += 1) {
      const character = rest[index]!;
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        return stripGitPrefix(rest.slice(0, index + 1));
      }
    }
  }
  const tab = rest.indexOf("\t");
  const raw = tab === -1 ? rest : rest.slice(0, tab);
  return stripGitPrefix(raw);
}

function splitQuotedPath(rest: string): [string, string] | undefined {
  if (!rest.startsWith('"')) return undefined;
  let escaped = false;
  for (let index = 1; index < rest.length; index += 1) {
    const character = rest[index]!;
    if (escaped) {
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (character === '"') {
      const first = rest.slice(0, index + 1);
      const remainder = rest.slice(index + 1).trimStart();
      return [first, remainder];
    }
  }
  return undefined;
}

function diffGitPaths(line: string): string[] {
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const quoted = splitQuotedPath(rest);
    if (quoted !== undefined) {
      return [stripGitPrefix(quoted[0]), stripGitPrefix(quoted[1])];
    }
  }
  const quotedSecond = rest.lastIndexOf(' "');
  if (quotedSecond > 0) {
    return [
      stripGitPrefix(rest.slice(0, quotedSecond)),
      stripGitPrefix(rest.slice(quotedSecond + 1)),
    ];
  }
  const marker = " b/";
  const separator = rest.lastIndexOf(marker);
  if (separator <= 2 || !rest.startsWith("a/")) return [];
  return [stripGitPrefix(rest.slice(0, separator)), stripGitPrefix(rest.slice(separator + 1))];
}

function scanCredentialDiff(
  diff: string,
  onHiddenPath?: (path: string, reason: string) => void,
  knownHidden: ReadonlySet<string> = new Set(),
): string {
  if (diff === "") return diff;
  const kept: string[] = [];
  let block: string[] = [];
  let hidden = false;
  let inHeaders = false;
  const flush = (): void => {
    if (block.length > 0 && !hidden) kept.push(...block);
    block = [];
    hidden = false;
    inHeaders = false;
  };
  const note = (candidate: string | undefined): boolean => {
    if (candidate === undefined) return false;
    const reason = knownHidden.has(normalizeRepositoryPath(candidate))
      ? "hidden workspace credential file"
      : credentialReasonForPath(candidate);
    if (reason === undefined) return false;
    onHiddenPath?.(candidate, reason);
    return true;
  };
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      block.push(line);
      inHeaders = true;
      for (const candidate of diffGitPaths(line)) {
        if (note(candidate)) hidden = true;
      }
      continue;
    }
    if (block.length === 0) {
      kept.push(line);
      continue;
    }
    block.push(line);
    if (
      line.startsWith("@@ ") ||
      line.startsWith("Binary files ") ||
      line.startsWith("GIT binary patch")
    ) {
      inHeaders = false;
    } else if (inHeaders && (line.startsWith("+++ ") || line.startsWith("--- "))) {
      if (note(mapDiffHeaderPath(line))) hidden = true;
    }
  }
  flush();
  return kept.join("\n");
}

/** Removes unified-diff blocks for credential-shaped or known hidden file paths. */
export function filterCredentialDiff(
  diff: string,
  knownHidden: readonly string[] = [],
): string {
  return scanCredentialDiff(diff, undefined, normalizeHiddenPaths(knownHidden));
}

/** Returns credential-shaped or known hidden paths referenced by a unified diff. */
export function findCredentialPathsInDiff(
  diff: string,
  knownHidden: readonly string[] = [],
): CredentialFinding[] {
  const found = new Map<string, CredentialFinding>();
  scanCredentialDiff(
    diff,
    (filePath, reason) => {
      if (!found.has(filePath)) found.set(filePath, { path: filePath, reason });
    },
    normalizeHiddenPaths(knownHidden),
  );
  return [...found.values()].sort((left, right) => left.path.localeCompare(right.path));
}

/** Builds the warning listing hidden paths and omitted directories only, never contents. */
export function hiddenCredentialsWarning(
  hidden: readonly CredentialFinding[],
  omittedDirectories: readonly string[] = [],
): string | undefined {
  if (hidden.length === 0 && omittedDirectories.length === 0) return undefined;
  const sections: string[] = [];
  if (hidden.length > 0) {
    const listed = hidden
      .slice(0, MAX_LISTED_HIDDEN)
      .map((finding) => `  ${finding.path} (${finding.reason})`)
      .join("\n");
    const remainder =
      hidden.length > MAX_LISTED_HIDDEN
        ? `\n  …and ${hidden.length - MAX_LISTED_HIDDEN} more`
        : "";
    sections.push(
      `Warning: isolated mode hid ${hidden.length} credential-shaped ` +
        `${hidden.length === 1 ? "file" : "files"} from the agent view; the host ` +
        `checkout is unchanged and matching changed-file diff content is withheld:\n` +
        `${listed}${remainder}`,
    );
  }
  if (omittedDirectories.length > 0) {
    const listed = omittedDirectories
      .slice(0, MAX_LISTED_HIDDEN)
      .map((directory) => `  ${directory}`)
      .join("\n");
    const remainder =
      omittedDirectories.length > MAX_LISTED_HIDDEN
        ? `\n  …and ${omittedDirectories.length - MAX_LISTED_HIDDEN} more`
        : "";
    sections.push(
      `Warning: isolated mode omitted or filtered dependency/cache directories ` +
        `in the agent view (tracked files remain visible where present); the host ` +
        `checkout is unchanged:\n${listed}${remainder}`,
    );
  }
  return sections.join("\n");
}

/**
 * Builds a filtered workspace view without credential-shaped files. Matching
 * files, symlinks to them and hard links to them are omitted; placeholder
 * environment files and ordinary files are copied. Any scan or masking failure
 * removes the partial view and fails closed with `CONFIG_INVALID`.
 */
export function prepareIsolatedWorkspace(
  workspace: string,
  options: PrepareIsolatedWorkspaceOptions = {},
): IsolatedWorkspaceView {
  const root = path.resolve(workspace);
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch (error) {
    throw preflightError(`Isolated workspace could not be resolved: ${root}`, error);
  }
  const maxScanEntries = options.maxScanEntries ?? MAX_SCAN_ENTRIES;
  const tracked = readTrackedWorkspace(root);
  const hiddenMap = new Map<string, string>();
  const hiddenInodes = new Map<string, string>();
  const hiddenRealPaths = new Set<string>();
  for (const finding of findCredentialFiles(root, tracked, maxScanEntries)) {
    hiddenMap.set(finding.path, finding.reason);
  }
  const env = options.env ?? process.env;
  const envScan = findEnvironmentCredentialFiles(root, rootReal, env);
  for (const finding of envScan.findings) {
    if (!hiddenMap.has(finding.path)) hiddenMap.set(finding.path, finding.reason);
  }
  for (const finding of findInodeMatches(root, envScan.inodeReasons, tracked, maxScanEntries)) {
    if (!hiddenMap.has(finding.path)) hiddenMap.set(finding.path, finding.reason);
  }
  for (const relative of hiddenMap.keys()) {
    const hiddenPath = path.join(root, relative);
    try {
      const stats = lstatSync(hiddenPath, { bigint: true });
      hiddenInodes.set(`${stats.dev}:${stats.ino}`, relative);
      if (!stats.isSymbolicLink()) hiddenRealPaths.add(realpathSync(hiddenPath));
    } catch (error) {
      throw preflightError(
        `Isolated workspace scan could not inspect credential-shaped path: ${relative}`,
        error,
      );
    }
  }

  let shadow: string;
  try {
    const tempRoot = options.tempRoot ?? tmpdir();
    shadow = mkdtempSync(path.join(tempRoot, "assay-isolated-"));
  } catch (error) {
    throw preflightError(
      "Isolated workspace masking failed: could not create a filtered workspace view",
      error,
    );
  }

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      rmSync(shadow, { recursive: true, force: true });
    } catch {
    }
  };

  let copiedEntries = 0;
  const copyBuffer = Buffer.allocUnsafe(64 * 1024);
  const omittedDirectories = new Set<string>();

  const copySymlink = (
    sourcePath: string,
    targetPath: string,
  ): { copied: boolean; hiddenReason?: string } => {
    const link = readlinkSync(sourcePath);
    if (path.isAbsolute(link)) return { copied: false };
    const resolved = path.resolve(path.dirname(sourcePath), link);
    if (!isInside(root, resolved)) return { copied: false };
    const relativeResolved = path.relative(root, resolved);
    const directReason = hiddenMap.get(relativeResolved);
    if (directReason !== undefined) {
      return {
        copied: false,
        hiddenReason: `symlink to ${relativeResolved} (${directReason})`,
      };
    }
    let realResolved: string;
    try {
      realResolved = realpathSync(resolved);
    } catch {
      return { copied: false };
    }
    if (!isInside(rootReal, realResolved)) return { copied: false };
    const realReason = hiddenMap.get(path.relative(rootReal, realResolved));
    if (
      hiddenRealPaths.has(realResolved) ||
      hiddenRealPaths.has(resolved) ||
      realReason !== undefined
    ) {
      return {
        copied: false,
        hiddenReason: `symlink to ${relativeResolved} (${realReason ?? "credential-shaped file"})`,
      };
    }
    const targetStats = statSync(realResolved, { bigint: true });
    const hiddenOriginal = hiddenInodes.get(`${targetStats.dev}:${targetStats.ino}`);
    if (hiddenOriginal !== undefined) {
      return { copied: false, hiddenReason: `symlink to ${hiddenOriginal}` };
    }
    symlinkSync(link, targetPath);
    return { copied: true };
  };

  const copyDirectory = (
    relativeDir: string,
    skippedRoot: string | undefined,
  ): void => {
    const sourceDir = relativeDir === "" ? root : path.join(root, relativeDir);
    let entries;
    try {
      entries = readdirSync(sourceDir, { withFileTypes: true }).sort((left, right) =>
        left.name.localeCompare(right.name),
      );
    } catch (error) {
      throw preflightError(
        `Isolated workspace masking failed while reading a workspace directory`,
        error,
      );
    }
    const countEntry = (): void => {
      copiedEntries += 1;
      if (copiedEntries > maxScanEntries) {
        throw preflightError(
          `Isolated workspace masking scanned more than ${maxScanEntries} workspace entries without completing`,
        );
      }
    };
    for (const entry of entries) {
      const relative = path.join(relativeDir, entry.name);
      const sourcePath = path.join(sourceDir, entry.name);
      const targetPath = path.join(shadow, relative);
      if (entry.isDirectory()) {
        const isSkippedName = SKIPPED_DIRECTORIES.has(entry.name);
        const nextSkippedRoot =
          skippedRoot ??
          (isSkippedName ? relative : undefined);
        if (nextSkippedRoot !== undefined) {
          if (!tracked.directories.has(relative)) {
            omittedDirectories.add(nextSkippedRoot);
            continue;
          }
          countEntry();
          if (hiddenMap.has(relative)) continue;
          mkdirSync(targetPath);
          copyDirectory(relative, nextSkippedRoot);
          continue;
        }
        countEntry();
        if (hiddenMap.has(relative)) continue;
        mkdirSync(targetPath);
        copyDirectory(relative, undefined);
        continue;
      }
      if (entry.isSymbolicLink()) {
        if (skippedRoot !== undefined && !tracked.files.has(relative)) {
          omittedDirectories.add(skippedRoot);
          continue;
        }
        countEntry();
        if (hiddenMap.has(relative)) continue;
        const reason = classifyBasename(entry.name);
        if (reason !== undefined) {
          hiddenMap.set(relative, reason);
          continue;
        }
        const result = copySymlink(sourcePath, targetPath);
        if (result.hiddenReason !== undefined) {
          hiddenMap.set(relative, result.hiddenReason);
        } else if (!result.copied && skippedRoot !== undefined) {
          omittedDirectories.add(skippedRoot);
        }
        continue;
      }
      if (!entry.isFile()) {
        if (skippedRoot !== undefined) omittedDirectories.add(skippedRoot);
        else countEntry();
        continue;
      }
      if (skippedRoot !== undefined && !tracked.files.has(relative)) {
        omittedDirectories.add(skippedRoot);
        continue;
      }
      countEntry();
      if (hiddenMap.has(relative)) continue;
      const reason = classifyBasename(entry.name);
      if (reason !== undefined) {
        hiddenMap.set(relative, reason);
        continue;
      }
      let sourceFd: number;
      try {
        sourceFd = openSync(
          sourcePath,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
        );
      } catch (error) {
        throw preflightError(
          `Isolated workspace masking failed while opening a workspace file`,
          error,
        );
      }
      try {
        const stats = fstatSync(sourceFd, { bigint: true });
        if (!stats.isFile()) {
          throw preflightError(
            `Isolated workspace masking failed: a workspace entry changed type during masking`,
          );
        }
        const hiddenOriginal = hiddenInodes.get(`${stats.dev}:${stats.ino}`);
        if (hiddenOriginal !== undefined) {
          hiddenMap.set(relative, `hard link to ${hiddenOriginal}`);
          continue;
        }
        let targetFd: number;
        try {
          targetFd = openSync(
            targetPath,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
            0o600,
          );
        } catch (error) {
          throw preflightError(
            `Isolated workspace masking failed while creating a filtered workspace file`,
            error,
          );
        }
        try {
          let position = 0;
          while (true) {
            const read = readSync(sourceFd, copyBuffer, 0, copyBuffer.length, position);
            if (read === 0) break;
            let written = 0;
            while (written < read) {
              written += writeSync(
                targetFd,
                copyBuffer,
                written,
                read - written,
                position + written,
              );
            }
            position += read;
          }
        } finally {
          closeSync(targetFd);
        }
        chmodSync(targetPath, Number(stats.mode & 0o777n));
      } finally {
        closeSync(sourceFd);
      }
    }
  };

  try {
    copyDirectory("", undefined);
    for (const relative of hiddenMap.keys()) {
      let present = false;
      try {
        lstatSync(path.join(shadow, relative));
        present = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw preflightError(
            `Isolated workspace masking could not verify credential-shaped path: ${relative}`,
            error,
          );
        }
      }
      if (present) {
        throw preflightError(
          `Isolated workspace masking failed: credential-shaped path could not be hidden: ${relative}`,
        );
      }
    }
  } catch (error) {
    cleanup();
    if (error instanceof AssayError) throw error;
    throw preflightError(
      "Isolated workspace masking failed; refusing to start the agent",
      error,
    );
  }

  const hidden = [...hiddenMap.entries()]
    .map(([relative, reason]) => ({ path: relative, reason }))
    .sort((left, right) => left.path.localeCompare(right.path));
  const omitted = [...omittedDirectories].sort((left, right) =>
    left.localeCompare(right),
  );
  return { workspace: shadow, hidden, omittedDirectories: omitted, cleanup };
}

/**
 * Enforces the isolated-mode host requirement: Foundry's isolated executor
 * needs a Linux host with a Docker or Podman daemon. macOS/Windows cannot
 * provide the container-created Unix-socket topology, so fail early with the
 * documented fallback instead of a confusing container error.
 */
export function assertIsolatedHost(platform: NodeJS.Platform = process.platform): void {
  if (platform === "linux") return;
  throw new AssayError({
    code: "CONFIG_INVALID",
    message:
      `runtime.mode "isolated" requires a Linux host with a Docker or Podman daemon; ` +
      `this host is "${platform}". Use runtime.mode "embedded" as the documented ` +
      `fallback and see docs/troubleshooting.md for the host requirements.`,
  });
}
