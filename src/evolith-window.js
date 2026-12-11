import { randomUUID } from "node:crypto";
import { sessionEvents } from "./session-events.js";
const memoryId = "dsh-interval-memory:";
const pruneId = "dsh-window-pruned:";
function ownership(session) {
  // Sets preserve every covered round through nested summaries. -1 protects
  // system instructions, 0 denotes our prune marker, and null is unknown.
  const owners = new Map(), seen = new Set(), surface = [];
  let turn = null;
  for (const event of sessionEvents(session)) {
    if (event.type === "turn/start") turn = event.data.turn;
    const message = session.deriveEventMessage(event);
    if (message == null) { seen.add(event.seq); continue; }
    const replacement = event.surfaceOp?.op === "replace";
    const start = replacement ? surface.indexOf(event.surfaceOp.startSeq) : -1;
    const end = replacement ? surface.indexOf(event.surfaceOp.endSeq) : -1;
    if (["system", "developer"].includes(message.role)) {
      owners.set(event.seq, new Set([-1]));
    } else if (message.id?.startsWith(pruneId)) {
      owners.set(event.seq, new Set([0]));
    } else if (replacement) {
      const parents = new Set();
      const include = seq => {
        const covered = owners.get(seq);
        if (covered) for (const value of covered) parents.add(value);
        else if (!seen.has(seq)) parents.add(null);
        // Compaction start/summary metadata also appears in sourceEventSeqs.
      };
      // The replaced surface is authoritative even when source metadata omits
      // a message. Source links may additionally refer to shadowed ancestors.
      if (start >= 0 && end >= start) surface.slice(start, end + 1).forEach(include);
      else parents.add(null);
      for (const value of event.sourceEventSeqs ?? []) {
        const from = Array.isArray(value) ? value[0] : value;
        const to = Array.isArray(value) ? value[1] : value;
        if ((Array.isArray(value) && value.length !== 2) ||
            !Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
            from < 0 || to < from || to >= event.seq) {
          parents.add(null);
          continue;
        }
        for (let seq = from; seq <= to; seq++) include(seq);
      }
      owners.set(event.seq, parents.size ? parents : new Set([null]));
    } else {
      owners.set(event.seq, new Set([Number.isSafeInteger(turn) && turn > 0 ? turn : null]));
    }
    seen.add(event.seq);
    if (replacement && start >= 0 && end >= start) surface.splice(start, end - start + 1, event.seq);
    else if (event.surfaceOp === "append") surface.push(event.seq);
  }
  return owners;
}
function replacePrefix(session, meter, state) {
  const owners = ownership(session);
  const nodes = session.surface.nodes;
  const cutoff = state.evicted_through;
  const blocks = [];
  let block = [], retainedStarted = false;
  const flush = () => { if (block.length) { blocks.push(block); block = []; } };
  for (const seq of nodes) {
    const owner = owners.get(seq);
    // DSH may append a new system prompt when Evolith is enabled mid-session.
    // Preserve it in place and prune expired conversational blocks on each side.
    if (owner?.size === 1 && owner.has(-1)) { flush(); continue; }
    // A summary that still covers a retained round pins the remaining prefix.
    // Unknown provenance also stays visible instead of disabling retrieval.
    const expired = owner?.size && [...owner].every(t => Number.isSafeInteger(t) && t >= 0 && t <= cutoff);
    if (!retainedStarted && expired) {
      block.push(seq);
    } else { flush(); retainedStarted = true; }
  }
  flush();
  const message = {
    id: pruneId + randomUUID(),
    role: "user",
    source: { kind: "user" },
    content: [{ type: "text", text: "Original conversation messages through round " + cutoff + " that are safe to remove have left the retained conversation window. Summaries covering retained rounds may remain." }]
  };
  const prices = new Map(meter.measure(session).nodes.map((n) => [n.seq, n.heuristicTokens]));
  const plan=blocks.map(prefix=>{
    const shadowedTokenCount=prefix.reduce((n,seq)=>n+prices.get(seq),0);
    if(!Number.isFinite(shadowedTokenCount))throw new Error("Missing native token price");
    return {prefix,shadowedTokenCount};
  });
  for (const {prefix,shadowedTokenCount} of plan) {
    const shadowedRange = { start: prefix[0], end: prefix.at(-1) };
    session.append("compaction/prune", { shadowedRange, shadowedSeqs: [...prefix], shadowedTokenCount, reason: "token-saving-window" });
    session.append("user/message", { ...message, id: pruneId + randomUUID() }, {
      surfaceOp: { op: "replace", startSeq: shadowedRange.start, endSeq: shadowedRange.end },
      sourceEventSeqs: prefix
    });
  }
  const removed = new Set(blocks.flat());
  return { evicted_through: Math.max(0, cutoff), retained_turns: [...new Set(nodes.filter(seq => !removed.has(seq)).flatMap(seq => [...(owners.get(seq) ?? [])].filter(t => Number.isSafeInteger(t) && t > 0)))].sort((a, b) => a - b) };
}
function compactableGroups(session) {
  const owners = ownership(session);
  const groups = [];
  let previous;
  for (const seq of session.surface.nodes) {
    const owner = owners.get(seq);
    const message = session.deriveEventMessage(session.eventAt(seq));
    const turn = owner?.size === 1 ? [...owner][0] : null;
    if (!Number.isSafeInteger(turn) || turn <= 0 || message?.id?.startsWith(memoryId)) {
      previous = undefined;
      continue;
    }
    if (previous?.turn !== turn) { previous = { turn, nodes: [] }; groups.push(previous); }
    previous.nodes.push(seq);
  }
  return groups;
}
function balancedPrefix(session, nodes) {
  let pending = 0;
  const cuts = [];
  for (let i = 0; i < nodes.length; i++) {
    const event = session.eventAt(nodes[i]);
    const content = session.deriveEventMessage(event)?.content ?? [];
    pending += content.filter((b) => b.type === "tool-call").length;
    pending -= content.filter((b) => b.type === "tool-result").length;
    if (pending < 0) throw new Error("Orphan native tool result");
    if (pending === 0 && i > 0) cuts.push(i + 1);
  }
  const cut = cuts.filter((n) => n < nodes.length).at(-1);
  return cut ? nodes.slice(0, cut) : [];
}
function constrainCompaction(engine, consent, onFallback = () => {}) {
  if (typeof engine?.compactRegion !== "function") return () => {
  };
  const original = engine.compactRegion;
  async function bounded(start, end, agent, signal) {
    let targetStart = start, targetEnd = end;
    try {
      if (await consent.enabled(String(agent.session.id), agent.session)) {
        const session = agent.session, nodes = session.surface.nodes;
        const requested = new Set(nodes.slice(nodes.indexOf(start), nodes.indexOf(end) + 1));
        const regions = compactableGroups(session).map((g) => balancedPrefix(session, g.nodes.filter((seq) => requested.has(seq)))).filter((group) => group.length >= 2).sort((a, b) => b.length - a.length);
        if (!regions.length) throw new Error("Evolith 无可安全压缩的局部区域，交还 DSH 原生压缩。");
        targetStart = regions[0][0]; targetEnd = regions[0].at(-1);
      }
    } catch (e) {
      onFallback(String(agent.session.id), e);
    }
    // Native compaction errors belong to DSH; never invoke it twice.
    return original.call(this, targetStart, targetEnd, agent, signal);
  }
  engine.compactRegion = bounded;
  return () => {
    if (engine.compactRegion === bounded) engine.compactRegion = original;
  };
}
export {
  balancedPrefix,
  compactableGroups,
  constrainCompaction,
  ownership,
  replacePrefix
};
