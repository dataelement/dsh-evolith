import { join, dirname } from "node:path";
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { EvolithConsent } from "./evolith-consent.js";
import { GroupConfigStore } from "./group-config.js";
import { isTrustedRequest, sendJson, readJson } from "./web-api.js";
import { sessionEvents } from "./session-events.js";
import { messageText } from "./episode.js";
import { replacePrefix, constrainCompaction } from "./evolith-window.js";
import { VerifiedMemoryStore, verifiedMemoryTool, VERIFIED_MEMORY_INSTRUCTION, formatMemoryHeadings } from "./verified-memory.js";
const disabledError = () => Object.assign(new Error("Evolith已关闭，未发送数据"), { code: "EVOLITH_DISABLED" });
const sessionKind = header => header?.origin === "subagent" || header?.delegationDepth > 0 ? "subagent" : "main";

function hasPreviousBranchTurn(events, inheritedEventCount, turn) {
  let ownStart = inheritedEventCount;
  if (!Number.isSafeInteger(ownStart) || ownStart < 0) {
    const seedEnd = events.findLastIndex(event => event.type === "session/end-seed" && event.data?.inherited === true);
    if (seedEnd < 0) return false;
    ownStart = seedEnd + 1;
  }
  const previousTurn = events.findLastIndex(event => event.type === "turn/start" && event.data?.turn === turn - 1);
  return previousTurn >= ownStart;
}

function installEvolithBridge(ctx, config = {}, deps = {}) {
  const store = deps.store || new GroupConfigStore();
  const consent = deps.consent || new EvolithConsent(process.env.DSH_HOME ? join(process.env.DSH_HOME, "evolith-consent.json") : void 0);
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const degraded = new Map();
  let protocol = deps.protocol;
  let protocolProbe;
  const retries = new Map();
  const seeded = new Set();
  const sessionScopes = new Map();
  const prepareWaitMs = deps.prepareWaitMs ?? 5000;
  const logs = [], pending = /* @__PURE__ */ new Map(), views = /* @__PURE__ */ new Map(), outbox = new Map(), active = /* @__PURE__ */ new Map();
  const outboxPath = deps.outboxPath ?? (process.env.DSH_HOME ? join(process.env.DSH_HOME, "evolith-pending.json") : undefined);
  const verificationStore = deps.verificationStore || new VerifiedMemoryStore(deps.verificationPath ?? (process.env.DSH_HOME ? join(process.env.DSH_HOME, "evolith-verified-memory.json") : undefined));
  verificationStore.ready.catch(error);
  const verificationTools = new Map();
  let agentService;
  function rememberSession(id, header) {
    const scope = { kind: sessionKind(header), inheritsHistory: header?.isSeeded === true };
    sessionScopes.set(id, scope);
    return scope;
  }
  function acceptsSession(session) {
    const id = String(session.id);
    const scope = rememberSession(id, session.header);
    if (scope.kind === "subagent") discardSubagentJobs(id).catch(error);
    return scope.kind === "main";
  }
  function liveSession(id) {
    const sessions = ctx.get?.("sessions") ?? ctx.sessions;
    return sessions?.get?.(id) ?? agentService?.get?.(id)?.session;
  }
  async function sessionScopeForId(id) {
    if (sessionScopes.has(id)) return sessionScopes.get(id);
    const live = liveSession(id);
    const persistence = ctx.get?.("sessionPersistence") ?? ctx.sessionPersistence;
    const header = live?.header ?? (await persistence?.stat?.(id))?.header;
    if (!live && !header) return undefined;
    return rememberSession(id, header);
  }
  async function branchHistory(id) {
    const live = liveSession(id);
    if (live) return { events: sessionEvents(live), inheritedEventCount: live.inheritedEventCount };
    const query = ctx.get?.("sessionQuery") ?? ctx.sessionQuery;
    return query?.readSession?.(id);
  }
  async function discardSubagentJobs(id) {
    if (outbox.delete(id)) await persistOutbox();
  }
  async function syncVerificationTools(agent) {
    if (!agent?.session?.id || !acceptsSession(agent.session)) return;
    const id=String(agent.session.id);
    await ready;
    const enabled=await consent.enabled(id),current=verificationTools.get(id);
    if(current?.agent===agent&&enabled)return;
    if(current){current.dispose();verificationTools.delete(id);}
    if(!enabled)return;
    const tools=agent.ctx?.get?.('tools'),prompt=agent.ctx?.get?.('systemPrompt');
    if(!tools?.register||!prompt?.section)throw Error('当前DSH缺少会话工具或提示词服务，无法启用记忆使用记录工具');
    const unregister=tools.register(verifiedMemoryTool({agent,consent,store:verificationStore,owner:()=>consent.owner(),onError:error}));
    let removeInstruction;
    try{removeInstruction=prompt.section({name:'evolith:verified-memory-policy',order:900,text:VERIFIED_MEMORY_INSTRUCTION})}catch(e){unregister();throw e}
    const dispose=()=>{unregister();removeInstruction();};
    verificationTools.set(id,{agent,dispose});
    agent.ctx.effect(()=>dispose);
  }
  let outboxWrites = Promise.resolve();
  let connection = { serverUrl: config.serverUrl || "http://110.16.193.170:51030", apiToken: "" };
  consent.owner = () => createHash("sha256").update(connection.serverUrl + "\0" + connection.apiToken).digest("hex");
  const ready = store.loadConfig().then(async (saved) => {
    connection = { serverUrl: saved.serverUrl || connection.serverUrl, apiToken: saved.apiToken || "" };
    if (outboxPath) {
      try {
        const data = JSON.parse(await readFile(outboxPath, "utf8"));
        if (data.owner === consent.owner()) {
          for (const [id, jobs] of data.queues || []) outbox.set(id, jobs);
        }
      } catch (e) { if (e.code !== "ENOENT") throw e; }
    }
  });
  ready.then(async () => {
    if (protocol !== 1) {
      await consent.ready;
      for (const id of outbox.keys()) resumeOutbox(id);
    }
  }).catch(error);
  consent.ready.catch(error);
  ctx.inject(['agents'], scoped=>{
    if(!scoped.agents?.list)return;
    agentService=scoped.agents;
    scoped.on('agent/created',({agent})=>{syncVerificationTools(agent).catch(error)},{global:true});
    scoped.on('agent/disposed',({agent})=>{const id=String(agent.session.id),current=verificationTools.get(id);if(current?.agent===agent){current.dispose();verificationTools.delete(id)}},{global:true});
    scoped.effect(()=>{for(const agent of agentService.list())syncVerificationTools(agent).catch(error);return()=>{for(const entry of verificationTools.values())entry.dispose();verificationTools.clear()}});
  });

  function persistOutbox() {
    if (!outboxPath) return Promise.resolve();
    const op = outboxWrites.catch(() => {}).then(async () => {
      await mkdir(dirname(outboxPath), {recursive: true, mode: 0o700});
      const temporary = outboxPath + "." + randomUUID() + ".tmp";
      const snapshot = JSON.stringify({version: 1, owner: consent.owner(), queues: [...outbox]});
      await writeFile(temporary, snapshot, {mode: 0o600});
      await rename(temporary, outboxPath);
    });
    outboxWrites = op;
    return op;
  }
  function error(e) {
    if (e?.code === "EVOLITH_DISABLED") return;
    logs.push({ at: (/* @__PURE__ */ new Date()).toISOString(), message: String(e?.message || e).replaceAll(connection.apiToken || "\0", "[REDACTED]") });
    if (logs.length > 200) logs.shift();
  }
  async function request(path, body, id, signal, version = protocol) {
    await ready;
    if (id && (sessionScopes.get(id)?.kind === "subagent" || !await consent.enabled(id))) throw disabledError();
    if (!connection.apiToken.trim()) {
      throw Object.assign(new Error("未填写 Evolith 记忆访问密钥。请前往「设置 → 记忆」，填写访问密钥并保存，再点击「检查连接」后重试。这不是聊天模型的 API 密钥。"),
        { code: "EVOLITH_KEY_REQUIRED" });
    }
    const controller = new AbortController();
    if (id) {
      if (!active.has(id)) active.set(id, /* @__PURE__ */ new Set());
      active.get(id).add(controller);
    }
    try {
      const response = await fetchImpl(connection.serverUrl + "/v" + version + "/evolith/" + path, {
        method: body ? "POST" : "GET",
        headers: { authorization: "Bearer " + connection.apiToken, ...body ? { "content-type": "application/json" } : {} },
        ...body ? { body: JSON.stringify(body) } : {},
        signal: AbortSignal.any([AbortSignal.timeout(6e5), controller.signal, ...(signal ? [signal] : [])])
      });
      if (response.status === 401) {
        throw Object.assign(new Error("Evolith 记忆访问密钥无效或已过期。请前往「设置 → 记忆」，更新访问密钥并保存，再点击「检查连接」后重试。这不是聊天模型的 API 密钥。"),
          { status: 401 });
      }
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw Object.assign(new Error(data.detail || data.error || "Memory HTTP " + response.status),
          { status: response.status });
      }
      return response.json();
    } catch (e) {
      if (id && controller.signal.aborted && !await consent.enabled(id)) throw disabledError();
      throw e;
    } finally {
      if (id) active.get(id)?.delete(controller);
    }
  }
  async function selectProtocol(id, signal) {
    await ready;
    if (id && !await consent.enabled(id)) throw disabledError();
    if (protocol) return protocol;
    if (!protocolProbe) {
      const owner = consent.owner();
      const doProbe = async () => {
        let version = 2;
        try {
          const account = await request("account", undefined, undefined, AbortSignal.timeout(2000), 2);
          if (account.protocol !== 2) throw new Error("Evolith 服务没有返回有效的 v2 协议信息。");
        } catch (e) {
          // Fallback is reserved for a genuinely absent v2 endpoint.
          if (e.status !== 404 && e.status !== 405) throw e;
          await request("account", undefined, undefined, AbortSignal.timeout(2000), 1);
          version = 1;
        }
        if (consent.owner() !== owner) throw disabledError();
        protocol = version;
        return version;
      };
      const task = doProbe();
      protocolProbe = task;
      const clear = () => { if (protocolProbe === task) protocolProbe = undefined; };
      task.then(clear, clear);
    }
    return signal ? waitForMemory(protocolProbe, signal) : protocolProbe;
  }
  async function resumeOutbox(id) {
    const kind = (await sessionScopeForId(id).catch(error))?.kind;
    if (kind === "subagent") {
      await discardSubagentJobs(id).catch(error);
      return;
    }
    // An unopened session may not yet be available from DSH's storage service.
    if (kind !== "main") return;
    try {
      const version = await selectProtocol(id);
      if (version === 2) {
        drain(id, "history");
        drain(id, "feedback");
      } else {
        drain(id);
      }
    } catch (e) {
      error(e);
      const retryKey = id + "|discovery";
      if (e.code !== "EVOLITH_DISABLED" && e.code !== "EVOLITH_KEY_REQUIRED" && e.status !== 401
          && !retries.has(retryKey) && outbox.get(id)?.length) {
        const timer = setTimeout(() => {
          retries.delete(retryKey);
          resumeOutbox(id);
        }, 2000);
        timer.unref?.();
        retries.set(retryKey, timer);
      }
    }
  }
  function history(session) {
    let turn = 0;
    const out = [];
    for (const e of sessionEvents(session)) {
      if (e.type === "turn/start") turn = e.data.turn;
      if (!["user/message", "assistant/message", "tool/result"].includes(e.type) || e.surfaceOp && e.surfaceOp !== "append" && e.surfaceOp.op !== "append") continue;
      const message = typeof session.deriveEventMessage === "function" ? session.deriveEventMessage(e) : e.data?.message || e.data;
      if (e.type === "user/message" && message?.source?.kind !== "user") continue;
      const mid = String(message?.id || "");
      if (mid.startsWith("dsh-interval-memory:") || mid.startsWith("dsh-window-pruned:")) continue;
      const text = messageText(message);
      if (text) out.push({ turn, role: e.type === "user/message" ? "user" : e.type === "tool/result" ? "tool" : "assistant", content: text });
    }
    return out;
  }
  function emptyTurns(session, publicHistory, through) {
    const populated=new Set(publicHistory.map(message=>message.turn));
    // Only native, ended turns with no public content are certified empty.
    // Missing event ranges and in-flight turns are never guessed to be empty.
    return [...new Set(sessionEvents(session).filter(event=>event.type==='turn/end'&&Number.isInteger(event.data?.turn)&&event.data.turn>0&&event.data.turn<=through&&!populated.has(event.data.turn)).map(event=>event.data.turn))].sort((a,b)=>a-b);
  }
  ctx.inject(["compaction"], (scoped) => scoped.effect(() => constrainCompaction(scoped.compaction, {enabled:async (id,session)=>acceptsSession(session)&&!degraded.has(id)&&await consent.enabled(id)}, (id,e)=>{error(e);degraded.set(id,{at:new Date().toISOString(),message:e.message})})));
  function drain(id, lane = "all") {
    const key = id + "|" + lane;
    if (pending.has(key)) return pending.get(key);
    const version = protocol;
    const v2Only = (job) => job.path === "weak-feedback" ||
      (job.path === "expose" && Array.isArray(job.body.delivery_ids));
    const use = (job) => (version !== 1 || !v2Only(job))
      && (lane === "all" || (lane === "history") === (job.path === "complete"));
    const work = (async () => {
      const queue = outbox.get(id) || [];
      let branchSnapshot;
      for (let job; (job = queue.find(use)); ) {
        if (!await consent.enabled(id)) return;
        await persistOutbox();
        // Old outboxes may contain a branch's first feedback before this check existed.
        let canSend = true;
        if (job.path === "weak-feedback" && !job.ownPreviousTurn && sessionScopes.get(id)?.inheritsHistory) {
          branchSnapshot ??= branchHistory(id).catch(error);
          const snapshot = await branchSnapshot;
          canSend = Array.isArray(snapshot?.events) &&
            hasPreviousBranchTurn(snapshot.events, snapshot.inheritedEventCount, job.body.turn);
        }
        if (outbox.get(id) !== queue) return;
        const jobVersion = job.path === "expose" && !v2Only(job) ? 1 : version;
        try {
          if (canSend) await request(job.path, job.body, id, undefined, jobVersion);
        } catch (e) {
          if (jobVersion !== 2 || job.path !== "expose" ||
              e.status !== 409 || e.message !== "Unknown memory delivery") throw e;
          error(new Error("Evolith 已跳过失效的记忆曝光回执，后续反馈将继续同步。"));
        }
        if (outbox.get(id) !== queue) return;
        queue.splice(queue.indexOf(job), 1);
        await persistOutbox();
      }
    })();
    pending.set(key, work);
    work.then(async () => {
      pending.delete(key);
      if (outbox.get(id)?.some(use) && await consent.enabled(id)) drain(id, lane);
    }, errorValue => {
      pending.delete(key);
      error(errorValue);
      if (protocol === 2 && !retries.has(key) && outbox.get(id)?.some(use)) {
        const timer = setTimeout(async () => {
          retries.delete(key);
          if (await consent.enabled(id)) drain(id, lane);
        }, 2000);
        timer.unref?.();
        retries.set(key, timer);
      }
    }).catch(error);
    return work;
  }
  function enqueue(id, path, body) {
    if (!outbox.has(id)) outbox.set(id, []);
    outbox.get(id).push(path === "weak-feedback" ? { path, body, ownPreviousTurn: true } : { path, body });
    // Persist even during version negotiation or an older in-flight job.
    if (protocol !== 1) persistOutbox().catch(error);
    if (protocol === 2) drain(id, path === "complete" ? "history" : "feedback");
    else if (protocol === 1) drain(id);
    else resumeOutbox(id);
  }

  function queueCompleted(session, id, turn) {
    const visible = history(session).filter(m => m.turn > 0 && m.turn <= turn);
    const empty = new Set(emptyTurns(session, visible, turn));
    const grouped = new Map();
    for (const m of visible) {
      if (!grouped.has(m.turn)) grouped.set(m.turn, []);
      grouped.get(m.turn).push(m);
    }
    if (!grouped.has(turn)) empty.add(turn);
    if (!seeded.has(id)) {
      // Replay previous history in bounded batches once per loaded session.
      const previous = [...new Set([...grouped.keys(), ...empty])].filter(t => t < turn).sort((a,b) => a-b);
      for (let start = 0; start < previous.length; start += 8) {
        const batch = previous.slice(start, start + 8);
        enqueue(id, "complete", { session_id: id, turn: batch.at(-1),
          history: batch.flatMap(t => grouped.get(t) ?? []), empty_turns: batch.filter(t => empty.has(t)) });
      }
      seeded.add(id);
    }
    enqueue(id, "complete", { session_id: id, turn, history: grouped.get(turn) ?? [],
      empty_turns: empty.has(turn) ? [turn] : [] });
  }

  function visibleDeliveries(session, id, deliveryId) {
    const ownerPrefix = "dsh-interval-memory:v2:" + consent.owner() + ":";
    const sessionHash = createHash("sha256").update(id).digest("hex");
    const prefix = ownerPrefix + sessionHash + ":";
    const legacyMarker = deliveryId && ownerPrefix + deliveryId;
    const ids = new Set();
    for (const seq of session.surface?.nodes || []) {
      const message = typeof session.eventAt === "function" && session.deriveEventMessage?.(session.eventAt(seq));
      const marker = message?.id;
      if (marker?.startsWith(prefix)) ids.add(marker.slice(prefix.length));
      // A pre-upgrade marker is only attributable when prepare confirms this exact delivery.
      else if (legacyMarker && marker === legacyMarker) ids.add(deliveryId);
    }
    return { prefix, ids: [...ids].slice(-19) };
  }
  function waitForMemory(work,signal) {
    return new Promise((resolve,reject)=>{
      const abort=()=>{signal.removeEventListener('abort',abort);reject(new Error("后台记忆同步已超时，本轮继续对话。"))};
      if(signal.aborted){abort();return;}
      signal.addEventListener('abort',abort,{once:true});
      work.then(value=>{signal.removeEventListener('abort',abort);resolve(value)},e=>{signal.removeEventListener('abort',abort);reject(e)});
    });
  }
  async function afterPending(id,signal) {
    // Preserve feedback ordering, but release this preparation at its deadline.
    const current = pending.get(id + "|all");
    if (current) await waitForMemory(current.catch(()=>{}),signal);
    if(signal.aborted)throw new Error("后台记忆同步已超时，本轮继续对话。");
    if(outbox.get(id)?.length)await waitForMemory(drain(id),signal);
  }
  ctx.on("agent/pre-step", async ({ agent, turn, step }, next) => {
    const decision = await next(), id = String(agent.session.id);
    if (decision.kind !== "enter" || step !== 1 || !acceptsSession(agent.session)) return decision;
    let live=true,timer;
    const deadline=new AbortController();
    views.delete(id);
    const prepare=async()=>{
      await consent.ready;
      if (!live || consent.sessions[id]?.enabled !== true) return decision;
      await ready;
      if (!live || !await consent.enabled(id)) return decision;
      const admitted = decision.messages.filter((m) => m.source?.kind === "user").map(messageText).filter(Boolean);
      if (!admitted.length) return decision;
      if(agentService)await syncVerificationTools(agent);
      const owner = consent.owner();
      const version = await selectProtocol(id, deadline.signal);
      if (!live || owner !== consent.owner() || !await consent.enabled(id)) return decision;
      const payload = { session_id: id, turn, query: admitted.join("\n\n") };
      if (version === 1) {
        await afterPending(id,deadline.signal);
        if(!live)return decision;
        payload.history = history(agent.session);
        payload.empty_turns = emptyTurns(agent.session,payload.history,turn-1);
      } else if (turn > 1 && (!agent.session.header?.isSeeded ||
          hasPreviousBranchTurn(sessionEvents(agent.session), agent.session.inheritedEventCount, turn))) {
        // Feedback is a background write. Retrieval doesn't wait for it or complete.
        enqueue(id, "weak-feedback", payload);
      }
      const state = await request("prepare", payload, id, deadline.signal, version);
      if (!live || owner !== consent.owner() || !await consent.enabled(id)) return decision;
      if (state.evicted_through > state.committed_turns) throw new Error("服务端尚未提交历史，拒绝移出窗口");
      if (state.evicted_through > 0 || version === 1) {
        if (!ctx.tokenMeter) throw new Error("当前DSH缺少tokenMeter服务，未移动会话窗口");
        replacePrefix(agent.session, ctx.tokenMeter, state);
      }
      const delta = state.memory_delta;
      let memoryId = "dsh-interval-memory:" + turn + ":" + randomUUID();
      let append = Boolean(delta?.message_text);
      state.protocol = version;
      if (version === 2) {
        const visible = visibleDeliveries(agent.session, id, delta?.delivery_id);
        append = append && Boolean(delta?.delivery_id) && !visible.ids.includes(delta.delivery_id);
        if (append) {
          memoryId = visible.prefix + delta.delivery_id;
          visible.ids.push(delta.delivery_id);
        }
        state.delivery_ids = visible.ids;
      }
      views.set(id, state);degraded.delete(id);
      return append ? { ...decision, messages: [...decision.messages, {
        id: memoryId,
        role: "user",source: { kind: "user" },content: [{ type: "text", text: formatMemoryHeadings(delta.message_text) }]
      }] } : decision;
    };
    try {
      return await Promise.race([prepare(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("Evolith 等待超时，本轮保留当前上下文继续运行；记忆同步在后台处理。")),prepareWaitMs)})]);
    } catch (e) {
      live=false;deadline.abort();views.delete(id);
      if (e?.code !== "EVOLITH_DISABLED") {
        error(e);
        degraded.set(id,{turn,at:new Date().toISOString(),message:String(e.message||e).replaceAll(connection.apiToken||"\0","[REDACTED]")});
      }
      return decision;
    } finally {live=false;clearTimeout(timer);}
  }, { global: true });
  ctx.on("session/event", (session, event) => {
    try {
    if (!acceptsSession(session)) return;
    const id = String(session.id);
    if (event.type === "assistant/message" && (event.data?.usage || event.data?.message?.source?.provider) && views.has(id)) {
      const view = views.get(id);
      const receipt = { session_id: id, turn: view.turn, event_id: String(event.seq ?? event.data.id) };
      if (view.protocol === 2) {
        if (!view.delivery_ids?.length || view.exposed) return;
        receipt.delivery_ids = view.delivery_ids;
        view.exposed = true;
      }
      enqueue(id, "expose", receipt);
      return;
    }
    if (event.type !== "turn/end" || consent.sessions[id]?.enabled !== true) return;
    if (protocol !== 1) {
      queueCompleted(session, id, event.data.turn);
      return;
    }
    const publicHistory=history(session);
    enqueue(id, "complete", {
      session_id: id,
      turn: event.data.turn,
      history: publicHistory,
      empty_turns: emptyTurns(session,publicHistory,event.data.turn),
      memory_generation: views.get(id)?.memory_generation
    });
    } catch(e) {error(e);}
  }, { global: true });
  ctx.inject(["webServer"], (web) => web.effect(() => web.webServer.register({ kind: "prefix", path: "/dsh-memory-bridge", handler: async (req, res) => {
    if (!isTrustedRequest(req, req.method !== "GET")) return sendJson(res, 403, { error: "Request rejected" });
    try {
      await ready;
      const url = new URL(req.url, "http://127.0.0.1"), path = url.pathname.slice("/dsh-memory-bridge/".length);
      if (path === "manager/verified-memory" && req.method === "GET") {
        const id=url.searchParams.get('session_id');
        if(typeof id!=='string'||!id||id.length>256)return sendJson(res,400,{error:'Invalid session ID'});
        if((await sessionScopeForId(id))?.kind==="subagent")return sendJson(res,200,{enabled:false,records:[],usage_source:'actor_reported_helpfulness'});
        return sendJson(res,200,{enabled:await consent.enabled(id),records:await verificationStore.list(consent.owner(),id),usage_source:'actor_reported_helpfulness'});
      }
      if (path === "status" && req.method === "GET") return sendJson(res, 200, { server: { url: connection.serverUrl, token_configured: !!connection.apiToken }, errors: logs });
      if (path === "manager/registry" && req.method === "PUT") {
        const b = await readJson(req);
        await store.saveServerUrl(b.server_url);
        if (b.api_token?.trim()) await store.saveApiToken(b.api_token.trim());
        const s = await store.loadConfig();
        if (s.serverUrl !== connection.serverUrl || s.apiToken !== connection.apiToken) {
          for (const set of active.values()) for (const c of set) c.abort();
          await consent.ready;
          for (const id of Object.keys(consent.sessions)) await consent.resetForConnection(id);
          for(const entry of verificationTools.values())entry.dispose();
          verificationTools.clear();
          views.clear();degraded.clear();seeded.clear();
          for (const timer of retries.values()) clearTimeout(timer);
          retries.clear();
          protocol = deps.protocol;
          protocolProbe = undefined;
          outbox.clear();
          await persistOutbox();
        }
        connection = { serverUrl: s.serverUrl, apiToken: s.apiToken };
        return sendJson(res, 200, { saved: true });
      }
      if (path === "manager/client-error" && req.method === "POST") {
        const b = await readJson(req);
        error(String(b.message || "客户端错误").slice(0, 4e3));
        return sendJson(res, 200, { saved: true });
      }
      if (path === "manager/check" && req.method === "POST") {
        const version = await selectProtocol();
        const account = await request("account", undefined, undefined, undefined, version);
        return sendJson(res, 200, { ...account, protocol: version });
      }
      if (path === "manager/evolith") {
        const id = url.searchParams.get("session_id");
        if (!id || id.length > 256) return sendJson(res, 400, { error: "Invalid session ID" });
        if ((await sessionScopeForId(id))?.kind === "subagent") return sendJson(res, 200, { enabled: false, warning: null });
        if (req.method === "GET") return sendJson(res, 200, { enabled: await consent.enabled(id), warning: degraded.get(id) || null });
        if (req.method === "PUT") {
          const b = await readJson(req);
          const saved = await consent.set(id, b.enabled);
          if (!b.enabled) {
            for (const c of active.get(id) || []) c.abort();
            views.delete(id);degraded.delete(id);
            outbox.delete(id);seeded.delete(id);
            await persistOutbox();
          }
          if(agentService?.get){const agent=agentService.get(id);if(agent)await syncVerificationTools(agent);}
          return sendJson(res, 200, saved);
        }
      }
      return sendJson(res, 404, { error: "Not found" });
    } catch (e) {
      error(e);
      return sendJson(res, 400, { error: e.message });
    }
  } }), "Evolith local controls"));
  return { consent, ready, logs, degraded, request, history, emptyTurns, verificationStore, syncVerificationTools };
}
export {
  installEvolithBridge
};
