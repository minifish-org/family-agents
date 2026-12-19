import type { Route } from "./conversation.js";
import type { Agent, Store } from "./store.js";
import { AppError, required } from "./validation.js";

type Change = { previous: string; instruction: string };
type Proposal = Change & { version: number; event: string; confirmation: string; delivered?: number };
export type InstructionEdit = { version: number; instructions: string; proposal?: Proposal };

export function instructionText(value: unknown) {
  if (typeof value !== "string") throw new AppError(400, "Instructions must be text.");
  if (value.length > 65536) throw new AppError(400, "Instructions are too long.");
  return value;
}

function line(value: unknown, label: string, limit = 1024) {
  const text = required(value, label, limit);
  if (/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(text))
    throw new AppError(400, `${label} must be a single line of plain text.`);
  return text;
}

function editLine(current: string, { previous, instruction }: Change) {
  const lines = current.split("\n");
  const matches = lines.flatMap((value, i) => value.trim() === previous ? [i] : []);
  if (previous && matches.length !== 1)
    throw new AppError(409, "Choose exactly one existing instruction line. Use Agent Details for ambiguous edits.");
  if (instruction && lines.some((value) => value.trim() === instruction))
    throw new AppError(409, "That instruction is already saved.");
  if (previous) lines.splice(matches[0], 1, ...(instruction ? [instruction] : []));
  else if (current.endsWith("\n") || !current) lines[lines.length - 1] = instruction;
  else lines.push(instruction);
  return instructionText(lines.join("\n"));
}

// Only the immediately preceding delivered reply in this conversation can be approved.
function pendingProposal(store: Store, route: Route, root: string | undefined, event: string, version: number) {
  const { agent_id, room_id } = route;
  const row = store.db.prepare(`SELECT sent,json_extract(payload,'$.instruction_proposal') AS proposal
    FROM outbox WHERE agent_id=? AND room_id=? AND json_extract(payload,'$.thread_root_id') IS ?
    ORDER BY rowid DESC LIMIT 1`).get(agent_id, room_id, root ?? null);
  const proposal: Proposal | undefined = row?.sent && row.proposal ? JSON.parse(String(row.proposal)) : undefined;
  const previous = store.db.prepare(`SELECT event_id FROM inbox WHERE agent_id=? AND room_id=?
    AND rowid < (SELECT rowid FROM inbox WHERE agent_id=? AND event_id=?)
    AND json_extract(payload,'$.thread_root_id') IS ? ORDER BY rowid DESC LIMIT 1`)
    .get(agent_id, room_id, agent_id, event, root ?? null);
  if (!proposal?.delivered || proposal.version !== version || proposal.event !== previous?.event_id)
    throw new AppError(409, "No current instruction proposal in this conversation. Ask the owner again.");
  return proposal;
}

/** The verified message supplies the wording. A confirmation cannot supply a new edit. */
export function prepareInstructions(store: Store, agent: Agent, route: Route, root: string | undefined, event: string,
  ownerText: string | undefined, args: Record<string, unknown>): InstructionEdit {
  const { version, instructions: current } = store.checkVersion(agent.id, agent.version);
  if (ownerText === undefined && args.action !== "propose")
    throw new AppError(403, "Propose the spoken preference and ask the owner to confirm in text.");
  if (args.action === "confirm") {
    if (Object.keys(args).length !== 1) throw new AppError(400, "Confirm without any changes.");
    const proposal = pendingProposal(store, route, root, event, version);
    if (ownerText?.trim().toLowerCase() !== proposal.confirmation.toLowerCase())
      throw new AppError(403, "The owner did not confirm the proposed change.");
    return { version, instructions: editLine(current, proposal) };
  }
  const previous = args.previous === undefined ? "" : line(args.previous, "Previous instruction");
  const instruction = previous && args.instruction === "" ? "" : line(args.instruction, "Instruction");
  const instructions = editLine(current, { previous, instruction });
  if (args.action === "propose") {
    const confirmation = line(args.confirmation, "Confirmation phrase", 64);
    return { version, instructions, proposal: { version, event, previous, instruction, confirmation } };
  }
  if (args.action !== "save" || args.confirmation !== undefined)
    throw new AppError(400, "Choose save, propose or confirm.");
  if (!ownerText?.includes(instruction) || !ownerText.includes(previous))
    throw new AppError(403, "Use the owner's exact words or propose the edit for confirmation.");
  return { version, instructions };
}

/** Commit the edit or attach its proposal to the owner's reply in the same transaction. */
export function commitInstructions(store: Store, id: string, edit: InstructionEdit, reply: Record<string, unknown> | undefined) {
  store.checkVersion(id, edit.version);
  if (typeof reply?.text !== "string") throw new AppError(400, "Explain the instruction change in a reply.");
  if (edit.proposal) {
    const { previous, instruction, confirmation } = edit.proposal;
    if (![previous, instruction, confirmation].every((part) => String(reply.text).includes(part)))
      throw new AppError(400, "The reply omitted the exact change or confirmation phrase. No instructions changed.");
    reply.markdown = false;
    reply.instruction_proposal = edit.proposal;
  } else {
    store.db.prepare("UPDATE agents SET instructions=?,version=version+1 WHERE id=?").run(edit.instructions, id);
  }
}
