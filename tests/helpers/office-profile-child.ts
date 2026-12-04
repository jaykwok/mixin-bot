import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createOfficeProfile } from "../../src/agent/office-profiles.ts";
import { runProcess } from "../../src/core/process.ts";
const [temp, mode, path] = process.argv.slice(2);
const publish = async (file: string, data: unknown) => { await writeFile(file + ".tmp", JSON.stringify(data)); await rename(file + ".tmp", file); };
if (mode === "descendant") {
  await publish(join(temp!, "descendant.json"), { pid: process.pid, path });
  setInterval(() => {}, 1000);
} else {
  const profile = await createOfficeProfile(temp!);
  await publish(join(temp!, "ready.json"), { pid: process.pid, path: profile.path });
  await runProcess({ command: process.execPath, args: [import.meta.path, temp!, "descendant", profile.path], cwd: temp!, timeoutMs: 120_000 });
  await profile.close();
}
