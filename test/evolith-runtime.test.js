import { sessionFactory } from '../scripts/session-factory.mjs';
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { installEvolithBridge } from "../src/evolith-runtime.js";
import { EvolithConsent } from "../src/evolith-consent.js";
import { VerifiedMemoryStore, verifiedMemoryTool } from "../src/verified-memory.js";

const load = name => import(process.env.DSH_EVOLITH_TEST_KERNEL_ROOT
  ? pathToFileURL(join(process.env.DSH_EVOLITH_TEST_KERNEL_ROOT, "@deepseek-ai", name, "lib/index.js")).href
  : "@deepseek-ai/" + name);
const Session = await sessionFactory(load);
if (process.env.DSH_EVOLITH_TEST_KERNEL_ROOT) {
  test("DSH version checks keep the lower bound and admit newer releases and prereleases", async () => {
    const { evaluatePluginCompatibility } = await load("dsh-app-boot");
    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    // DSH checks engines first and only consults peers when engines.dsh is absent.
    const { engines, ...peersOnly } = manifest;
    for (const version of ["0.2.0-rc.2", "0.2.1-rc.2", "0.2.2-alpha.1", "0.2.3-alpha.3", "0.3.0-rc.2", "0.3.0", "1.0.0-beta.1", "2.0.0"]) {
      assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, "engines.dsh: " + version);
      assert.equal(evaluatePluginCompatibility(peersOnly, {}, version), undefined, "DSH peers: " + version);
    }
    assert.ok(evaluatePluginCompatibility(manifest, {}, "0.2.0-rc.1"));
  });
}

async function fixture(fetchImpl, options = {}) {
  const hooks = {}, routes = [];
  const ctx = { sessionPersistence: options.sessionPersistence, sessionQuery: options.sessionQuery, on: (n, f) => {
    hooks[n] = f;
  }, inject: (_, f) => f({ effect: (f2) => f2(), webServer: { register: (r) => {
    routes.push(r);
    return () => {
    };
  } } }), tokenMeter: { measure: () => ({ totalTokens: 0, nodes: [] }) } };
  const consent = options.consent ?? new EvolithConsent();
  const runtime = installEvolithBridge(ctx, {}, { protocol: 1, consent, fetchImpl, ...options, store: { loadConfig: async () => ({ serverUrl: "http://fixture.invalid", apiToken: options.apiToken ?? "fixture-key" }) } });
  await runtime.ready;
  const session = { id: "session-one", snapshotEvents: () => [], surface: { nodes: [] }, ownEvents: () => [] };
  const message = { source: { kind: "user" }, content: [{ type: "text", text: "User request" }] };
  const decision = { kind: "enter", messages: [message] };
  return { hooks, runtime, consent, session, decision, routes };
}
test("disabled sessions send no history, queries, telemetry or writes", async () => {
  let calls = 0;
  const f = await fixture(async () => {
    calls++;
    throw Error("Unexpected network");
  });
  await f.consent.resetForConnection(f.session.id);
  const input = { agent: { session: f.session }, turn: 1, step: 1 };
  assert.equal(await f.hooks["agent/pre-step"](input, async () => f.decision), f.decision);
  f.hooks["session/event"](f.session, { type: "assistant/message", data: { usage: { inputTokens: 1 } } });
  f.hooks["session/event"](f.session, { type: "turn/end", data: { turn: 1 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 0);
});
test("enabled session uses opt-in endpoint and appends delta after user", async () => {
  const calls = [];
  const f = await fixture(async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ turn: 1, evicted_through: 0, committed_turns: 0, memory_delta: { message_text: "historical memory" } }) };
  });
  await f.consent.set("session-one", true);
  const result = await f.hooks["agent/pre-step"]({ agent: { session: f.session }, turn: 1, step: 1 }, async () => f.decision);
  assert.equal(result.messages[0], f.decision.messages[0]);
  assert.equal(result.messages[1].source.kind, "user");
  assert.equal(result.messages[1].content[0].text, "historical memory");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith("/v1/evolith/prepare"));
});
test('v2 first-turn injection can be marked using the copied Memory display label',async()=>{
 const id='observation_ep7_user_query_product',claim='Synthetic product memory for ID-format regression.';
 const f=await fixture(async()=>({ok:true,json:async()=>({turn:1,evicted_through:0,committed_turns:0,
  memory_delta:{delivery_id:'a'.repeat(64),message_text:'RETRIEVED HISTORICAL MEMORY\n\n[Memory '+id+']\n'+claim}})}),{protocol:2});
 const session=Session.create('v2-first-turn-memory');session.append('turn/start',{turn:1});session.append('step/start',{turn:1,step:1});
 await f.consent.set(session.id,true);
 const agent={session};
 const decision=await f.hooks['agent/pre-step']({agent,turn:1,step:1},async()=>f.decision);
 assert.equal(decision.messages.length,2);assert.equal(f.runtime.degraded.has(session.id),false);
 assert.ok(decision.messages[1].content[0].text.includes('[Memory id:'+id+']'));
 for(const message of decision.messages)session.append('user/message',message,{surfaceOp:'append'});
 const store=new VerifiedMemoryStore();
 const tool=verifiedMemoryTool({agent,consent:f.consent,store,owner:()=>f.consent.owner()});
 const result=await tool.execute({memory_id:'Memory '+id,title:'产品信息',usage_summary:'这条记忆可能帮助解释产品信息。',benefit_type:'both'},{agent});
 assert.equal(result.recorded,true);assert.equal(result.memory_id,id);
 const [record]=await store.list(f.consent.owner(),session.id);
 assert.equal(record.memory_text,claim);assert.equal(record.used_turn,1);
 assert.equal(f.runtime.logs.length,0);
});
test("connection revocation while read is pending prevents injection or window movement", async () => {
  let finish, started;
  const start = new Promise((resolve) => started = resolve);
  const f = await fixture(async () => {
    started();
    await new Promise((resolve) => finish = resolve);
    return { ok: true, json: async () => ({ evicted_through: 0, committed_turns: 0, memory_delta: { message_text: "stale" } }) };
  });
  await f.consent.set("session-one", true);
  const pending = f.hooks["agent/pre-step"]({ agent: { session: f.session }, turn: 1, step: 1 }, async () => f.decision);
  await start;
  await f.consent.resetForConnection("session-one");
  finish();
  assert.equal(await pending, f.decision);
});
test("new sessions default on independently of another session choice", async () => {
  const store = new EvolithConsent();
  await store.set("a", true);
  assert.equal(await store.enabled("a"), true);
  assert.equal(await store.enabled("b"), true);
  await store.set("a", false);
  await store.resetForConnection("a");
  assert.equal(await store.enabled("a"), false);
  assert.equal(await store.enabled("b"), true);
});
test("real DSH events retain public assistant/tool history and stable system prefix", async () => {
  const { createUserMessage, createAssistantMessage, createToolResultMessage, createSystemMessage } = await load("dsh-llm");
  const { replacePrefix } = await import("../src/evolith-window.js");
  const f = await fixture(async () => {
    throw Error("No network");
  });
  const s = Session.create("native-history");
  s.append("system/message", { turn: 1, step: 1, message: createSystemMessage("Permanent system") }, { surfaceOp: "append" });
  for (let t = 1; t <= 9; t++) {
    s.append("turn/start", { turn: t });
    s.append("step/start", { turn: t, step: 1 });
    s.append("user/message", createUserMessage({ content: [{ type: "text", text: "Question " + t }], source: { kind: "user" } }), { surfaceOp: "append" });
    const call = s.append("assistant/message", { turn: t, step: 1, stream: [], message: createAssistantMessage({ source: { provider: "fixture", model: "fixture" }, content: [{ type: "tool-call", id: "c" + t, name: "read", arguments: '{"path":"x"}' }, { type: "reasoning", text: "private hidden" }] }) }, { surfaceOp: "append" });
    s.append("tool/result", { turn: t, step: 1, message: createToolResultMessage({ callId: "c" + t, content: [{ type: "text", text: "Document " + t }], isError: false }) }, { surfaceOp: "append", sourceEventSeqs: [call.seq] });
    s.append("assistant/message", { turn: t, step: 1, stream: [], message: createAssistantMessage({ source: { provider: "fixture", model: "fixture" }, content: [{ type: "text", text: "Answer " + t }] }) }, { surfaceOp: "append" });
    s.append("step/end", { turn: t, step: 1 });
    s.append("turn/end", { turn: t, reason: { kind: "completed" } });
  }
  const history = f.runtime.history(s);
  assert.equal(history.length, 36);
  assert.equal(history[2].role, "tool");
  assert.match(history[2].content, /Document 1/);
  assert.match(history[1].content, /tool-call read/);
  assert.ok(!JSON.stringify(history).includes("private hidden"));
  s.append("turn/start", { turn: 10 });
  s.append("step/start", { turn: 10, step: 1 });
  const meter = { measure: (session) => ({ nodes: session.surface.nodes.map((seq) => ({ seq, heuristicTokens: 10 })) }) };
  replacePrefix(s, meter, { evicted_through: 1, committed_turns: 4 });
  assert.equal(s.deriveMessages()[0].content[0].text, "Permanent system");
  assert.ok(!s.deriveMessages().some((m) => m.content?.some((b) => b.text === "Question 1")));
  assert.equal(f.runtime.history(s).length, 36);
});

test('a retained cross-round summary does not prevent the next memory injection', async () => {
  const { createUserMessage } = await load('dsh-llm');
  for (const protocol of [1, 2]) {
    const f = await fixture(async () => ({ ok: true, json: async () => ({
      turn: 3, evicted_through: 1, committed_turns: 2,
      memory_delta: { message_text: 'New retrieved memory', delivery_id: 'd'.repeat(64) }
    }) }), { protocol });
    const session = Session.create('session-one'), nodes = [];
    for (const turn of [1, 2]) {
      session.append('turn/start', { turn });
      nodes.push(session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Question ' + turn }] }), { surfaceOp: 'append' }).seq);
    }
    const summary = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Summary of two rounds' }] }), {
      surfaceOp: { op: 'replace', startSeq: nodes[0], endSeq: nodes[1] }, sourceEventSeqs: nodes
    });
    await f.consent.set(session.id, true);
    const result = await f.hooks['agent/pre-step']({ agent: { session }, turn: 3, step: 1 }, async () => f.decision);
    assert.equal(result.messages.at(-1).content[0].text, 'New retrieved memory');
    assert.ok(session.surface.nodes.includes(summary.seq));
    assert.equal(f.runtime.degraded.has(session.id), false);
    assert.equal(f.runtime.logs.length, 0);
  }
});

test('retry exposure and completion before preparing the next feedback boundary', async () => {
  const calls=[];let failures=0;
  const f=await fixture(async(url)=>{
    const path=url.split('/').at(-1);calls.push(path);
    if(path==='expose' && failures++===0)throw Error('temporary exposure failure');
    return {ok:true,json:async()=>({turn:calls.filter(x=>x==='prepare').length,evicted_through:0,committed_turns:0,memory_delta:{}})};
  });
  await f.consent.set('session-one',true);
  await f.hooks['agent/pre-step']({agent:{session:f.session},turn:1,step:1},async()=>f.decision);
  f.hooks['session/event'](f.session,{type:'assistant/message',seq:12,data:{usage:{inputTokens:1}}});
  f.hooks['session/event'](f.session,{type:'turn/end',data:{turn:1}});
  await new Promise(resolve=>setImmediate(resolve));
  await f.hooks['agent/pre-step']({agent:{session:f.session},turn:2,step:1},async()=>f.decision);
  assert.deepEqual(calls,['prepare','expose','expose','complete','prepare']);
});

test('exhausted exposure delivery degrades memory without blocking new inference', async () => {
  const calls=[];
  const f=await fixture(async(url)=>{
    const path=url.split('/').at(-1);calls.push(path);
    if(path==='expose')throw Error('exposure unavailable');
    return {ok:true,json:async()=>({turn:1,evicted_through:0,committed_turns:0,memory_delta:{}})};
  });
  await f.consent.set('session-one',true);
  await f.hooks['agent/pre-step']({agent:{session:f.session},turn:1,step:1},async()=>f.decision);
  f.hooks['session/event'](f.session,{type:'assistant/message',seq:12,data:{usage:{inputTokens:1}}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(await f.hooks['agent/pre-step']({agent:{session:f.session},turn:2,step:1},async()=>f.decision),f.decision);
  assert.match(f.runtime.degraded.get(f.session.id).message,/exposure unavailable/);
  assert.deepEqual(calls,['prepare','expose','expose']);
});

test('restart restores a failed exposure before the next prepare, with a private outbox file', async () => {
  const {mkdtemp,readFile,rm,stat}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const root=await mkdtemp(join(tmpdir(),'evolith-outbox-'));
  try {
    const file=join(root,'pending.json');
    const before=await fixture(async(url)=>{
      if(url.endsWith('/expose'))throw Error('offline');
      return {ok:true,json:async()=>({turn:1,evicted_through:0,committed_turns:0,memory_delta:{}})};
    },{outboxPath:file});
    await before.consent.set('session-one',true);
    await before.hooks['agent/pre-step']({agent:{session:before.session},turn:1,step:1},async()=>before.decision);
    before.hooks['session/event'](before.session,{type:'assistant/message',seq:100,data:{usage:{inputTokens:1}}});
    for(let i=0;i<30;i++){
      if(before.runtime.logs.length)break;
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    const saved=JSON.parse(await readFile(file,'utf8'));
    assert.equal(saved.queues[0][1][0].path,'expose');
    assert.equal((await stat(file)).mode & 0o777,0o600);
    const calls=[];
    const after=await fixture(async(url)=>{calls.push(url.split('/').at(-1));return {ok:true,json:async()=>({turn:2,evicted_through:0,committed_turns:0,memory_delta:{}})};},{outboxPath:file});
    await after.consent.set('session-one',true);
    await after.hooks['agent/pre-step']({agent:{session:after.session},turn:2,step:1},async()=>after.decision);
    assert.deepEqual(calls,['expose','prepare']);
    assert.equal(JSON.parse(await readFile(file,'utf8')).queues[0][1].length,0);
  } finally {await rm(root,{recursive:true,force:true});}
});

for (const apiToken of ['', '   ']) test('missing memory key guides user to Memory settings: '+JSON.stringify(apiToken), async () => {
  let called=false;
  const f=await fixture(async()=>{called=true;throw Error('No request expected')},{apiToken});
  await assert.rejects(f.runtime.request('account'), /未填写 Evolith 记忆访问密钥.*设置 → 记忆.*检查连接.*不是聊天模型/);
  assert.equal(called,false);
});
for (const path of ['account','prepare','complete','exposures']) test('memory 401 is actionable even for non-JSON response: '+path,async()=>{
  const f=await fixture(async()=>({ok:false,status:401,json:async()=>{throw Error('HTML response')}}));
  await assert.rejects(f.runtime.request(path), /Evolith 记忆访问密钥无效或已过期.*设置 → 记忆.*检查连接.*不是聊天模型/);
});
test('memory authentication error remains actionable but does not fail native inference',async()=>{
  const f=await fixture(async()=>({ok:false,status:401,json:async()=>({detail:'API key is invalid'})}));
  await f.consent.set(f.session.id,true);
  assert.equal(await f.hooks['agent/pre-step']({agent:{session:f.session},turn:1,step:1},async()=>f.decision),f.decision);
  assert.match(f.runtime.degraded.get(f.session.id).message,/Evolith 记忆访问密钥无效或已过期.*设置 → 记忆/);
});
test('other Memory errors are not mislabeled as an invalid key',async()=>{
  const f=await fixture(async()=>({ok:false,status:500,json:async()=>({detail:'writer unavailable'})}));
  await assert.rejects(f.runtime.request('account'),/^Error: writer unavailable$/);
});

test('default-on does not override saved choices or cross account ownership',async()=>{
 const store=new EvolithConsent();store.owner=()=> 'first';
 assert.equal(await store.enabled('new'),true);
 await store.resetForConnection('off');await store.set('on',true);
 assert.equal(await store.enabled('off'),false);
 store.owner=()=> 'second';
 assert.equal(await store.enabled('on'),false);
 assert.equal(await store.enabled('new-second'),true);
 assert.equal(await store.enabled(''),false);
});

test('default-on sessions may close, persist their choice, and reopen',async()=>{
 const {mkdtemp,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');
 const dir=await mkdtemp(join(tmpdir(),'evolith-toggle-'));
 try{
  const filename=join(dir,'consent.json');const store=new EvolithConsent(filename);store.owner=()=> 'account';
  assert.equal(await store.enabled('saved'),true);await store.set('saved',false);
  const reopened=new EvolithConsent(filename);reopened.owner=()=> 'account';
  assert.equal(await reopened.enabled('saved'),false);
  await reopened.set('saved',true);assert.equal(await reopened.enabled('saved'),true);
 }finally{await rm(dir,{recursive:true,force:true})}
});

test('default activation is persisted under its account and never overwrites a queued revocation',async()=>{
 const store=new EvolithConsent();store.owner=()=> 'first';
 assert.equal(await store.enabled('default'),true);
 assert.equal(store.sessions.default.owner,'first');
 store.owner=()=> 'second';assert.equal(await store.enabled('default'),false);
 const resetting=store.resetForConnection('race'),reading=store.enabled('race');
 await resetting;assert.equal(await reading,false);
});

test('closing during a pending read cancels memory work without a turn error',async()=>{
 let start;const started=new Promise(r=>start=r);
 const f=await fixture(async(_url,options)=>{start();await new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('aborted','AbortError')),{once:true}));});
 await f.consent.set(f.session.id,true);
 const work=f.hooks['agent/pre-step']({agent:{session:f.session},turn:1,step:1},async()=>f.decision);
 await started;
 const route=f.routes[0];
 const body=JSON.stringify({enabled:false});
 const {Readable}=await import('node:stream');const req=Readable.from([Buffer.from(body)]);
 req.url='/dsh-memory-bridge/manager/evolith?session_id='+f.session.id;req.method='PUT';
 req.headers={host:'127.0.0.1','x-dsh-memory-request':'1'};req.socket={remoteAddress:'127.0.0.1'};
 const res={writeHead(){},end(){}};
 await route.handler(req,res);
 assert.equal(await work,f.decision);assert.equal(f.runtime.logs.length,0);
});

test('empty-turn manifest certifies ended empty turns only, never real history or unseen turns',async()=>{
 const f=await fixture(async()=>{throw Error('No network')});
 const events=[{type:'turn/start',data:{turn:1}},{type:'turn/end',data:{turn:1}},{type:'turn/start',data:{turn:2}},{type:'assistant/message',data:{turn:2,message:{content:[{type:'text',text:'Background continuation'}]}}},{type:'turn/end',data:{turn:2}},{type:'turn/start',data:{turn:4}},{type:'turn/start',data:{turn:5}},{type:'turn/end',data:{turn:5}}];
 const session={snapshotEvents:()=>events};const h=f.runtime.history(session);
 assert.deepEqual(f.runtime.emptyTurns(session,h,4),[1]);
 assert.deepEqual(f.runtime.emptyTurns(session,h,5),[1,5]);
 assert.ok(!f.runtime.emptyTurns(session,h,5).includes(2));
 assert.ok(!f.runtime.emptyTurns(session,h,5).includes(3));
 assert.ok(!f.runtime.emptyTurns(session,h,5).includes(4));
});

for(const status of [409,503])test('Memory '+status+' does not interrupt the actor or modify its input',async()=>{
 const f=await fixture(async()=>({ok:false,status,json:async()=>({detail:'fixture memory failure'})}));await f.consent.set(f.session.id,true);
 const original=JSON.stringify(f.decision);
 assert.equal(await f.hooks['agent/pre-step']({agent:{session:f.session},turn:1,step:1},async()=>f.decision),f.decision);
 assert.equal(JSON.stringify(f.decision),original);assert.ok(f.runtime.degraded.get(f.session.id));
});
test('hung prepare has a bounded wait and a late response cannot prune or inject memory',async()=>{
 let release;
 const f=await fixture(async()=>new Promise(resolve=>release=resolve),{prepareWaitMs:10});await f.consent.set(f.session.id,true);
 const began=performance.now();const result=await f.hooks['agent/pre-step']({agent:{session:f.session},turn:1,step:1},async()=>f.decision);
 assert.equal(result,f.decision);assert.ok(performance.now()-began<500);assert.match(f.runtime.degraded.get(f.session.id).message,/等待超时/);
 release({ok:true,json:async()=>({evicted_through:100,committed_turns:100,memory_delta:{message_text:'late memory'}})});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(result.messages.length,1);assert.equal(result.messages[0],f.decision.messages[0]);
});
test('a hung background queue cannot hold the next actor turn',async()=>{
 let hang=false;
 const f=await fixture(async url=>hang?new Promise(()=>{}):({ok:true,json:async()=>({turn:1,evicted_through:0,committed_turns:0,memory_delta:{}})}),{prepareWaitMs:10});
 await f.consent.set(f.session.id,true);await f.hooks['agent/pre-step']({agent:{session:f.session},turn:1,step:1},async()=>f.decision);
 hang=true;f.hooks['session/event'](f.session,{type:'assistant/message',seq:2,data:{usage:{inputTokens:1}}});
 assert.equal(await f.hooks['agent/pre-step']({agent:{session:f.session},turn:2,step:1},async()=>f.decision),f.decision);
 assert.match(f.runtime.degraded.get(f.session.id).message,/等待超时/);
});

test('Evolith compaction constraints fall back to native compaction rather than stopping the actor',async()=>{
 const {constrainCompaction}=await import('../src/evolith-window.js');const calls=[],warnings=[];
 const events=[{seq:1,type:'turn/start',data:{turn:1}},{seq:2,type:'user/message',data:{role:'user',content:[]}},{seq:3,type:'turn/start',data:{turn:2}},{seq:4,type:'user/message',data:{role:'user',content:[]}}];
 const session={id:'compaction-fallback',snapshotEvents:()=>events,eventAt:n=>events.find(e=>e.seq===n),deriveEventMessage:e=>e?.type==='user/message'?e.data:null,surface:{nodes:[2,4]}};
 const engine={compactRegion:async(...args)=>{calls.push(args);return 'native'}};
 const dispose=constrainCompaction(engine,{enabled:async()=>true},(id,e)=>warnings.push(e.message));
 assert.equal(await engine.compactRegion(2,4,{session}), 'native');assert.deepEqual(calls[0].slice(0,2),[2,4]);assert.equal(warnings.length,1);dispose();
});

test("v2 prepare runs while complete and weak-feedback are both pending", async () => {
  const calls = [];
  let releaseComplete, releaseFeedback;
  const complete = new Promise(resolve => { releaseComplete = resolve; });
  const feedback = new Promise(resolve => { releaseFeedback = resolve; });
  const f = await fixture(async (url, options) => {
    const path=url.split("/").at(-1), body=JSON.parse(options.body);
    calls.push({url,path,body});
    if (path==="complete") await complete;
    if (path==="weak-feedback") await feedback;
    return {ok:true,json:async()=>({turn:body.turn, evicted_through:0,committed_turns:0,
      memory_delta:{delivery_id:"a".repeat(64),message_text:"a memory"}})};
  },{protocol:2});
  await f.consent.set(f.session.id,true);
  try {
    f.hooks["session/event"](f.session,{type:"turn/end",data:{turn:1}});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls[0].path,"complete");
    const response=await f.hooks["agent/pre-step"]({agent:{session:f.session},turn:2,step:1},async()=>f.decision);
    assert.equal(response.messages.length,2);
    const read=calls.find(c=>c.path==="prepare");
    assert.match(read.url,/\/v2\/evolith\/prepare$/);
    assert.deepEqual(Object.keys(read.body).sort(),["query","session_id","turn"]);
    f.hooks["session/event"](f.session,{type:"assistant/message",seq:17,data:{usage:{inputTokens:1}}});
    assert.equal(calls.some(c=>c.path==="expose"),false);
  } finally {
    releaseFeedback();
    releaseComplete();
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls.find(c=>c.path==="expose")?.body.delivery_ids,["a".repeat(64)]);
});

test("v2 forks confirm only their own deliveries, including a server-confirmed legacy marker", async () => {
  const parentDelivery = "a".repeat(64);
  const forkDelivery = "b".repeat(64);
  const receipts = [];
  const f = await fixture(async (url, options) => {
    const path = url.split("/").at(-1);
    const body = JSON.parse(options.body);
    if (path === "expose") receipts.push(body);
    return { ok: true, json: async () => ({
      evicted_through: 0, committed_turns: 0,
      memory_delta: {
        delivery_id: body.session_id === "parent" ? parentDelivery : forkDelivery,
        message_text: "A retrieved memory"
      }
    }) };
  }, { protocol: 2 });
  await f.consent.set("parent", true);
  await f.consent.set("fork", true);
  const prepare = session =>
    f.hooks["agent/pre-step"]({ agent: { session }, turn: 247, step: 1 }, async () => f.decision);
  const parent = await prepare({ ...f.session, id: "parent" });
  const parentMarker = parent.messages.at(-1).id;
  const legacyPrefix = "dsh-interval-memory:v2:" + f.consent.owner() + ":";
  const visible = [parentMarker, legacyPrefix + parentDelivery];
  const fork = {
    ...f.session,
    id: "fork",
    header: { parentSession: "parent", isSeeded: true },
    surface: { nodes: [0, 1] },
    eventAt: seq => ({ id: visible[seq] }),
    deriveEventMessage: event => event
  };
  const injected = await prepare(fork);
  assert.equal(injected.messages.length, 2);
  visible.push(injected.messages.at(-1).id);
  fork.surface.nodes.push(2);
  assert.equal(await prepare(fork), f.decision, "do not inject the same scoped delivery twice");
  visible[2] = legacyPrefix + forkDelivery;
  assert.equal(await prepare(fork), f.decision, "prepare confirms the legacy marker for this session");
  f.hooks["session/event"](fork, { type: "assistant/message", seq: 13, data: { usage: { inputTokens: 1 } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(receipts.map(body => [body.session_id, body.delivery_ids]), [["fork", [forkDelivery]]]);
});

test("a restored v2 exposure conflict leaves the queue and later transient failures still retry", async t => {
  const dir = await mkdtemp(join(tmpdir(), "evolith-v2-feedback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outboxPath = join(dir, "pending.json");
  const sid = "session-one";
  const owner = createHash("sha256").update("http://fixture.invalid\0fixture-key").digest("hex");
  const consent = new EvolithConsent();
  consent.owner = () => owner;
  await consent.set(sid, true);
  await writeFile(outboxPath, JSON.stringify({ version: 1, owner, queues: [[sid, [
    { path: "expose", body: { session_id: sid, turn: 247, event_id: "10", delivery_ids: ["c".repeat(64)] } },
    { path: "weak-feedback", body: { session_id: sid, turn: 248, query: "Follow-up" } }
  ]]] }));
  const paths = [];
  let feedbackCalls = 0;
  const f = await fixture(async url => {
    const path = url.split("/").at(-1);
    paths.push(path);
    if (path === "expose") return { ok: false, status: 409, json: async () => ({ detail: "Unknown memory delivery" }) };
    if (++feedbackCalls === 1) return { ok: false, status: 503, json: async () => ({ detail: "Temporarily unavailable" }) };
    return { ok: true, json: async () => ({ accepted: true }) };
  }, { consent, outboxPath, protocol: 2, sessionPersistence: {
    stat: async id => id === sid ? { header: { id } } : undefined
  } });
  const end = Date.now() + 4000;
  let remaining;
  do {
    remaining = JSON.parse(await readFile(outboxPath, "utf8")).queues[0][1].length;
    if (remaining === 0) break;
    await delay(25);
  } while (Date.now() < end);
  assert.equal(remaining, 0);
  assert.deepEqual(paths, ["expose", "weak-feedback", "weak-feedback"]);
  assert.ok(f.runtime.logs.some(row => row.message.includes("已跳过失效的记忆曝光回执")));
});

test("subagents use the native turn and do not register memory tools or send v1 or v2 traffic", async () => {
  for (const protocol of [1, 2]) {
    const calls = [];
    const f = await fixture(async url => {
      calls.push(url);
      return { ok: true, json: async () => ({}) };
    }, { protocol });
    const session = {
      ...f.session, id: "background-task",
      header: { origin: "subagent", parentSession: "main-session", delegationDepth: 1 }
    };
    await f.consent.set(session.id, true);
    const agent = { session, ctx: { get() { assert.fail("No memory tools should be registered for a subagent"); } } };
    await f.runtime.syncVerificationTools(agent);
    assert.equal(await f.hooks["agent/pre-step"]({ agent, turn: 256, step: 1 }, async () => f.decision), f.decision);
    f.hooks["session/event"](session, { type: "assistant/message", seq: 13, data: { usage: { inputTokens: 1 } } });
    f.hooks["session/event"](session, { type: "turn/end", data: { turn: 256 } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, []);
  }
});

test("startup discards pending subagent feedback while resuming stored main-chat work", async t => {
  const dir = await mkdtemp(join(tmpdir(), "evolith-subagent-queue-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outboxPath = join(dir, "pending.json");
  const child = "background-task";
  const main = "user-fork";
  const unresolved = "not-yet-loaded";
  const owner = createHash("sha256").update("http://fixture.invalid\0fixture-key").digest("hex");
  const consent = new EvolithConsent();
  consent.owner = () => owner;
  for (const id of [child, main, unresolved]) await consent.set(id, true);
  const job = id => ({
    path: "weak-feedback", body: { session_id: id, turn: 256, query: "Follow-up" }
  });
  await writeFile(outboxPath, JSON.stringify({ version: 1, owner, queues: [
    [child, [job(child)]], [main, [job(main)]], [unresolved, [job(unresolved)]]
  ] }));
  const headers = new Map([
    [child, { id: child, parentSession: "main-chat", delegationDepth: 1 }],
    [main, { id: main }]
  ]);
  const calls = [];
  await fixture(async (url, options) => {
    calls.push([url.split("/").at(-1), JSON.parse(options.body).session_id]);
    return { ok: true, json: async () => ({ accepted: true }) };
  }, { consent, outboxPath, protocol: 2, sessionPersistence: {
    stat: async id => headers.has(id) ? { header: headers.get(id) } : undefined
  } });
  const end = Date.now() + 2000;
  let saved;
  do {
    saved = new Map(JSON.parse(await readFile(outboxPath, "utf8")).queues);
    if (!saved.has(child) && saved.get(main)?.length === 0) break;
    await delay(25);
  } while (Date.now() < end);
  assert.equal(saved.has(child), false);
  assert.deepEqual(saved.get(main), []);
  assert.deepEqual(saved.get(unresolved), [job(unresolved)]);
  assert.deepEqual(calls, [["weak-feedback", main]]);
});

test("a manual fork retrieves immediately and starts weak feedback on its second own turn after restore", async () => {
  const calls = [];
  const create = () => fixture(async (url, options) => {
    const op = url.split("/").at(-1);
    const body = JSON.parse(options.body);
    calls.push([op, body.turn]);
    return { ok: true, json: async () => ({
      turn: body.turn, evicted_through: 0, committed_turns: 0,
      memory_delta: { delivery_id: "d".repeat(64), message_text: "A memory from the shared account" }
    }) };
  }, { protocol: 2 });
  const f = await create();
  const events = [
    { type: "turn/start", data: { turn: 8 } },
    { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "Parent question" }] } },
    { type: "turn/end", data: { turn: 8 } },
    { type: "session/end-seed", data: { inherited: true } },
    { type: "turn/start", data: { turn: 9 } }
  ];
  const branch = {
    ...f.session, id: "fork-at-eight", header: { isSeeded: true },
    inheritedEventCount: 3, snapshotEvents: () => events
  };
  const run = (fixtureState, turn) =>
    fixtureState.hooks["agent/pre-step"]({ agent: { session: branch }, turn, step: 1 }, async () => fixtureState.decision);
  await f.consent.set(branch.id, true);
  const first = await run(f, 9);
  assert.equal(first.messages.at(-1).content[0].text, "A memory from the shared account");
  assert.deepEqual(calls, [["prepare", 9]]);
  f.hooks["session/event"](branch, { type: "assistant/message", seq: 13, data: { usage: { inputTokens: 1 } } });
  events.push({ type: "turn/end", data: { turn: 9 } });
  f.hooks["session/event"](branch, events.at(-1));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.filter(([op]) => op === "complete"), [["complete", 8], ["complete", 9]]);
  assert.deepEqual(calls.filter(([op]) => op === "expose"), [["expose", 9]]);

  const restored = await create();
  // This lifecycle starts after turn 9; its durable fork boundary is still before turn 9.
  branch.firstLifecycleSeq = events.length;
  events.push({ type: "turn/start", data: { turn: 10 } });
  await restored.consent.set(branch.id, true);
  await run(restored, 10);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.filter(([op]) => op === "weak-feedback"), [["weak-feedback", 10]]);
});

test("restored legacy feedback skips the inherited turn at the latest fork boundary", async t => {
  const dir = await mkdtemp(join(tmpdir(), "evolith-fork-feedback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outboxPath = join(dir, "pending.json");
  const id = "nested-branch";
  const owner = createHash("sha256").update("http://fixture.invalid\0fixture-key").digest("hex");
  const consent = new EvolithConsent();
  consent.owner = () => owner;
  await consent.set(id, true);
  await writeFile(outboxPath, JSON.stringify({ version: 1, owner, queues: [[id, [9, 10].map(turn => ({
    path: "weak-feedback", body: { session_id: id, turn, query: "Follow-up" }
  }))]] }));
  const received = [];
  await fixture(async (_url, options) => {
    received.push(JSON.parse(options.body).turn);
    return { ok: true, json: async () => ({ accepted: true }) };
  }, { consent, outboxPath, protocol: 2, sessionPersistence: {
    stat: async () => ({ header: { id, isSeeded: true } })
  }, sessionQuery: {
    readSession: async () => ({ events: [
      { type: "session/end-seed", data: { inherited: true } },
      { type: "turn/start", data: { turn: 8 } },
      { type: "session/end-seed", data: { inherited: true } },
      { type: "turn/start", data: { turn: 9 } }
    ] })
  } });
  const end = Date.now() + 2000;
  let remaining;
  do {
    remaining = JSON.parse(await readFile(outboxPath, "utf8")).queues[0][1].length;
    if (!remaining) break;
    await delay(25);
  } while (Date.now() < end);
  assert.equal(remaining, 0);
  assert.deepEqual(received, [10]);
});

test("v2 timed-out retrieval leaves current context and can receive the next delivery", async () => {
  let readCount=0;
  const f=await fixture(async(url)=>{
    if (url.endsWith("/prepare") && readCount++===0) return new Promise(()=>{});
    return {ok:true,json:async()=>({turn:2,evicted_through:0,committed_turns:0,
      memory_delta:{delivery_id:"b".repeat(64),message_text:"late memory"}})};
  },{protocol:2,prepareWaitMs:15});
  await f.consent.set(f.session.id,true);
  const input={agent:{session:f.session},turn:1,step:1};
  assert.equal(await f.hooks["agent/pre-step"](input,async()=>f.decision),f.decision);
  const after=await f.hooks["agent/pre-step"]({...input,turn:2},async()=>f.decision);
  assert.equal(after.messages.at(-1).content[0].text,"late memory");
});

test("automatic protocol selection prefers v2 and caches the discovered version", async () => {
  const paths = [];
  const f = await fixture(async (url, options) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path.endsWith("/account")) {
      assert.equal(options.method, "GET");
      assert.equal(options.body, undefined);
      return { ok: true, json: async () => ({ protocol: 2, group_id: "default" }) };
    }
    const body = JSON.parse(options.body);
    assert.equal(body.history, undefined);
    return { ok: true, json: async () => ({ turn: body.turn, evicted_through: 0, committed_turns: 0,
      memory_delta: { delivery_id: "a".repeat(64), message_text: "v2" } }) };
  }, { protocol: undefined });
  await f.consent.set(f.session.id, true);
  const input={agent:{session:f.session},turn:1,step:1};
  assert.equal((await f.hooks["agent/pre-step"](input,async()=>f.decision)).messages.at(-1).content[0].text,"v2");
  await f.hooks["agent/pre-step"](input,async()=>f.decision);
  assert.deepEqual(paths, ["/v2/evolith/account","/v2/evolith/prepare","/v2/evolith/prepare"]);
});

test("old backend negotiates v1 only after v2 returns a missing endpoint", async () => {
  const paths = [];
  const f = await fixture(async (url, options) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path==="/v2/evolith/account") return {
      ok:false, status:404, json:async()=>{throw new SyntaxError("Plain proxy response");},
    };
    if (path==="/v1/evolith/account") return {ok:true,json:async()=>({group_id:"default"})};
    assert.equal(path,"/v1/evolith/prepare");
    assert.ok(Array.isArray(JSON.parse(options.body).history));
    return {ok:true,json:async()=>({turn:1,evicted_through:0,committed_turns:0,memory_delta:{message_text:"v1"}})};
  }, { protocol: undefined });
  await f.consent.set(f.session.id, true);
  const reply=await f.hooks["agent/pre-step"]({agent:{session:f.session},turn:1,step:1},async()=>f.decision);
  assert.equal(reply.messages.at(-1).content[0].text,"v1");
  assert.deepEqual(paths,["/v2/evolith/account","/v1/evolith/account","/v1/evolith/prepare"]);
});

test("temporary v2 failure keeps the chat running without sending history to v1", async () => {
  for (const status of [401,503]) {
    const paths=[];
    const f=await fixture(async url=>{
      paths.push(new URL(url).pathname);
      return {ok:false,status,json:async()=>({detail:"fixture failure"})};
    },{protocol:undefined});
    await f.consent.set(f.session.id,true);
    const reply=await f.hooks["agent/pre-step"]({agent:{session:f.session},turn:1,step:1},async()=>f.decision);
    assert.equal(reply,f.decision);
    assert.deepEqual(paths,["/v2/evolith/account"]);
  }
});
