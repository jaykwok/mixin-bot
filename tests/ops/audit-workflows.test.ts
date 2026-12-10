import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempFixture } from "../helpers/temp.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));

describe("deployment health requires a ready matching instance, including UUID with reused PID", () => {
  const identity = { service: "mixin-bot", version: 1, instanceId: crypto.randomUUID(), pid: 42, startedAt: Date.now() };
  let fixture: Awaited<ReturnType<typeof tempFixture>>, server: ReturnType<typeof Bun.serve>, port = 0, instance = "";
  let status = 200;
  let body: unknown = { ...identity, status: "ready" };
  beforeAll(async () => {
    fixture = await tempFixture("health-protocol-");
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(body, { status }) });
    port = server.port!;
    await mkdir(join(fixture.root, "data/state"), { recursive: true });
    instance = join(fixture.root, "data/state/instance.json");
  });
  afterAll(async () => { await server?.stop(true); await fixture?.cleanup(); });

  test.each(["ready", "verification", "stopping", "wrong-service", "wrong-instance", "wrong-pid", "wrong-port", "503"])("%s", async variant => {
    body = { ...identity, status: variant === "stopping" ? "stopping" : "ready",
      ...(variant === "verification" && { verificationOnly: true }),
      ...(variant === "wrong-service" && { service: "other" }),
      ...(variant === "wrong-instance" && { instanceId: crypto.randomUUID() }),
      ...(variant === "wrong-pid" && { pid: 43 }) };
    status = variant === "503" ? 503 : 200;
    await writeFile(instance, JSON.stringify({ ...identity, port: variant === "wrong-port" ? port + 1 : port }));
    const child = Bun.spawn([process.execPath, join(project, "ops/tools/health-check.ts")], {
      cwd: fixture.root, env: { ...process.env, BOT_PORT: String(port) }, stdout: "pipe", stderr: "pipe", windowsHide: true,
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, variant + out + err).toBe(variant === "ready" ? 0 : variant === "verification" ? 3 : 1);
  }, 30000);
});

