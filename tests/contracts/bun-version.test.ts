import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("pinned Bun version stays aligned across manifests and entry scripts", () => {
  const pkg = JSON.parse(read("package.json")) as { engines: { bun: string }; devDependencies: Record<string, string> };
  const version = pkg.engines.bun.replace(/^>=/, "");
  const [major, minor, patch] = version.split(".");

  test.each([
    ["package.json @types/bun", () => pkg.devDependencies["@types/bun"], version],
    ["Dockerfile", () => read("Dockerfile"), `FROM oven/bun:${version}-debian`],
    [".github/workflows/check.yml", () => read(".github/workflows/check.yml"), `bun-version: ${version}`],
    ["scripts/lib/ops-runtime.sh download", () => read("scripts/lib/ops-runtime.sh"), `bun-v${version}/`],
    ["scripts/lib/ops-runtime.sh min version", () => read("scripts/lib/ops-runtime.sh"), `BASH_REMATCH[1] > ${major} || (BASH_REMATCH[1] == ${major} && (BASH_REMATCH[2] > ${minor} || (BASH_REMATCH[2] == ${minor} && BASH_REMATCH[3] >= ${patch})))`],
    ["ops/core/windows-entry.ts min tuple", () => read("ops/core/windows-entry.ts"), `versionAtLeast(text, [${major}, ${minor}, ${patch}])`],
    ["scripts/lib/deployment.ps1", () => read("scripts/lib/deployment.ps1"), `[Version]'${version}'`],
    ["scripts/ops.ps1", () => read("scripts/ops.ps1"), `[version]"${version}"`],
    ["scripts/upgrade.ps1", () => read("scripts/upgrade.ps1"), `[Version]'${version}'`],
  ])("%s matches %s", (_label, actual, expected) => {
    expect(actual()).toContain(expected);
  });
});
