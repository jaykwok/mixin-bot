// The summary package of a closed push: a workbook with one row per recipient (a group
// is one row, with who replied; a push handed on names by whom and to whom), and per recipient a folder with the reply
// text and the reply attachments. Phones are masked everywhere in it: it goes to the pusher, the CCs and the console. A package
// larger than one file may be (the native limit, or the relay's when one is configured) is split into numbered
// archives; an attachment that alone does not fit goes in segments over several of them (`name.001`, `name.002`, …, with how
// to join them in the reply's text file), or for the console's single archive is listed as not packed. With nothing but
// the workbook in it (a push that asked for a confirmation or a choice, or got no reply), the chat gets the workbook itself.
import { formatSize } from "@earendil-works/pi-coding-agent";
import { access, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { safeFileName } from "../durable/attachments.ts";
import { shortTime } from "./cards.ts";
import { type Forward, memberGroup, type Push, type Recipient, type ReplyItem, shownSend } from "./store.ts";
import { writeWorkbook, type Sheet } from "./xlsx.ts";
import { ZipWriter } from "./zip.ts";

/** A held attachment as the member's records have it. */
export type HeldFile = { state: string; path?: string; error?: string; actualSize?: number };

type SummaryInput = {
  push: Push;
  recipients: readonly Recipient[];
  items: readonly ReplyItem[];
  /** The push's confirmed forwards. */
  forwards?: readonly Forward[];
  /** Held attachments by ID. */
  files: ReadonlyMap<string, HeldFile>;
  /** An empty directory the package is written to. */
  dir: string;
  /** Largest archive one send may carry. */
  partBytes: number;
  /** A package of the workbook alone is the workbook, not an archive of it. */
  bare?: boolean;
  /** An attachment larger than one archive goes in segments over several, instead of being left out. */
  split?: boolean;
  now: number;
  /** Stops the copying into the archives. */
  signal?: AbortSignal;
};

type SummaryPart = { path: string; name: string; size: number };
/** `bare`: the one part is the workbook itself. `splitFiles`: attachments that went in segments. */
export type SummaryPackage = { parts: SummaryPart[]; missingFiles: number; splitFiles: number; bare: boolean };

const SEND_LABEL: Record<Recipient["sendState"], string> = { pending: "未发出", sending: "未发出", sent: "已发出", uncertain: "可能已发出", failed: "发送失败" };

// What an entry adds to an archive besides its data and twice its name: the local header and the central record.
const ENTRY_OVERHEAD = 30 + 46;
const END_RECORD = 22;
const ZIP_MAX = 0xffff_ffff;
/** Segments one attachment may go in (their names end in .001 to .999), and up to how many the join command names one by one. */
const SEGMENTS_MAX = 999, SEGMENTS_LISTED = 6;

/**
 * Each recipient's reply among a push's items, in their order. One pass over the items, for a whole summary or detail:
 * filtering them for every recipient took recipients × items.
 */
export function replyIndex(items: readonly ReplyItem[]): (recipient: Pick<Recipient, "member">) => ReplyItem[] {
  const byMember = new Map<string, ReplyItem[]>();
  for (const item of items) {
    const own = byMember.get(item.member);
    if (own) own.push(item);
    else byMember.set(item.member, [item]);
  }
  return recipient => byMember.get(recipient.member) ?? [];
}

/** A phone as the package writes it: the first three and the last four digits. */
const maskPhone = (phone: string) => phone.length <= 7 ? (phone.length <= 2 ? phone : `${phone.slice(0, 1)}***`) : `${phone.slice(0, 3)}****${phone.slice(-4)}`;
const senderLabel = (item: Pick<ReplyItem, "sender" | "senderName">) => item.senderName || (item.sender ? maskPhone(item.sender) : null);

/** The texts of a reply; a group's name their senders (`张三：…`, or masked phone when unnamed). */
export function replyText(items: readonly ReplyItem[]): string {
  return items.filter(item => item.kind === "text" && item.text).map(item => {
    const label = senderLabel(item);
    return label ? `${label}：${item.text!}` : item.text!;
  }).join("\n\n");
}

/** Who sent a group's reply texts, in order of their first one. */
export function senders(items: readonly ReplyItem[]): string[] {
  return [...new Map(items.flatMap(item => item.sender ? [[item.sender, senderLabel(item)!] as const] : [])).values()];
}

/** Where a held attachment's file is (still held, or recorded when the hold was released), or why it is not there. */
async function located(item: ReplyItem, files: ReadonlyMap<string, HeldFile>): Promise<{ path: string; size: number } | { missing: string }> {
  const file = (item.attachment ? files.get(item.attachment) : undefined) ?? (item.path ? { state: "ready", path: item.path } : undefined);
  if (!file) return { missing: "附件记录已不存在" };
  if (file.state === "pending") return { missing: "还在下载" };
  if (file.state === "failed" || file.state === "rejected") return { missing: `下载失败：${file.error ?? "原因未知"}` };
  if (file.state !== "ready" || !file.path) return { missing: "附件已作废" };
  try { await access(file.path); return { path: file.path, size: (await stat(file.path)).size }; }
  catch { return { missing: "文件已被临时文件清理删除" }; }
}

/** `start`: the entry is `size` bytes of the file from there (a segment). */
type Entry = { name: string; size: number } & ({ path: string; start?: number } | { data: Uint8Array; deflate?: boolean; compressed?: Uint8Array });
const entrySize = (entry: Entry) => ENTRY_OVERHEAD + 2 * Buffer.byteLength(entry.name) + entry.size;
function bufferEntry(name: string, data: Uint8Array, deflate = true): Entry {
  const deflated = deflate ? deflateRawSync(data) : undefined;
  const compressed = deflated !== undefined && deflated.length < data.length ? deflated : undefined;
  return { name, data, deflate: compressed !== undefined, ...(compressed ? { compressed } : {}), size: compressed ? compressed.length : data.length };
}

/**
 * The check sheet of a push whose recipients each get their own values: every recipient with theirs, written into `dir`,
 * for the pusher to go through before confirming. Phones masked as in the summary.
 */
export async function writeCheckSheet(push: Pick<Push, "id" | "subject" | "fields">, recipients: readonly Recipient[], dir: string, now: number): Promise<SummaryPart> {
  const name = `${safeFileName(`推送核对-${push.subject}-${push.id}`)}.xlsx`, path = join(dir, name);
  await writeWorkbook(path, { name: "核对", columns: [{ title: "姓名", width: 12 }, { title: "手机号", width: 15 }, ...push.fields.map(title => ({ title, width: 24 }))],
    rows: recipients.map(recipient => [recipient.name, maskPhone(recipient.member), ...push.fields.map((_, at) => recipient.values[at] ?? null)]) }, now);
  return { path, name, size: (await stat(path)).size };
}

export async function buildSummary(input: SummaryInput): Promise<SummaryPackage> {
  const { push, recipients, items, now } = input, phone = maskPhone;
  const limit = Math.min(input.partBytes, ZIP_MAX);
  const base = safeFileName(`推送汇总-${push.subject}-${push.id}`);
  const workbookName = `${base}.xlsx`, workbook = join(input.dir, workbookName);
  const time = (at: number | null) => at === null ? null : shortTime(at, now);
  const groups = recipients.some(recipient => memberGroup(recipient.member) !== undefined);
  const forwards = input.forwards ?? [], replyOf = replyIndex(items);
  const names = new Map(recipients.map(recipient => [recipient.member, recipient.name]));
  const nameOf = (member: string) => names.get(member) ?? phone(member);
  const forwardsTo = new Map<string, string[]>(), forwardsFrom = new Map<string, string[]>();
  for (const forward of forwards) {
    forwardsTo.set(forward.to, [...forwardsTo.get(forward.to) ?? [], `由 ${nameOf(forward.from)} 转来`]);
    forwardsFrom.set(forward.from, [...forwardsFrom.get(forward.from) ?? [], forward.toName]);
  }
  /** `由 李四 转来；转给 王五`. */
  const handed = (member: string) => [...forwardsTo.get(member) ?? [], ...(forwardsFrom.has(member) ? [`转给 ${forwardsFrom.get(member)!.join("、")}`] : [])].join("；");
  const columns: Sheet["columns"] = [
    { title: groups ? "姓名或群" : "姓名", width: 12 }, { title: "手机号", width: 15 },
    ...push.fields.map(title => ({ title, width: 18 })), { title: "发送", width: 10 }, { title: groups ? "确认时间（群为首次）" : "确认时间", width: 13 },
    ...(groups ? [{ title: "群里点击次数", width: 8 }] : []),
    ...(push.mode === "options" ? [{ title: "选择", width: 14 }, { title: "选择时间", width: 13 }] : []),
    ...(push.mode === "reply" ? [{ title: "回复时间", width: 13 }, { title: "回复文字", width: 60 }, { title: "附件", width: 40 }] : []),
    ...(push.mode === "reply" && groups ? [{ title: "群里的回复人", width: 24 }] : []),
    ...(forwards.length ? [{ title: "转派", width: 24 }] : []),
  ];
  const rows: (string | number | null)[][] = [], entries: Entry[] = [];
  let missingFiles = 0, splitFiles = 0, index = 0;
  for (const recipient of recipients) {
    index++;
    const own = replyOf(recipient), group = memberGroup(recipient.member) !== undefined;
    const row: (string | number | null)[] = [recipient.name, group ? "群" : phone(recipient.member), ...push.fields.map((_, at) => recipient.values[at] ?? null),
      SEND_LABEL[shownSend(recipient).sendState], time(recipient.ackedAt)];
    if (groups) row.push(group ? recipient.clicks : null);
    if (push.mode === "options") row.push(recipient.choice === null ? null : push.options[recipient.choice] ?? null, time(recipient.choiceAt));
    if (push.mode === "reply") {
      const folder = `回复/${String(index).padStart(3, "0")}-${safeFileName(recipient.name)}${group ? "" : `-${recipient.member.slice(-4)}`}`;
      const names: string[] = [], lines: string[] = [];
      let n = 0;
      for (const item of own) {
        if (item.kind === "text") continue;
        const label = item.name ?? "附件";
        const name = `${folder}/${String(++n).padStart(2, "0")}-${safeFileName(label)}`;
        let where = await located(item, input.files);
        if ("path" in where && entrySize({ name, size: where.size, path: where.path }) + END_RECORD > limit) {
          // Too large for one archive: as few segments as fit one each, of equal size (the first may share an archive with
          // what comes before it), to be joined again after unpacking.
          const room = limit - END_RECORD - ENTRY_OVERHEAD - 2 * Buffer.byteLength(`${name}.000`);
          const count = room > 0 ? Math.ceil(where.size / room) : Infinity, each = Math.ceil(where.size / count);
          if (input.split && count <= SEGMENTS_MAX) {
            const file = name.slice(folder.length + 1), segments = Array.from({ length: count }, (_, at) => `${file}.${String(at + 1).padStart(3, "0")}`);
            for (const [at, segment] of segments.entries()) {
              entries.push({ name: `${folder}/${segment}`, path: where.path, size: Math.min(each, where.size - at * each), start: at * each });
            }
            splitFiles++;
            names.push(`${label}（${formatSize(where.size)}，分成 ${count} 段）`);
            lines.push(`- ${label}：${formatSize(where.size)}，超过单个文件的发送上限，分成 ${count} 段（${segments[0]} 到 ${segments.at(-1)}），分在几个压缩包里。`,
              `  合并：把全部压缩包解压到同一个文件夹，在这个文件夹里用 7-Zip 打开 ${segments[0]} 再解压。`
              + (count <= SEGMENTS_LISTED ? `也可以在命令提示符里执行：copy /b ${segments.map(segment => `"${segment}"`).join("+")} "${file}"` : "")
              + `（Linux：cat "${file}".??? > "${file}"）`);
            continue;
          }
          where = { missing: `${formatSize(where.size)}，超过单个文件的发送上限` };
        }
        if ("missing" in where) {
          missingFiles++;
          names.push(`${label}（未打包：${where.missing}）`);
          lines.push(`- ${label}：未打包，${where.missing}`);
          continue;
        }
        entries.push({ name, size: where.size, path: where.path });
        names.push(label);
        lines.push(`- ${label}：${name.slice(folder.length + 1)}`);
      }
      const text = replyText(own);
      row.push(time(recipient.repliedAt), text || null, names.join("\n") || null);
      if (groups) row.push(group ? senders(own).join("、") || null : null);
      if (own.length) {
        const data = new TextEncoder().encode([`${group ? `群「${recipient.name}」` : `${recipient.name}（${phone(recipient.member)}）`}的回复，${time(recipient.repliedAt)}`,
          "", text || "（没有文字）", ...(lines.length ? ["", "附件：", ...lines] : [])].join("\n") + "\n");
        entries.push(bufferEntry(`${folder}/回复.txt`, data, true));
      }
    }
    if (forwards.length) row.push(handed(recipient.member) || null);
    rows.push(row);
  }
  await writeWorkbook(workbook, { name: "汇总", columns, rows }, now);
  const sheet = { name: workbookName, size: (await stat(workbook)).size, path: workbook };
  if (input.bare && !entries.length) {
    input.signal?.throwIfAborted();
    if (sheet.size > limit) throw new Error(`汇总表（${formatSize(sheet.size)}）超过单个文件的发送上限 ${formatSize(limit)}`);
    return { parts: [sheet], missingFiles, splitFiles, bare: true };
  }
  entries.unshift(bufferEntry(workbookName, await readFile(workbook), false));

  // Entries in order; a new archive starts when the next entry would not fit.
  const paths: string[] = [];
  let zip: ZipWriter | undefined, used = 0;
  try {
    for (const entry of entries) {
      input.signal?.throwIfAborted();
      const need = entrySize(entry);
      if (need + END_RECORD > limit) {
        throw new Error(entry.name === workbookName
          ? `汇总表（${formatSize(sheet.size)}）打包后超过单个文件的发送上限 ${formatSize(limit)}`
          : `汇总包条目「${entry.name}」超过单个文件的发送上限 ${formatSize(limit)}`);
      }
      if (zip && used + need + END_RECORD > limit) { await zip.close(); zip = undefined; }
      if (!zip) {
        const path = join(input.dir, `part-${paths.length + 1}.zip`);
        zip = await ZipWriter.create(path, now);
        paths.push(path);
        used = 0;
      }
      if ("data" in entry) await zip.addBuffer(entry.name, entry.data, { deflate: entry.deflate, compressed: entry.compressed });
      else await zip.addFile(entry.name, entry.path, input.signal, entry.start === undefined ? undefined : { start: entry.start, length: entry.size });
      used += need;
    }
    await zip!.close();
  } catch (error) { await zip?.abort(); throw error; }
  const parts = await Promise.all(paths.map(async (path, at) => ({ path, size: (await stat(path)).size,
    name: paths.length === 1 ? `${base}.zip` : `${base}-${at + 1}of${paths.length}.zip` })));
  return { parts, missingFiles, splitFiles, bare: false };
}
