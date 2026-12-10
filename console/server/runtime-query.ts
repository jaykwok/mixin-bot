import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { capture } from "./query.ts";
import { SOURCE_DIR } from "../../ops/core/platform.ts";
import { ownsDataMount } from "../../ops/core/deployment-data.ts";
import { asOperator, checkoutOwner, type Operator } from "./host-operator.ts";
import { undeployed } from "./recovery.ts";

/** Where the helpers run: the platform, whether the checkout is deployed yet, and the checkout's owner. */
export interface QueryHost {
  platform: NodeJS.Platform;
  undeployed(project: string): boolean;
  operator(project: string): Promise<Operator | null>;
}
export const localHost: QueryHost = {
  platform: process.platform,
  undeployed,
  operator: project => checkoutOwner(project),
};

type RuntimeHelperEntry = "configuration-check" | "directory-query" | "provider-auth";

interface RuntimeCommand {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  containerName?: string;
}

/**
 * Resolve how one allowlisted runtime helper runs on this host. Never accepts a browser-supplied entry.
 * On deployed Linux hosts, `/app/data` stays read-only; `writablePiDir` overlays only `data/runtime/pi` read-write
 * (verified to exist as a real directory so Docker never creates a root-owned path).
 */
export async function runtimeCommand(
  project: string,
  entry: RuntimeHelperEntry,
  action: string,
  signal?: AbortSignal,
  query = capture,
  host = localHost,
  options: { writablePiDir?: boolean } = {},
): Promise<RuntimeCommand> {
  const command = process.execPath, argv = [join(SOURCE_DIR, `ops/config/${entry}.ts`), action, project];
  if (host.platform !== "win32" && host.undeployed(project)) {
    // Not deployed yet: the host's Bun and the checkout's dependencies, as the checkout's owner. On Linux the owner cannot
    // enter root's private .console, so it runs the checkout's own copy, which the code fence keeps equal to the frozen one.
    const operator = await host.operator(project);
    const helper = operator ? [join(project, `ops/config/${entry}.ts`), action, project] : argv;
    return asOperator(operator, [process.execPath, "--no-env-file", ...helper]);
  }
  if (host.platform !== "win32") {
    const inspected = await query("docker", ["container", "inspect", "mixin-bot"], { signal });
    if (inspected.code !== 0 || inspected.timedOut) throw new Error("请先完成部署；查询需要已部署的机器人镜像");
    const containers = JSON.parse(inspected.stdout), container = containers[0];
    if (containers.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(container?.Image) || !/^\d+(?::\d+)?$/.test(container?.Config?.User)
      || !ownsDataMount(project, container.Mounts)) throw new Error("机器人镜像或运行身份不属于此部署，未开始查询");
    const piDir = join(project, "data/runtime/pi");
    let containerName: string | undefined;
    if (options.writablePiDir) {
      for (const rel of ["data", "data/runtime", "data/runtime/pi"]) {
        const current = join(project, rel);
        let stat;
        try { stat = lstatSync(current); } catch { throw new Error(`缺少 ${rel} 目录，无法写入官方凭据存储`); }
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${rel} 不是普通目录，拒绝写入凭据`);
      }
      containerName = `mixin-bot-auth-${randomUUID().slice(0, 12)}`;
    }
    return {
      command: "docker",
      args: [
        "run", "--rm", "-i", ...(containerName ? ["--init", "--name", containerName] : []), "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777,size=64m", "--user", container.Config.User,
        "-e", "HOME=/app/data/runtime/home", "-v", `${join(project, "data")}:/app/data:ro`,
        ...(options.writablePiDir ? ["-v", `${piDir}:/app/data/runtime/pi:rw`] : []),
        "-v", `${join(SOURCE_DIR, "ops")}:/app/ops:ro`, "-v", `${join(SOURCE_DIR, "src")}:/app/src:ro`,
        ...["pyproject.toml", "uv.lock", ".python-version"].flatMap(name => ["--mount", `type=bind,source=${join(SOURCE_DIR, name)},target=/app/${name},readonly`]),
        container.Image, "bun", "run", `ops/config/${entry}.ts`, action, "/app",
      ],
      ...(containerName ? { containerName } : {}),
    };
  }
  return { command, args: argv };
}

/** Only these read-only runtime helpers may run with deployed dependencies. Never takes a browser-supplied entry. */
export async function runtimeQuery(project: string, entry: "configuration-check" | "directory-query", action: string,
  input: unknown, signal?: AbortSignal, query = capture, host = localHost) {
  const target = await runtimeCommand(project, entry, action, signal, query, host);
  return query(target.command, target.args, {
    input: input === undefined ? undefined : JSON.stringify(input),
    signal,
    timeout: 90_000,
    ...(target.env ? { env: target.env } : {}),
  });
}
