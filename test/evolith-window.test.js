import { sessionFactory } from '../scripts/session-factory.mjs';
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ownership, replacePrefix, compactableGroups, constrainCompaction } from "../src/evolith-window.js";

const load = name => import(process.env.DSH_EVOLITH_TEST_KERNEL_ROOT
  ? pathToFileURL(join(process.env.DSH_EVOLITH_TEST_KERNEL_ROOT, "@deepseek-ai", name, "lib/index.js")).href
  : "@deepseek-ai/" + name);
const Session = await sessionFactory(load);
const { createUserMessage, createSystemMessage } = await load("dsh-llm");
const meter = { measure: session => ({ nodes: session.surface.nodes.map(seq => ({ seq, heuristicTokens: 10 })) }) };
const question = (session, turn) => {
  session.append("turn/start", { turn });
  return message(session, "Question " + turn);
};
const message = (session, text) => session.append("user/message",
  createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text }] }), { surfaceOp: "append" });
function summarize(session, nodes, sources = nodes) {
  return session.append("user/message",
    createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "Synthetic summary" }] }),
    { surfaceOp: { op: "replace", startSeq: nodes[0], endSeq: nodes.at(-1) }, sourceEventSeqs: sources });
}
const prune = (session, cutoff) => replacePrefix(session, meter, { evicted_through: cutoff, committed_turns: cutoff });
const visible = (session, event) => session.surface.nodes.includes(event.seq);

test("a cross-round summary remains until its last covered round can leave", () => {
  const s = Session.create("cross-round");
  const rounds = [1, 2, 3].map(t => question(s, t));
  const summary = summarize(s, rounds.map(e => e.seq));
  const latest = question(s, 4), before = s.seq;
  const retained = prune(s, 2);
  assert.equal(s.seq, before, "no rewrite while the summary crosses the cutoff");
  assert.ok(visible(s, summary));
  assert.deepEqual(retained.retained_turns, [1, 2, 3, 4]);
  assert.deepEqual(prune(s, 3).retained_turns, [4]);
  assert.ok(!visible(s, summary));
  assert.ok(visible(s, latest));
  const record = s.snapshotEvents().find(e => e.type === "compaction/prune");
  assert.deepEqual(record.data.shadowedSeqs, [summary.seq]);
  assert.equal(record.data.shadowedTokenCount, 10);
  assert.equal(Session.create(s.id, s.snapshotEvents(), s.header).deriveMessages().length, s.deriveMessages().length);
});

test("nested summaries keep the original round coverage after session restore", () => {
  const s = Session.create("nested-summary");
  const a = question(s, 1), b = question(s, 2);
  const first = summarize(s, [a.seq, b.seq]);
  const c = question(s, 3);
  const second = summarize(s, [first.seq, c.seq]);
  const latest = question(s, 4);
  const restored = Session.create(s.id, s.snapshotEvents(), s.header);
  prune(restored, 2);
  assert.ok(visible(restored, second));
  prune(restored, 3);
  assert.ok(!visible(restored, second));
  assert.ok(visible(restored, latest));
});

test("source ranges and compaction metadata do not hide covered rounds", () => {
  const s = Session.create("encoded-sources");
  const a = question(s, 1), b = question(s, 2);
  const metadata = s.append("step/start", { turn: 2, step: 1 });
  const summary = summarize(s, [a.seq, b.seq], [a.seq, a.seq + 1, b.seq, metadata.seq]);
  // Older/serialized event snapshots may encode adjacent source IDs as pairs.
  const snapshot = s.snapshotEvents.bind(s);
  s.snapshotEvents = () => snapshot().map(e => e.seq === summary.seq ? { ...e, sourceEventSeqs: [[a.seq, b.seq], metadata.seq] } : e);
  assert.deepEqual([...ownership(s).get(summary.seq)], [1, 2]);
  prune(s, 1);
  assert.ok(visible(s, summary));
  prune(s, 2);
  assert.ok(!visible(s, summary));
});

test("summaries containing an earlier prune marker can later be evicted", () => {
  const s = Session.create("summary-of-pruned");
  question(s, 1);
  const b = question(s, 2);
  prune(s, 1);
  const marker = s.surface.nodes[0];
  const summary = summarize(s, [marker, b.seq]);
  prune(s, 1);
  assert.ok(visible(s, summary));
  prune(s, 2);
  assert.ok(!visible(s, summary));
});

test("forks account for inherited messages and summaries before trimming", () => {
  const parent = Session.create("parent-history");
  const a = question(parent, 1), b = question(parent, 2);
  const summary = summarize(parent, [a.seq, b.seq]);
  const fork = Session.create("child-history", parent.snapshotEvents(), { ...parent.header, id: "child-history", isSeeded: true }, parent.seq);
  const latest = question(fork, 3);
  prune(fork, 1);
  assert.ok(visible(fork, summary));
  prune(fork, 2);
  assert.ok(!visible(fork, summary));
  assert.ok(visible(fork, latest));
  assert.ok(visible(parent, summary), "the parent session is unchanged");
});

test("an unresolved source pins the prefix without throwing or deleting messages", () => {
  const s = Session.create("unknown-source");
  const a = question(s, 1), b = question(s, 2);
  const summary = summarize(s, [a.seq, b.seq]);
  const snapshot = s.snapshotEvents.bind(s);
  s.snapshotEvents = () => snapshot().map(e => e.seq === summary.seq ? { ...e, sourceEventSeqs: [e.seq + 10] } : e);
  const before = s.seq;
  prune(s, 2);
  assert.equal(s.seq, before);
  assert.ok(visible(s, summary));
});

test("a pinned summary keeps later expired messages instead of rejecting the history", () => {
  const s = Session.create("pinned-prefix");
  const a = question(s, 1), b = question(s, 2), c = question(s, 3);
  const summary = summarize(s, [a.seq], [a.seq, c.seq]);
  prune(s, 2);
  assert.ok(visible(s, summary));
  assert.ok(visible(s, b));
  assert.ok(visible(s, c));
  prune(s, 3);
  assert.ok(!visible(s, summary) && !visible(s, b) && !visible(s, c));
});

test("system instructions remain in place between independently expired blocks", () => {
  const s = Session.create("system-boundary");
  const a = question(s, 1);
  const system = s.append("system/message", { turn: 1, step: 1, message: createSystemMessage("Keep this instruction") }, { surfaceOp: "append" });
  const b = question(s, 2), latest = question(s, 3);
  prune(s, 2);
  assert.ok(!visible(s, a) && !visible(s, b));
  assert.ok(visible(s, system) && visible(s, latest));
});

test("summaries that contain system instructions remain protected", () => {
  const s = Session.create("protected-summary");
  const first = question(s, 1);
  const system = s.append("system/message", { turn: 1, step: 1, message: createSystemMessage("Permanent rule") }, { surfaceOp: "append" });
  const a = question(s, 2);
  const summary = summarize(s, [first.seq, system.seq, a.seq]);
  prune(s, 10);
  assert.ok(visible(s, summary));
});

test("local compaction groups never bridge a cross-round summary or system message", () => {
  const s = Session.create("compaction-boundaries");
  const a = question(s, 1), b = question(s, 2);
  const summary = summarize(s, [a.seq, b.seq]);
  const first = question(s, 3), second = message(s, "More of turn 3");
  s.append("system/message", { turn: 3, step: 1, message: createSystemMessage("A new instruction") }, { surfaceOp: "append" });
  const third = message(s, "After instruction");
  assert.deepEqual(compactableGroups(s), [{ turn: 3, nodes: [first.seq, second.seq] }, { turn: 3, nodes: [third.seq] }]);
  assert.ok(visible(s, summary));
});

test("a native compaction fallback can be handled on the next memory preparation", async () => {
  const s = Session.create("fallback-summary");
  const a = question(s, 1), b = question(s, 2);
  let summary, calls = 0;
  const engine = { async compactRegion(start, end) { calls++; summary = summarize(s, [start, end]); } };
  const dispose = constrainCompaction(engine, { enabled: async () => true });
  try {
    await engine.compactRegion(a.seq, b.seq, { session: s });
    assert.equal(calls, 1);
    prune(s, 1);
    assert.ok(visible(s, summary));
    prune(s, 2);
    assert.ok(!visible(s, summary));
  } finally { dispose(); }
});
