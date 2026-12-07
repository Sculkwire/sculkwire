/** Blobless sparse git checkouts: only the requested paths' blobs are downloaded. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { installDir, runOk } from "./net.ts";

export interface SparseCloneOptions {
  url: string;
  /** Branch or tag to clone. */
  ref: string;
  /** Non-cone sparse-checkout patterns (gitignore syntax). */
  patterns: string[];
  /** Full history (needed for `git log`); default is depth 1. */
  history?: boolean;
}

/** Clone into a temp sibling and move it into `target` atomically. Returns the checked-out commit and whether our clone won the install race. */
export async function sparseClone(target: string, opts: SparseCloneOptions): Promise<{ commit: string; installed: boolean }> {
  const parent = dirname(target);
  await mkdir(parent, { recursive: true });
  const tmp = await mkdtemp(join(parent, `.${basename(target)}-`));
  try {
    // core.autocrlf=false: the checkout has the upstream bytes on every OS (Git for Windows defaults to CRLF).
    const args = ["clone", "--quiet", "--filter=blob:none", "--no-checkout", "--config", "core.autocrlf=false", "--branch", opts.ref];
    if (!opts.history) args.push("--depth", "1");
    await runOk("git", [...args, opts.url, tmp]);
    await setSparse(tmp, opts.patterns);
    await runOk("git", ["checkout", "--quiet"], tmp);
    const commit = (await runOk("git", ["rev-parse", "HEAD"], tmp)).stdout.trim();
    const installed = await installDir(tmp, target);
    return { commit, installed };
  } catch (err) {
    await rm(tmp, { recursive: true, force: true });
    throw err;
  }
}

export async function setSparse(dir: string, patterns: string[]): Promise<void> {
  await runOk("git", ["sparse-checkout", "set", "--no-cone", ...patterns], dir);
}

/** Fetch `ref` (and history) and check out `commit` (default: the fetched tip). Returns the commit. */
export async function fetchAndCheckout(dir: string, ref: string, commit?: string): Promise<string> {
  await runOk("git", ["fetch", "--quiet", "--filter=blob:none", "origin", ref], dir);
  const target = commit ?? (await runOk("git", ["rev-parse", "FETCH_HEAD"], dir)).stdout.trim();
  await runOk("git", ["checkout", "--quiet", "--detach", target], dir);
  return target;
}

export async function headCommit(dir: string): Promise<string | undefined> {
  try {
    return (await runOk("git", ["rev-parse", "HEAD"], dir)).stdout.trim();
  } catch {
    return undefined;
  }
}
