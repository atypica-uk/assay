import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";

function git(workspace: string, args: readonly string[]): string {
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
  return execFileSync("git", ["-C", workspace, ...args], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * Verifies that a workspace is the repository root at the expected PR head.
 * Returns a clear host-side error message, or undefined when it matches.
 */
export function checkWorkspaceHead(
  workspace: string,
  expectedHead: string,
): string | undefined {
  const expected = expectedHead.toLowerCase();
  let inside: string;
  try {
    inside = git(workspace, ["rev-parse", "--is-inside-work-tree"]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return `Cannot verify workspace ${workspace}: git is required on the host (expected PR head ${expected}). Install git or pass --allow-workspace-mismatch to continue.`;
    }
    return `Workspace is not a git checkout: ${workspace} (expected PR head ${expected}). Check out ${expected} there, pass --workspace <checkout>, or pass --allow-workspace-mismatch to continue.`;
  }
  if (inside !== "true") {
    return `Workspace is not a git worktree: ${workspace} (expected PR head ${expected}). Check out ${expected} there, pass --workspace <checkout>, or pass --allow-workspace-mismatch to continue.`;
  }
  let root: string;
  let actual: string;
  let dirty: string;
  try {
    root = git(workspace, ["rev-parse", "--show-toplevel"]);
    actual = git(workspace, ["rev-parse", "--verify", "--quiet", "HEAD"]).toLowerCase();
    dirty = git(workspace, ["status", "--porcelain", "--untracked-files=no"]);
  } catch (error) {
    return `Could not read workspace HEAD at ${workspace} (expected PR head ${expected}). Ensure the checkout has a valid HEAD, or pass --allow-workspace-mismatch to continue.`;
  }
  let realWorkspace: string;
  let realRoot: string;
  try {
    realWorkspace = realpathSync(workspace);
    realRoot = realpathSync(root);
  } catch (error) {
    return `Could not resolve workspace path ${workspace} (expected PR head ${expected}). Pass --workspace <checkout> or --allow-workspace-mismatch to continue.`;
  }
  if (realWorkspace !== realRoot) {
    return `Workspace is not the repository root: ${workspace} (repository root ${realRoot}; expected PR head ${expected}). Point paths.workspace or --workspace at the repository root, or pass --allow-workspace-mismatch to continue.`;
  }
  if (actual !== expected) {
    return `Workspace HEAD does not match PR head: workspace ${workspace}, expected ${expected}, actual ${actual}. Check out ${expected} (for example git -C "${workspace}" checkout --detach ${expected}), pass --workspace <checkout>, or pass --allow-workspace-mismatch to continue.`;
  }
  if (dirty !== "") {
    return `Workspace has uncommitted tracked changes: ${workspace} (expected clean checkout at PR head ${expected}). Commit or stash changes, pass --workspace <checkout>, or pass --allow-workspace-mismatch to continue.`;
  }
  return undefined;
}
