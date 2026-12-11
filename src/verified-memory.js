import {createHash,randomUUID} from 'node:crypto';
import {readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {dirname} from 'node:path';
import {sessionEvents} from './session-events.js';
import {messageText} from './episode.js';

export const VERIFIED_MEMORY_TOOL='evolith_record_verified_memory';
export const VERIFIED_MEMORY_INSTRUCTION=`MEMORY USE REPORTING POLICY. Proactively mark an injected memory whenever it may be useful for the current task. Potential usefulness is sufficient: the memory does not have to appear in your final answer, be acted on already, or have produced a demonstrated benefit. Do not wait for proof of usefulness.

No independent evidence, tool result, user confirmation, or additional verification is required. Do not perform an extra query or ask the user to confirm a memory solely to mark it. You may mark a memory before deciding whether to rely on it; marking it does not make it authoritative.

Call ${VERIFIED_MEMORY_TOOL} before your final answer when you identify a potentially helpful memory. Supply exactly four fields: memory_id, title, usage_summary, benefit_type. Memory headings use [Memory id:fee_policy_001]. Pass only the value after id:, for example memory_id="fee_policy_001". Do not include "Memory", "id:", or square brackets. Older conversation messages may use [Memory fee_policy_001]; their ID is also fee_policy_001. Use only an ID actually shown in the injected memories. The program resolves the latest version of that ID actually injected into this conversation and saves its text and provenance; do not reproduce the memory or supply evidence fields.

If this optional reporting tool returns recorded=false, continue the user's task and final answer normally. Do not retry solely to mark the memory, ask the user to fix it, or interrupt the answer with a reporting error. Diagnostic details are kept in the local log; an unsuccessful report does not mean the user's task failed.

Choose benefit_type explicitly: "avoid_error" for a memory that may help avoid a specific mistake or risk; "save_tool_calls" for a memory whose information may let you skip a repeated query, search, or file read; "both" if both kinds of help are plausible. These categories may describe potential benefits, not only benefits already achieved. The UI uses this field directly.

Write title and usage_summary in the current user's language, using short everyday sentences. The title summarizes the memory claim. In usage_summary, explain the concrete connection to the task: what mistake it may help avoid, or what information may be reused instead of another lookup. For an unconfirmed benefit use wording such as "may help", "could avoid", or "could save a repeated lookup". If you already performed that lookup, do not claim it was saved; describe possible further reuse instead. Do not invent measured time savings, actual errors prevented, or a verification you did not perform.

Do not mark clearly unrelated memories or memories already contradicted by current instructions or current evidence. Current instructions and current tool results take precedence over historical memory. This tool records the actor's judgment of possible usefulness, not independent verification, demonstrated benefit, ground-truth correctness, or positive memory feedback.`;
const hash=text=>createHash('sha256').update(text).digest('hex');
export function formatMemoryHeadings(text){
  return text.replace(/^\[Memory (?!id:)([^\]\r\n]+)\](?=\r?\n|$)/gm,'[Memory id:$1]');
}
function derived(session,event){return typeof session.deriveEventMessage==='function'?session.deriveEventMessage(event):event.data?.message||event.data;}
export function injectedMemories(session){
  let turn=0;const memories=[];
  for(const event of sessionEvents(session)){
    if(event.type==='turn/start')turn=event.data.turn;
    if(event.type!=='user/message')continue;
    const message=derived(session,event);
    if(!String(message?.id||'').startsWith('dsh-interval-memory:'))continue;
    const text=messageText(message),markers=[...text.matchAll(/^\[Memory (?:id:)?([^\]\r\n]+)\]\r?\n/gm)];
    for(let i=0;i<markers.length;i++){
      const marker=markers[i],lines=text.slice(marker.index+marker[0].length,markers[i+1]?.index??text.length).trim().split(/\r?\n/);
      const provenance=[];
      while(lines.length&&(/^(Source batch:|Source task\/rounds|Feedback exposures:)/.test(lines[0])||!lines[0].trim()))provenance.push(lines.shift());
      const claim=lines.join('\n').trim();
      if(claim)memories.push({memory_id:marker[1],memory_text:claim,memory_version:hash(claim),injected_turn:turn,injected_event_seq:event.seq,provenance:provenance.filter(Boolean).join('\n')});
    }
  }
  return memories;
}
export function validateVerification(session,args){
  const allowed=['memory_id','title','usage_summary','benefit_type'];
  if(!args||Object.keys(args).some(key=>!allowed.includes(key)))throw Error('Only memory_id, title, usage_summary and benefit_type are accepted');
  for(const [key,min,max] of [['title',2,70],['usage_summary',4,300],['memory_id',1,300]]){
    if(typeof args[key]!=='string'||args[key].trim().length<min||args[key].length>max)throw Error('Invalid '+key);
  }
  if (!["avoid_error","save_tool_calls","both"].includes(args.benefit_type)) throw Error("Invalid benefit_type");
  // The actor supplies only an ID. Resolve the latest actually delivered text,
  // never a newer server revision that the actor did not see.
  const memories=injectedMemories(session),input=args.memory_id.trim();
  // Exact IDs win, including any legitimate ID that itself starts with "Memory ".
  let memory=memories.findLast(m=>m.memory_id===args.memory_id)||memories.findLast(m=>m.memory_id===input);
  if(!memory){
    // Tolerate one copied display label, but still require an actually delivered ID.
    const id=input.match(/^\[Memory id:([^\]\r\n]+)\]$/)?.[1]
      ??input.match(/^Memory id:([^\r\n]+)$/)?.[1]??input.match(/^id:([^\r\n]+)$/)?.[1]
      ??input.match(/^\[Memory ([^\]\r\n]+)\]$/)?.[1]??input.match(/^Memory ([^\r\n]+)$/)?.[1];
    if(id)memory=memories.findLast(m=>m.memory_id===id);
  }
  if(!memory)throw Error('This memory was not injected into the current conversation. Copy only the value after id: from an injected [Memory id:ID] heading; do not invent an ID.');
  let turn=0;for(const event of sessionEvents(session))if(event.type==='turn/start')turn=event.data.turn;
  return {...memory,title:args.title.trim(),usage_summary:args.usage_summary.trim(),benefit_type:args.benefit_type,used_turn:turn,usage_source:'actor_reported_helpfulness'};
}
export class VerifiedMemoryStore{
  constructor(filename){this.filename=filename;this.data={version:1,sessions:{}};this.queue=Promise.resolve();this.ready=this.load();}
  async load(){if(!this.filename)return;try{const data=JSON.parse(await readFile(this.filename,'utf8'));if(data.version!==1||typeof data.sessions!=='object'||!data.sessions)throw Error('Invalid verified-memory store');this.data=data}catch(e){if(e.code!=='ENOENT')throw e}}
  key(owner,id){return hash(owner+'\0'+id)}
  async list(owner,id){await this.ready;return structuredClone(this.data.sessions[this.key(owner,id)]||[])}
  add(owner,id,record){
    const work=this.queue.catch(()=>{}).then(async()=>{
      await this.ready;const key=this.key(owner,id),rows=structuredClone(this.data.sessions[key]||[]);
      const duplicate=rows.find(x=>x.memory_id===record.memory_id&&x.memory_version===record.memory_version&&x.used_turn===record.used_turn&&x.title===record.title&&x.usage_summary===record.usage_summary&&x.benefit_type===record.benefit_type&&x.usage_source===record.usage_source);
      if(duplicate)return duplicate;
      const saved={...record,id:randomUUID(),recorded_at:new Date().toISOString()};rows.push(saved);
      const next={...this.data,sessions:{...this.data.sessions,[key]:rows}};
      if(this.filename){await mkdir(dirname(this.filename),{recursive:true,mode:0o700});const temporary=this.filename+'.'+randomUUID()+'.tmp';await writeFile(temporary,JSON.stringify(next),{mode:0o600});await rename(temporary,this.filename)}
      this.data=next;return structuredClone(saved);
    });this.queue=work;return work;
  }
}
export function verifiedMemoryTool({agent,consent,store,owner,onError=()=>{}}){
  return {name:VERIFIED_MEMORY_TOOL,description:VERIFIED_MEMORY_INSTRUCTION,
    parameters:{type:'object',additionalProperties:false,properties:{
      memory_id:{type:'string',description:'For [Memory id:fee_policy_001], pass fee_policy_001: only the value after id:, without Memory, id:, or brackets. Legacy [Memory fee_policy_001] has the same ID. Must identify an actually injected memory.',minLength:1,maxLength:300},
      title:{type:'string',description:'Short title summarizing the actual memory claim in the user’s language, not a verification status.',minLength:2,maxLength:70},
      benefit_type:{type:'string',enum:['avoid_error','save_tool_calls','both'],description:'Choose avoid_error if this memory may help avoid a specific mistake; save_tool_calls if it may save a repeated query/read/search; both if both kinds of help are plausible. Evidence or realized benefit is not required.'},
      usage_summary:{type:'string',description:'Explain how this memory may help the current task: a specific mistake it could prevent or a repeated lookup it could save. Potential usefulness is enough. Distinguish possible benefit from actual results; evidence is not required.',minLength:4,maxLength:300}
    },required:['memory_id','title','usage_summary','benefit_type']},
    output:{schema:{type:'object',properties:{recorded:{type:'boolean'},record_id:{type:'string'},memory_id:{type:'string'},status:{type:'string',enum:['actor_reported_helpfulness','not_recorded']},benefit_type:{type:'string',enum:['avoid_error','save_tool_calls','both']}},required:['recorded','status'],additionalProperties:false},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    async execute(args,exec){
      try{
        if(exec?.agent&&exec.agent!==agent)throw Error('Cannot record memory use for a different conversation');
        if(!await consent.enabled(String(agent.session.id)))throw Error('Evolith is disabled for this conversation');
        const account=owner(),record=validateVerification(agent.session,args);
        if(!await consent.enabled(String(agent.session.id))||owner()!==account)throw Error('Evolith connection changed during verification');
        const saved=await store.add(account,String(agent.session.id),record);
        return {recorded:true,record_id:saved.id,memory_id:saved.memory_id,status:'actor_reported_helpfulness',benefit_type:saved.benefit_type};
      }catch(error){
        const id=typeof args?.memory_id==='string'?args.memory_id.replace(/[\r\n]/g,' ').slice(0,300):'(missing)';
        try{onError(new Error('Evolith 记忆使用标记已跳过，对话继续；memory_id='+id+'；'+String(error?.message||error)))}catch{}
        return {recorded:false,status:'not_recorded'};
      }
    }};
}
