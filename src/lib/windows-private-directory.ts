// Shared private directories. Win32 advapi32/kernel32 FFI supplies descriptors on Windows; policy remains testable TypeScript.
import { CString, dlopen, FFIType, ptr, read, type Pointer } from "bun:ffi";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

interface AclEntry { path: string; owner: string; protected: boolean; rules: { sid: string; type: string }[] }
interface AclSnapshot { currentSid: string; entries: AclEntry[] }
const ADMIN = "S-1-5-32-544", SYSTEM = "S-1-5-18";

const TOKEN_QUERY = 0x0008;
const TOKEN_USER_CLASS = 1;
const SDDL_REVISION_1 = 1;
const SE_FILE_OBJECT = 1;
const OWNER_SECURITY_INFORMATION = 0x0000_0001;
const DACL_SECURITY_INFORMATION = 0x0000_0004;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x8000_0000;
const SE_DACL_PROTECTED = 0x1000;
const ACL_SIZE_INFORMATION = 2;
const ACCESS_ALLOWED_ACE_TYPE = 0;
const ACCESS_DENIED_ACE_TYPE = 1;
const FILE_ATTRIBUTE_DIRECTORY = 0x0010;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x0400;
const INVALID_FILE_ATTRIBUTES = 0xffff_ffff;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_ALREADY_EXISTS = 183;

function loadNative() {
  const kernel32 = dlopen("kernel32.dll", {
    GetCurrentProcess: { args: [], returns: FFIType.ptr },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
    GetLastError: { args: [], returns: FFIType.u32 },
    GetFileAttributesW: { args: [FFIType.ptr], returns: FFIType.u32 },
    CreateDirectoryW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  }).symbols;
  const advapi32 = dlopen("advapi32.dll", {
    OpenProcessToken: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    GetTokenInformation: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    ConvertSidToStringSidA: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    GetNamedSecurityInfoW: {
      args: [FFIType.ptr, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.u32,
    },
    GetSecurityDescriptorDacl: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    SetNamedSecurityInfoW: {
      args: [FFIType.ptr, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.u32,
    },
    GetSecurityDescriptorControl: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    GetAclInformation: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.i32], returns: FFIType.i32 },
    GetAce: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
  }).symbols;
  return { kernel32, advapi32 };
}

let nativeApi: ReturnType<typeof loadNative> | undefined;
const win = () => nativeApi ??= loadNative();
const utf16 = (text: string) => Buffer.from(text + "\0", "utf16le");
const toNativePath = (path: string) =>
  path.startsWith("\\\\?\\") ? path : path.startsWith("\\\\") ? `\\\\?\\UNC\\${path.slice(2)}` : `\\\\?\\${path}`;
const toDisplayPath = (nativePath: string) =>
  nativePath.startsWith("\\\\?\\UNC\\") ? `\\\\${nativePath.slice(8)}` : nativePath.startsWith("\\\\?\\") ? nativePath.slice(4) : nativePath;
const isMissingCode = (code: number) => code === ERROR_FILE_NOT_FOUND || code === ERROR_PATH_NOT_FOUND;
const readPtr = (buf: BigUint64Array | Uint8Array): Pointer | null => {
  const value = read.ptr(ptr(buf), 0);
  return value ? (value as Pointer) : null;
};

function sidToString(sidPtr: Pointer): string {
  const { kernel32, advapi32 } = win();
  const out = new BigUint64Array(1);
  if (!advapi32.ConvertSidToStringSidA(sidPtr, ptr(out))) {
    throw new Error(`ConvertSidToStringSidA failed (${kernel32.GetLastError()})`);
  }
  const strPtr = readPtr(out);
  if (!strPtr) throw new Error("ConvertSidToStringSidA returned null");
  try {
    return new CString(strPtr).toString();
  } finally {
    kernel32.LocalFree(strPtr);
  }
}

function currentUserSid(): string {
  const { kernel32, advapi32 } = win();
  const tokenOut = new BigUint64Array(1);
  if (!advapi32.OpenProcessToken(kernel32.GetCurrentProcess(), TOKEN_QUERY, ptr(tokenOut))) {
    throw new Error(`OpenProcessToken failed (${kernel32.GetLastError()})`);
  }
  const hToken = readPtr(tokenOut);
  if (!hToken) throw new Error("OpenProcessToken returned null");
  try {
    const retLen = new Uint32Array(1);
    let buf = new Uint8Array(256);
    if (!advapi32.GetTokenInformation(hToken, TOKEN_USER_CLASS, ptr(buf), buf.byteLength, ptr(retLen))) {
      const err = kernel32.GetLastError();
      if (err !== ERROR_INSUFFICIENT_BUFFER || !retLen[0]) throw new Error(`GetTokenInformation failed (${err})`);
      buf = new Uint8Array(retLen[0]);
      if (!advapi32.GetTokenInformation(hToken, TOKEN_USER_CLASS, ptr(buf), buf.byteLength, ptr(retLen))) {
        throw new Error(`GetTokenInformation failed (${kernel32.GetLastError()})`);
      }
    }
    const sidPtr = readPtr(buf);
    if (!sidPtr) throw new Error("TOKEN_USER SID pointer is null");
    return sidToString(sidPtr);
  } finally {
    kernel32.CloseHandle(hToken);
  }
}

function createProtectedDir(resolvedPath: string, nativePath: string, sid: string): void {
  const { kernel32, advapi32 } = win();
  const parent = dirname(resolvedPath);
  if (parent && parent !== resolvedPath) mkdirSync(parent, { recursive: true });
  const allowed = [...new Set([sid, ADMIN, SYSTEM])];
  const sddl = `O:${sid}D:P` + allowed.map(who => `(A;OICI;FA;;;${who})`).join("");
  const sdOut = new BigUint64Array(1);
  if (!advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(utf16(sddl)), SDDL_REVISION_1, ptr(sdOut), null)) {
    throw new Error(`ConvertStringSecurityDescriptorToSecurityDescriptorW failed (${kernel32.GetLastError()})`);
  }
  const sdPtr = readPtr(sdOut);
  if (!sdPtr) throw new Error("ConvertStringSecurityDescriptorToSecurityDescriptorW returned null");
  try {
    const sa = new ArrayBuffer(24);
    const view = new DataView(sa);
    view.setUint32(0, 24, true);
    view.setBigUint64(8, BigInt(sdPtr), true);
    view.setInt32(16, 0, true);
    if (!kernel32.CreateDirectoryW(ptr(utf16(nativePath)), ptr(new Uint8Array(sa)))) {
      const err = kernel32.GetLastError();
      if (err !== ERROR_ALREADY_EXISTS) throw new Error(`CreateDirectoryW failed (${err})`);
    }
  } finally {
    kernel32.LocalFree(sdPtr);
  }
}

function inspectSnapshot(resolvedRoot: string): AclSnapshot {
  const { kernel32, advapi32 } = win();
  const currentSid = currentUserSid();
  const nativeRoot = toNativePath(resolvedRoot);

  const rootAttrs = kernel32.GetFileAttributesW(ptr(utf16(nativeRoot)));
  if (rootAttrs === INVALID_FILE_ATTRIBUTES) {
    const err = kernel32.GetLastError();
    if (!isMissingCode(err)) throw new Error(`GetFileAttributesW failed (${err})`);
    createProtectedDir(resolvedRoot, nativeRoot, currentSid);
  }

  const entries: AclEntry[] = [];
  const pending: string[] = [nativeRoot];
  const ownerOut = new BigUint64Array(1);
  const daclOut = new BigUint64Array(1);
  const sdOut = new BigUint64Array(1);
  const control = new Uint16Array(1);
  const revision = new Uint32Array(1);
  const aclInfo = new Uint32Array(3);
  const aceOut = new BigUint64Array(1);

  for (let head = 0; head < pending.length; head++) {
    const entryPath = pending[head]!;
    const isRoot = entryPath === nativeRoot;
    const pathBuf = utf16(entryPath);
    const attrs = kernel32.GetFileAttributesW(ptr(pathBuf));
    if (attrs === INVALID_FILE_ATTRIBUTES) {
      const err = kernel32.GetLastError();
      if (!isRoot && isMissingCode(err)) continue;
      throw new Error(`GetFileAttributesW failed (${err}): ${toDisplayPath(entryPath)}`);
    }
    if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
      throw new Error("Console record is a reparse point");
    }
    const isDir = (attrs & FILE_ATTRIBUTE_DIRECTORY) !== 0;

    ownerOut[0] = 0n;
    daclOut[0] = 0n;
    sdOut[0] = 0n;
    const secErr = advapi32.GetNamedSecurityInfoW(
      ptr(pathBuf),
      SE_FILE_OBJECT,
      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
      ptr(ownerOut),
      null,
      ptr(daclOut),
      null,
      ptr(sdOut),
    );
    if (secErr !== 0) {
      if (!isRoot && isMissingCode(secErr)) continue;
      // A temp file deleted by another process can briefly report ERROR_ACCESS_DENIED (delete-pending); skip only if gone.
      if (!isRoot && secErr === ERROR_ACCESS_DENIED) {
        const recheck = kernel32.GetFileAttributesW(ptr(pathBuf));
        if (recheck === INVALID_FILE_ATTRIBUTES && isMissingCode(kernel32.GetLastError())) continue;
      }
      throw new Error(`GetNamedSecurityInfoW failed (${secErr}): ${toDisplayPath(entryPath)}`);
    }
    const sdPtr = readPtr(sdOut);
    const ownerPtr = readPtr(ownerOut);
    const daclPtr = readPtr(daclOut);
    if (!sdPtr || !ownerPtr) {
      if (sdPtr) kernel32.LocalFree(sdPtr);
      throw new Error(`Security descriptor incomplete: ${toDisplayPath(entryPath)}`);
    }

    let owner = "";
    let isProtected = false;
    const rules: { sid: string; type: string }[] = [];
    try {
      owner = sidToString(ownerPtr);
      if (!advapi32.GetSecurityDescriptorControl(sdPtr, ptr(control), ptr(revision))) {
        throw new Error(`GetSecurityDescriptorControl failed (${kernel32.GetLastError()})`);
      }
      isProtected = (control[0]! & SE_DACL_PROTECTED) !== 0;
      if (daclPtr) {
        if (!advapi32.GetAclInformation(daclPtr, ptr(aclInfo), 12, ACL_SIZE_INFORMATION)) {
          throw new Error(`GetAclInformation failed (${kernel32.GetLastError()})`);
        }
        const aceCount = aclInfo[0]!;
        for (let i = 0; i < aceCount; i++) {
          aceOut[0] = 0n;
          if (!advapi32.GetAce(daclPtr, i, ptr(aceOut))) {
            throw new Error(`GetAce failed (${kernel32.GetLastError()})`);
          }
          const acePtr = readPtr(aceOut);
          if (!acePtr) throw new Error("GetAce returned null");
          const aceType = read.u8(acePtr, 0);
          if (aceType === ACCESS_ALLOWED_ACE_TYPE || aceType === ACCESS_DENIED_ACE_TYPE) {
            const sidPtr = (Number(acePtr) + 8) as Pointer;
            rules.push({ sid: sidToString(sidPtr), type: aceType === ACCESS_ALLOWED_ACE_TYPE ? "Allow" : "Deny" });
          } else {
            rules.push({ sid: "", type: `AceType(${aceType})` });
          }
        }
      }
    } finally {
      kernel32.LocalFree(sdPtr);
    }

    entries.push({ path: toDisplayPath(entryPath), owner, protected: isProtected, rules });

    if (isDir) {
      let children: string[];
      try {
        children = readdirSync(entryPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!isRoot && (code === "ENOENT" || code === "ENOTDIR")) continue;
        throw error;
      }
      for (const name of children) pending.push(`${entryPath}\\${name}`);
    }
  }

  return { currentSid, entries };
}

/** @internal */
export function assertWindowsAcl(snapshot: AclSnapshot, root: string, recordedSid?: string): void {
  if (!snapshot || !/^S-1-/.test(snapshot.currentSid) || !Array.isArray(snapshot.entries) || !snapshot.entries.length) throw new Error("无法读取控制台权限");
  if (recordedSid !== undefined && recordedSid !== snapshot.currentSid) {
    throw new Error(`.console 的运维身份是 ${recordedSid}，当前账户是 ${snapshot.currentSid}；请换回原账户，不要混用身份`);
  }
  const allowed = new Set([snapshot.currentSid, ADMIN, SYSTEM]);
  let rootFound = false;
  for (const entry of snapshot.entries) {
    const isRoot = resolve(entry.path).toLowerCase() === resolve(root).toLowerCase();
    rootFound ||= isRoot;
    if (![snapshot.currentSid, ADMIN].includes(entry.owner)) throw new Error(`控制台文件属主不符：${entry.path}`);
    if (isRoot && !entry.protected) {
      const path = resolve(root);
      throw new Error(`${path} 的权限继承上级目录，控制台不会自己改动它。` +
        `请以当前账户运行 icacls "${path}" /inheritance:r /grant:r "*${snapshot.currentSid}:(OI)(CI)F" "*${ADMIN}:(OI)(CI)F" "*${SYSTEM}:(OI)(CI)F"` +
        ` 收紧为仅当前账户、Administrators 和 SYSTEM，再启动控制台`);
    }
    if (!Array.isArray(entry.rules) || !entry.rules.length || entry.rules.some(rule => !allowed.has(rule.sid) || rule.type !== "Allow")) {
      throw new Error(`控制台文件 DACL 含其他主体或不允许访问：${entry.path}；仅允许当前账户、Administrators、SYSTEM`);
    }
  }
  if (!rootFound) throw new Error("控制台目录的权限记录缺失");
}

/** Does not alter existing permissions. New directories start protected, before their first record is written. */
export function windowsPrivateOwner(dir: string): string {
  const resolved = resolve(dir);
  let snapshot: AclSnapshot;
  try {
    snapshot = inspectSnapshot(resolved);
  } catch (error) {
    throw new Error(`无法检查 .console 的 Windows 权限：${(error as Error).message}`, { cause: error });
  }
  let recorded: string | undefined;
  try {
    const owner = JSON.parse(readFileSync(join(resolved, "owner.json"), "utf8"));
    if (owner?.version !== 1 || typeof owner.sid !== "string") throw new Error(".console/owner.json 格式不支持");
    recorded = owner.sid;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  assertWindowsAcl(snapshot, resolved, recorded);
  return snapshot.currentSid;
}

/**
 * Replace an existing non-reparse Windows file or directory's DACL with a protected DACL granting full control only to
 * the current user, Administrators, and SYSTEM (matching Protect-ProjectSecretPath).
 */
export function protectWindowsPrivatePath(targetPath: string): void {
  const { kernel32, advapi32 } = win();
  const nativePath = toNativePath(resolve(targetPath));
  const attrs = kernel32.GetFileAttributesW(ptr(utf16(nativePath)));
  if (attrs === INVALID_FILE_ATTRIBUTES) throw new Error(`GetFileAttributesW failed (${kernel32.GetLastError()})`);
  if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) throw new Error("私有路径不能是符号链接或挂载点");
  const isDir = (attrs & FILE_ATTRIBUTE_DIRECTORY) !== 0;
  const flags = isDir ? "OICI" : "";
  const sid = currentUserSid();
  const allowed = [...new Set([sid, ADMIN, SYSTEM])];
  const sddl = `D:P` + allowed.map(who => `(A;${flags};FA;;;${who})`).join("");
  const sdOut = new BigUint64Array(1);
  if (!advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(utf16(sddl)), SDDL_REVISION_1, ptr(sdOut), null)) {
    throw new Error(`ConvertStringSecurityDescriptorToSecurityDescriptorW failed (${kernel32.GetLastError()})`);
  }
  const sdPtr = readPtr(sdOut);
  if (!sdPtr) throw new Error("ConvertStringSecurityDescriptorToSecurityDescriptorW returned null");
  try {
    const present = new Int32Array(1), defaulted = new Int32Array(1), daclOut = new BigUint64Array(1);
    if (!advapi32.GetSecurityDescriptorDacl(sdPtr, ptr(present), ptr(daclOut), ptr(defaulted)) || !present[0]) {
      throw new Error(`GetSecurityDescriptorDacl failed (${kernel32.GetLastError()})`);
    }
    const daclPtr = readPtr(daclOut);
    if (!daclPtr) throw new Error("GetSecurityDescriptorDacl returned null");
    const status = advapi32.SetNamedSecurityInfoW(
      ptr(utf16(nativePath)), SE_FILE_OBJECT, (DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION) >>> 0,
      null, null, daclPtr, null,
    );
    if (status !== 0) throw new Error(`SetNamedSecurityInfoW failed (${status})`);
  } finally {
    kernel32.LocalFree(sdPtr);
  }
}
