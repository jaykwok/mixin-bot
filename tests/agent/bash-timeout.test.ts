import { archiveFixture as rm, testTempDir as tmpdir } from "../helpers/temp.ts";
// Pi 的 bash 工具默认不限时，挂死的命令会永久占住一轮 prompt：用户只收到「正在思考」，
// 之后的消息全部退化成 steer，会话槽位也不再释放。这里验证适配层注入的默认上限确实生效。
import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { BASH_DEFAULT_TIMEOUT } from "../../src/core/config.ts";
import { groupScope } from "../../src/core/layout.ts";
import { createMemberEnv } from "../../src/durable/member-env.ts";

describe("bash default timeout", () => {
  test("a command with no declared timeout is stopped instead of hanging the turn", async () => {
    expect(BASH_DEFAULT_TIMEOUT).toBeGreaterThanOrEqual(10);
    expect(BASH_DEFAULT_TIMEOUT).toBeLessThanOrEqual(3600);
    const root = await mkdtemp(join(tmpdir(), "mixin-bot-bash-timeout-"));
    const workspace = join(root, "workspace");
    const userTemp = join(root, "user-tmp");
    await Promise.all([mkdir(workspace), mkdir(userTemp)]);
    try {
      const defaultTimeout = 1;
      const env = await createMemberEnv({ workspaceDir: workspace, tempDir: userTemp,
        phone: "+8613800000000", scope: groupScope("group-a"), venvDir: join(root, "venv"),
        materialsIndexPath: join(root, "index/materials.md"), bashDefaultTimeout: defaultTimeout });
      for (const seconds of [undefined, 1]) {
        const start = Date.now();
        const result = await env.exec("sleep 60", { timeout: seconds }, BACKGROUND_CONTEXT);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.code).toBe("timeout");
          expect(result.error.message).toContain(`Command timed out after ${seconds ?? defaultTimeout} seconds`);
        }
        expect(Date.now() - start).toBeLessThan((seconds ?? defaultTimeout) * 1000 + 7000);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
