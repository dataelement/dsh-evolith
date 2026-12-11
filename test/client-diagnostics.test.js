import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';

async function fixture(errors=[]){
 let definition,Settings,cursor=0;const listeners=new Map(),calls=[];
 const react={createElement:(type,props,...children)=>({type,props:props||{},children}),
  useState(initial){const index=cursor++;return[index===2?{errors}:initial,()=>{}]},useEffect(){}};
 runInNewContext(await readFile(new URL('../client.js',import.meta.url),'utf8'),{
  window:{__ModuleLoader__:{load:value=>definition=value},addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:name=>listeners.delete(name)},
  document:{createElement:()=>({dataset:{},remove(){}}),head:{appendChild(){}}},
  fetch:async(url,options)=>{calls.push({url,body:JSON.parse(options.body)});return{ok:true,json:async()=>({saved:true})}}
 });
 definition.factory(name=>name==='react'?react:{}).apply({effect:fn=>fn(),locale:{register(){},bind:()=>()=>''},
  slots:{inject:(_,fn)=>fn(),register:(options,component)=>{if(options.id==='memory-bridge')Settings=component}}});
 const text=node=>node&&typeof node==='object'?node.children.flat(Infinity).map(text).join(''):String(node??'');
 return{listeners,calls,render:()=>{cursor=0;return text(Settings())}};
}

test('browser layout notifications are retained and labeled separately from memory errors',async()=>{
 const messages=['ResizeObserver loop completed with undelivered notifications.','ResizeObserver loop limit exceeded','Evolith 等待超时','This memory was not injected into the current conversation'];
 const f=await fixture(messages.map(message=>({at:'2026-01-01T00:00:00Z',message})));
 const text=f.render();
 assert.match(text,/本地诊断日志/);
 for(const message of messages)assert.ok(text.includes(message));
 assert.equal((text.match(/\[界面布局提示\]/g)||[]).length,2);
 assert.equal((text.match(/\[错误\]/g)||[]).length,2);
 assert.match(text,/不代表记忆请求失败/);
});
test('global browser errors and rejected promises are still captured without suppressing them',async()=>{
 const f=await fixture();let prevented=false;
 f.listeners.get('error')({message:'ResizeObserver loop completed with undelivered notifications.',preventDefault(){prevented=true}});
 f.listeners.get('unhandledrejection')({reason:new Error('Real client failure'),preventDefault(){prevented=true}});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.calls.length,2);assert.equal(prevented,false);
 assert.equal(f.calls[0].body.message,'ResizeObserver loop completed with undelivered notifications.');
 assert.equal(f.calls[1].body.message,'Real client failure');
});
