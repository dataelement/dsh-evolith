import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Session } from "@deepseek-ai/dsh-session";
import { createUserMessage, createAssistantMessage, createSystemMessage } from "@deepseek-ai/dsh-llm";
import { installEvolithBridge } from "../src/evolith-runtime.js";
import { EvolithConsent } from "../src/evolith-consent.js";

const base = process.env.EVOLITH_240_URL;
const controlHeaders = { authorization: "Bearer " + process.env.EVOLITH_240_FIXTURE_TOKEN };
const deadline = Number(process.env.EVOLITH_240_DEADLINE_MS ?? 1200);
assert.ok(Number.isInteger(deadline) && deadline >= 100 && deadline <= 10000, "Invalid replay deadline");
const delayedSearch = new Set([225, 230, 236]);
const droppedSearch = new Set([229, 233, 234, 235]);
const recoveries = [[225,226],[230,231]];

async function until(check, description, timeout = 15000) {
  const end = performance.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await sleep(30);
  } while (performance.now() < end);
  throw new Error("Timed out waiting for " + description);
}

async function control(path, method = "GET") {
  const res = await fetch(base + "/__replay/" + path, { method, headers: controlHeaders, signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error("Fixture " + path + " status " + res.status);
  return res.json();
}

const { api_key: key, session_id: id } = await until(
  () => control("fixture").catch(() => null), "fixture and real ES", 45000);
const runDir = await mkdtemp(join(tmpdir(), "evolith-240-"));
const outboxPath = join(runDir, "evolith-pending.json");
const hooks = {};
const ctx = {
  on: (name, handler) => { hooks[name] = handler; },
  inject: (_name, install) => install({ effect: run => run(), webServer: { register: () => () => {} } }),
  tokenMeter: { measure: session => ({ nodes: session.surface.nodes.map(seq => ({ seq, heuristicTokens: 10 })) }) }
};
const consent = new EvolithConsent();
const readySearch = new Map();
const prepareLatency = new Map();
const injected = new Map();
const exposed = new Map();
const acknowledged = new Set();
const sentCompletions = new Map();
let releaseAck;
const waitingForAck = new Promise(resolve => { releaseAck = resolve; });
let ackWasHeld = false;

const runtime = installEvolithBridge(ctx, {}, {
  consent, outboxPath, prepareWaitMs: deadline,
  store: { loadConfig: async () => ({ serverUrl: base, apiToken: key }) },
  fetchImpl: async (url, options) => {
    const path = new URL(url).pathname;
    const turn = options.body ? JSON.parse(options.body).turn : undefined;
    if (path.endsWith("/prepare") && droppedSearch.has(turn)) {
      throw new Error("Replay fixture lost prepare request before it reached the service");
    }
    const res = await fetch(url, options);
    if (path.endsWith("/prepare") && res.ok) {
      const data = await res.clone().json();
      readySearch.set(turn, data);
      if (delayedSearch.has(turn)) await sleep(deadline + 100);
    }
    if (path.endsWith("/complete") && res.ok) {
      sentCompletions.set(turn, (sentCompletions.get(turn) ?? 0) + 1);
      if (turn === 232 && !ackWasHeld) {
        ackWasHeld = true;
        await waitingForAck;
        throw new Error("Replay fixture lost the completion acknowledgment");
      }
      acknowledged.add(turn);
    }
    if (path.endsWith("/expose") && res.ok) {
      exposed.set(turn, JSON.parse(options.body).delivery_ids);
    }
    return res;
  }
});
await runtime.ready;
await consent.set(id, true);
const session = Session.create(id);
assert.equal(session.id, id);
session.append("system/message", { turn: 1, step: 1, message: createSystemMessage("Synthetic regression only") }, { surfaceOp: "append" });

try {
  for (let turn = 1; turn <= 240; turn++) {
    session.append("turn/start", { turn });
    session.append("step/start", { turn, step: 1 });
    const prompt = createUserMessage({ content: [{ type:"text", text:"历史同步 session_id 合成第 " + turn + " 轮" }],
      source: { kind:"user" } });
    const decision = { kind:"enter", messages:[prompt] };
    const before = [...session.surface.nodes];
    const started = performance.now();
    const reply = await hooks["agent/pre-step"]({ agent:{ session }, turn, step:1 }, async () => decision);
    prepareLatency.set(turn, Math.round(performance.now() - started));
    assert.equal(reply.kind, "enter", "A turn could not enter at " + turn);
    const added = reply.messages.slice(1);
    assert.ok(added.length <= 1, "Duplicate memory insertion at " + turn);
    if (delayedSearch.has(turn) || droppedSearch.has(turn)) {
      assert.equal(added.length, 0, "Failed prepare changed Actor input");
      assert.deepEqual([...session.surface.nodes], before, "Failed prepare moved the window");
    }
    if (added.length) injected.set(turn, added[0].id.split(":").at(-1));
    for (const message of reply.messages) session.append("user/message", message, { surfaceOp:"append" });
    const answer = session.append("assistant/message", { turn, step:1, stream:[],
      message: createAssistantMessage({ source:{provider:"fixture",model:"stub"},
        content:[{type:"text",text:"合成答复 " + turn}] }) }, { surfaceOp:"append" });
    hooks["session/event"](session, answer);
    session.append("step/end", { turn, step:1 });
    hooks["session/event"](session, session.append("turn/end", { turn, reason:{kind:"completed"} }));
    if (turn < 232) await until(() => acknowledged.has(turn), "complete " + turn);
    if (turn === 224) await until(async () => (await control("state")).committed === 224, "224 committed");
    if (turn === 228) await until(async () => (await control("state")).writer_waiting, "paused writer");
    if (turn === 232) await until(() => ackWasHeld, "lost complete 232 acknowledgment");
    if (turn === 239) {
      const s = await control("state");
      assert.equal(s.committed, 224);
      assert.ok(s.accepted_turns.includes(232));
      assert.ok(!s.accepted_turns.includes(233));
      for (const t of [237,239]) {
        assert.ok(prepareLatency.get(t) < deadline, "prepare waited for the writer");
        assert.ok(readySearch.get(t).evicted_through <= s.committed, "Pruned unwritten history");
      }
    }
  }
  for (const turn of delayedSearch) assert.ok(readySearch.get(turn)?.memory_delta.delivery_id, "Server never computed the delayed response");
  for (const turn of droppedSearch) assert.ok(!readySearch.has(turn));
  for (const [missed,received] of recoveries) {
    const delivery = readySearch.get(missed).memory_delta.delivery_id;
    assert.equal(injected.get(received), delivery, "Late receipt was not replayed");
    assert.ok(!injected.has(missed));
    assert.ok(!injected.has(received+1), "The same receipt was injected twice");
  }
  assert.ok(injected.has(237), "A new segment did not recover retrieval");
  assert.notEqual(injected.get(237), readySearch.get(236).memory_delta.delivery_id);
  releaseAck();
  await control("release-writer", "POST");
  const final = await until(async () => {
    const s = await control("state");
    return s.committed === 240 && s.checkpoint === 240 && s.indexed &&
      acknowledged.size === 240 && exposed.has(226) && exposed.has(231) && exposed.has(237) && s;
  }, "all 240 committed, index caught up, and exposure delivery", 40000);
  await until(async () => {
    const doc=JSON.parse(await readFile(outboxPath, "utf8"));
    return !doc.queues.some(([sessionId, jobs]) => sessionId===id && jobs.some(j => j.path==="complete"));
  }, "the persisted complete queue to drain");

  assert.deepEqual(final.accepted_turns, Array.from({length:240},(_,i)=>i+1));
  assert.equal(final.committed_batches, 60);
  assert.equal(sentCompletions.get(232), 2);
  assert.equal(injected.size, 59);
  assert.ok(exposed.get(226).includes(injected.get(226)));
  assert.ok(exposed.get(231).includes(injected.get(231)));
  const next = await fetch(base+"/v2/evolith/prepare", {method:"POST",headers:{
    authorization:"Bearer "+key,"content-type":"application/json"},
    body:JSON.stringify({session_id:id,turn:241,query:"历史同步 session_id"})});
  assert.equal(next.status,200);
  const probe=await next.json();
  assert.equal(probe.evicted_through,233);
  console.log(JSON.stringify({
    status:"passed", turns:240, accepted:final.accepted_turns.length, committed:final.committed,
    batches:final.committed_batches, injections:injected.size, retrieval_deadline_ms:deadline,
    delayed:[...delayedSearch], dropped:[...droppedSearch], recovered:recoveries,
    fresh_segment_recovery:237, held_ack_turn:232, ack_attempts:sentCompletions.get(232),
    during_stall:[237,239].map(turn=>({turn,ms:prepareLatency.get(turn),cutoff:readySearch.get(turn).evicted_through,committed:224})),
    recovery_probe:{turn:241,cutoff:probe.evicted_through}
  },null,2));
} finally {
  releaseAck();
  await control("release-writer","POST").catch(()=>{});
  await rm(runDir,{recursive:true,force:true});
}
