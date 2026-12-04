import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

export const DOCUMENT_TOOLCHAIN_MARKER = ".mixin-doc-toolchain";

/** Shared by image construction, runtime readiness checks and native provisioning. */
export function documentPackages(contents: string): string[] {
  const parsed = Bun.TOML.parse(contents) as { project?: { dependencies?: unknown } };
  const dependencies = parsed.project?.dependencies;
  if (!Array.isArray(dependencies) || !dependencies.length ||
      !dependencies.every(value => typeof value === "string" && /^[a-z0-9-]+==[a-z0-9.]+$/i.test(value))) {
    throw new Error("文档项目必须声明精确版本的直接依赖");
  }
  return dependencies as string[];
}

/** @internal */
export function normalizedUvLockHash(lockContent: string | Buffer): string {
  const normalized = (typeof lockContent === "string" ? lockContent : lockContent.toString("utf8"))
    .replace(/\r\n?/g, "\n")
    .replace(/^(\[\[package\]\]\nname = "mixin-bot-documents"\n)version = "[^"\n]*"\n/gm, "$1");
  return createHash("sha256").update(normalized).digest("hex");
}

export async function readNormalizedUvLockHash(lockPath: string): Promise<string> {
  return normalizedUvLockHash(await readFile(lockPath));
}

/** @internal */
export function documentMarker(packages: readonly string[], lock?: string | Buffer, python = "3.14"): string {
  return [...packages].sort().join("\n") + (lock === undefined ? "" :
    "\n# lock-sha256=" + normalizedUvLockHash(lock)) + "\n# python=" + python.trim();
}

export async function expectedToolchainMarker(projectDir: string, packages?: readonly string[]): Promise<string> {
  const [resolvedPackages, lock, python] = await Promise.all([
    packages ? Promise.resolve(packages) : readFile(join(projectDir, "pyproject.toml"), "utf8").then(documentPackages),
    readFile(join(projectDir, "uv.lock"), "utf8"),
    readFile(join(projectDir, ".python-version"), "utf8"),
  ]);
  return documentMarker(resolvedPackages, lock, python);
}

if (import.meta.main) {
  const [project, environment, ...extra] = process.argv.slice(2);
  if (!project || !environment || extra.length) {
    throw new Error("Usage: bun document-manifest.ts <Python project directory> <venv directory>");
  }
  await writeFile(join(environment, DOCUMENT_TOOLCHAIN_MARKER), await expectedToolchainMarker(project), "utf8");
}
