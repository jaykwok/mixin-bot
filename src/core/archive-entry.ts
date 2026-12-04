import { lstat, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { type Identity, sameIdentity } from "./reclamation.ts";

/**
 * Offline same-device, no-replace rename (run under `withMaintenance` while the service and supervised children are
 * stopped and `service.lock` is held). Never copies, recursively removes or follows the selected entry.
 */
export async function archiveEntry(source: string, destination: string, expected: Identity): Promise<void> {
  if (resolve(source) !== source || resolve(destination) !== destination) throw new Error("归档需要绝对路径");
  const fromDir = await lstat(dirname(source), { bigint: true });
  if (fromDir.isSymbolicLink() || !fromDir.isDirectory()) throw Object.assign(new Error("归档源父目录不是普通目录"), { code: "ENOTDIR" });
  const toDir = await lstat(dirname(destination), { bigint: true });
  if (toDir.isSymbolicLink() || !toDir.isDirectory()) throw Object.assign(new Error("归档目标父目录不是普通目录"), { code: "ENOTDIR" });
  const entry = await lstat(source, { bigint: true });
  if (!sameIdentity(entry, expected)) throw new Error("归档源实体已变化");
  if (toDir.dev !== expected.dev) throw new Error("归档目标不在同一文件系统；请指定同盘的 backup/rm，拒绝退化为复制后删除");
  const exists = await lstat(destination).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (exists) throw Object.assign(new Error("原子归档失败：目标已存在"), { code: "EEXIST" });
  try {
    await rename(source, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw Object.assign(new Error(`原子归档失败，${code ?? String(error)}`, { cause: error }),
      { code: ["ENOENT", "EEXIST", "EXDEV"].includes(code ?? "") ? code : "EIO" });
  }
  const moved = await lstat(destination, { bigint: true });
  if (!sameIdentity(moved, expected)) {
    throw new Error("归档时源实体被换入；内容保留在清单中的目标，未删除或结算，请核对清单");
  }
}
