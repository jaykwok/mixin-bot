// `mixin.send`: send_image and send_file for the Durable engine (src/agent/send-tools.ts), run for the calling member
// like every member tool: the identity decides the member, and the member's places decide which files may be sent.
//
// Model-only (`callers: ["model"]`): codemode never lets a script call them (a message cannot be taken back); the model
// calls them one by one. Replay unsafe: an interrupted send is never repeated on recovery.
//
// Every send goes to the reply context of the invocation's own request (its run record), never to a later message of
// the member. Relay link notes and file send states are written to that run record in the invocation's commits.
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { NATIVE_FILE_MAX_BYTES } from "../core/config.ts";
import { relayMaxBytes, type RelayConfig } from "../integrations/relay.ts";
import type { SendOutcome } from "../integrations/open-platform/messages.ts";
import { resolveSource, sendTools, SendNotConfirmed, type SendChannel, type SendContext } from "../agent/send-tools.ts";
import { type BaseToolsOptions, type Member, type MemberCall, memberTool } from "./tools.ts";
import { fileDelivery } from "./file-delivery.ts";
import { activeRequest, registerDeliverableForMember } from "./closeout.ts";
import { type Outbound, sendFileMessage, sendImageMessage } from "./outbound.ts";
import { memberRecords, recordsOf, type ReplyContext } from "./records.ts";
import { deliverableNamed, fileDigest, slotVersions } from "../agent/deliverables.ts";

export interface SendToolsOptions extends Pick<BaseToolsOptions, "layout" | "scope" | "venvDir"> {
  /** The large-file relay, or null when none is configured. Fixed per registry: it also shapes send_file's description. */
  relay: RelayConfig | null;
  outbound: Outbound;
}

function confirmed(outcome: SendOutcome, what: string): void {
  if (outcome.status === "sent") return;
  if (outcome.status === "uncertain") {
    throw new SendNotConfirmed(`${what}发送结果不确定（${outcome.reason}），可能已经送达；不要自动重发，请在回复中说明。`, true);
  }
  throw new SendNotConfirmed(`${what}发送失败：${outcome.reason}`, false);
}

export function sendChannel(outbound: Outbound, reply: ReplyContext): SendChannel {
  return {
    async file(file, signal, dispatched) {
      confirmed(await sendFileMessage(outbound, reply, file, signal, dispatched), "文件");
    },
    async image(image, signal, dispatched) {
      confirmed(await sendImageMessage(outbound, reply, image, signal, dispatched), "图片");
    },
  };
}

/** The calling member's sending context: its running request's reply target and run record. */
async function sendContext(options: SendToolsOptions, member: Member, call: MemberCall): Promise<SendContext> {
  const item = await activeRequest(call.api, call.context);
  if (!item) throw new Error("没有正在执行的任务，不能发送");
  const active = { requestId: item.requestId, phone: item.phone };
  const maxBytes = options.relay ? relayMaxBytes(options.relay) : NATIVE_FILE_MAX_BYTES;
  const extraRoots = member.places.artifactsDir ? [member.places.artifactsDir] : [];
  const missingDeliverable = (record: Awaited<ReturnType<typeof memberRecords>>["requests"][string] | undefined, name: string): never => {
    const names = record ? slotVersions(record).map(each => `“${each[0]!.slot}”`) : [];
    throw new Error(`没有名为“${name}”的可发送交付物；${names.length ? `已登记：${names.join("、")}` : "本任务还没有登记或自动保存的交付物"}。没有登记的文件用 source 填路径`);
  };
  return {
    channel: sendChannel(options.outbound, item.record.reply),
    workspaceDir: member.places.workspaceDir,
    tempDir: member.places.tempDir,
    extraRoots,
    fileDelivery: fileDelivery(member, call, active, maxBytes),
    // From the record as it is now, not as it was when the context was built: a registration earlier in this turn counts.
    deliverable: async name => {
      const record = (await memberRecords(call.api, active.phone, call.context)).requests[active.requestId];
      const versions = record && deliverableNamed(record, name);
      if (versions) return { path: versions[0]!.path, name: versions[0]!.name };
      return missingDeliverable(record, name);
    },
    registerChecked: async ({ source, deliverable, checked, unchecked, issues }) => {
      const one = "source 和 deliverable 填其中一个：登记过的交付物填 deliverable（登记名称），其他文件填 source（路径或 URL）";
      const record = (await memberRecords(call.api, active.phone, call.context)).requests[active.requestId];
      let targetPath: string;
      let targetSlot: string | undefined;
      let preferredName: string | undefined;
      if (deliverable) {
        const versions = record && deliverableNamed(record, deliverable);
        if (!versions) return missingDeliverable(record, deliverable);
        const best = versions[0]!;
        if (source) {
          const sameByName = deliverableNamed(record, source);
          const sameByDigest = await resolveSource(source, member.places.workspaceDir, member.places.tempDir, call.signal, extraRoots)
            .then(res => res.kind === "local" ? fileDigest(res.path, call.signal, maxBytes).then(d => d === best.sha256, () => false) : false, () => false);
          if (sameByName?.[0]?.path !== best.path && !sameByDigest) throw new Error(one);
        }
        targetPath = best.path;
        targetSlot = best.slot;
        preferredName = best.name;
      } else {
        if (!source) throw new Error(one);
        targetPath = source;
      }
      const { record: saved } = await registerDeliverableForMember({
        path: targetPath,
        ...(targetSlot ? { slot: targetSlot } : {}),
        ...(preferredName ? { preferredName } : {}),
        status: "checked",
        checked,
        unchecked,
        issues,
      }, member, call, maxBytes, { requireComplete: true });
      return { path: saved.path, name: saved.name };
    },
    notes: {
      add: note => call.api.commit(async tx => {
        const record = (await recordsOf(tx, active.phone)).requests[active.requestId];
        if (!record) throw new Error("任务记录不存在，不能保存外链");
        if (!record.notes.some(saved => saved.original === note.original && saved.reference.url === note.reference.url
          && saved.reference.backend === note.reference.backend)) record.notes.push(structuredClone(note));
      }, call.context),
    },
  };
}

/** The two send tools; `mixin.send` declares them to the model (./registry.ts). */
export function sendMemberTools(options: SendToolsOptions): ToolRegistration[] {
  return sendTools(options.relay, (member, call) => sendContext(options, member, call)).map((spec) => memberTool(spec, options));
}
