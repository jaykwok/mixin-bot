/** Device and inode (Windows: volume serial and file index) as Bun reports them with `bigint: true`. */
export type Identity = { dev: bigint; ino: bigint };

export function sameIdentity(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export interface DirectoryRemoval {
  name: string;
  status: "removed" | "deferred" | "refused";
  identity?: { dev: string; ino: string };
  reason?: string;
  /** Already removed when this call began (by an earlier run or another list): it only finished the bookkeeping. */
  completedEarlier?: true;
}

/** A short-lived management capability, issued only after the isolated backend has reaped all writers. */
export class RemovalPermit {
  #valid = true;
  constructor(private readonly parent: Identity, private readonly child: Identity) {
    if (parent.dev !== child.dev) throw new Error("不同设备不能授予目录回收权限");
  }
  permits(parent: Identity, child: Identity): boolean {
    return this.#valid && this.parent.dev === parent.dev && this.parent.ino === parent.ino && this.child.dev === child.dev && this.child.ino === child.ino;
  }
  revoke() { this.#valid = false; }
}
