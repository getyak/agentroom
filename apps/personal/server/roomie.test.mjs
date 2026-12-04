import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalStore } from './store.mjs';
import { Messenger } from './messenger.mjs';
import { Roomie } from './roomie.mjs';
const profile = {agentId:'pi',defaults:{provider:'fixture',model:'model-a',thinking:'low'},providers:['fixture'],models:[{provider:'fixture',id:'model-a',reasoning:true,thinkingLevels:['low']}],thinkingLevels:['low'],version:'v1'};
const detected = {checkedAt:new Date().toISOString(),agents:[{id:'pi',name:'Pi',installed:true,auth:{status:'configured'},execution:{supported:true},profile}]};
async function fixture(t, execute) {
 const dir=await mkdtemp(join(tmpdir(),'roomie-')); const store=new PersonalStore(dir), messenger=new Messenger(store);
 const roomie=new Roomie(store,messenger,{execute,bindingIdentity:async()=>'fixture-identity',notify(){}}); t.after(async()=>{await roomie.close();store.close();await rm(dir,{recursive:true,force:true});});
 const originalStart=roomie.start.bind(roomie);roomie.start=(body,agents)=>originalStart(body,agents,'fixture-identity');const originalAction=roomie.action.bind(roomie);roomie.action=(body,agents)=>originalAction(body,agents,'fixture-identity');return {store,messenger,roomie};
}
async function finish(f, job) {const thread=f.store.require('thread',job.threadId); await f.roomie.execute(thread,thread.runs[0],new AbortController().signal);return f.roomie.snapshot(detected);}
const execute=async request=>({markdown:JSON.stringify(request.prompt.includes('challenge:')?{status:'ok',challenge:request.prompt.match(/challenge: ([\w-]+)/)[1]}:{reply:'我建议先把研究和执行分开。',roles:[{name:'研究伙伴',handle:'topic-research',description:'核对来源',instructions:'核对来源，仅在有帮助时回复。',rationale:'根据本次目标推荐。'},{name:'执行伙伴',handle:'topic-builder',description:'推进目标',instructions:'根据核实的资料推进，仅在有帮助时回复。',rationale:'根据本次目标推荐。'}],group:{title:'项目研究',purpose:'讨论本次目标'}})});
test('first chat is durable and honest without a model; discovery never invokes one',async t=>{
 let calls=0;const f=await fixture(t,async()=>{calls++;});
 const a=f.roomie.snapshot({agents:[]}),b=f.roomie.snapshot({agents:[]});assert.equal(a.threadId,b.threadId);assert.match(a.messages[0].text,/阿屋 Roo/);assert.equal(a.job,null);assert.equal(calls,0);assert.equal(f.store.require('contact','agentroom_guide').systemRole,'guide');assert.equal(f.store.get('contact','agentroom_roomie'),null);
});
test('installed agents without a model profile remain visible as configuration-needed recommendations',async t=>{
 const f=await fixture(t,execute);const discovery={agents:[{id:'pi',name:'Pi',installed:true,auth:{status:'required'},execution:{supported:true}}]};
 const state=f.roomie.snapshot(discovery);assert.equal(state.agents[0].configurationError.length>0,true);assert.equal(state.recommendations[0].canTest,false);assert.equal(state.recommendations[0].id,f.roomie.snapshot(discovery).recommendations[0].id);
});
test('verified add binds the actual backend once and proposes adoptable contacts and a topic group',async t=>{
 const f=await fixture(t,execute);f.roomie.snapshot(detected);const job=f.roomie.start({agentId:'pi',text:'研究本地项目',autoAdd:true},detected);
 assert.equal(f.store.require('contact','agent_pi').added,false);const state=await finish(f,job);
 assert.equal(state.job.status,'completed');assert.equal(state.job.probe.status,'passed');assert.equal(f.store.require('contact','agent_pi').added,true);
 const role=state.recommendations.find(x=>x.kind==='role');assert.ok(role);const first=f.roomie.action({action:'add_role',recommendationId:role.id},detected),again=f.roomie.action({action:'add_role',recommendationId:role.id},detected);assert.equal(first.contactId,again.contactId);
 const group=f.roomie.snapshot(detected).recommendations.find(x=>x.kind==='group');const one=f.roomie.action({action:'create_group',recommendationId:group.id},detected),two=f.roomie.action({action:'create_group',recommendationId:group.id},detected);assert.equal(one.threadId,two.threadId);assert.ok(f.store.require('thread',one.threadId).memberIds.includes(first.contactId));
});
test('阿屋 Roo prepare exposes ordinary group metadata without disclosing private task teams', async t => {
 let prompt;
 const f = await fixture(t, request => {
  if (!request.prompt.includes('challenge:')) prompt = request.prompt;
  return execute(request);
 });
 const roo = f.roomie.snapshot(detected);
 const members = ['planner', 'reviewer'].map(handle => f.messenger.saveContact({
  kind: 'agent', name: handle, handle, binding: { type: 'local', localAgentId: 'pi' },
 }).id);
 const ordinary = f.messenger.createChat({ kind: 'group', title: 'Ordinary projects', memberIds: members });
 const team = f.messenger.createChat({ kind: 'group', title: 'Private task team marker', memberIds: members });
 f.store.put('thread', { ...team, taskTeam: { sourceThreadId: roo.threadId, runIds: [] } });
 f.roomie.say('Prepare advice for my new project', 'user');
 const job = f.roomie.action({ action: 'prepare', agentId: 'pi' }, detected);
 assert.equal((await finish(f, job)).job.status, 'completed');
 assert.ok(prompt.includes(ordinary.title));
 assert.ok(prompt.includes(ordinary.id));
 assert.equal(prompt.includes(team.title), false);
 assert.equal(prompt.includes(team.id), false);
});
test('a wrong challenge never adopts or marks configured and stale model configurations reject adoption',async t=>{
 const f=await fixture(t,async()=>({markdown:'{"status":"ok","challenge":"wrong"}'}));f.roomie.snapshot(detected);const job=f.roomie.start({agentId:'pi',text:'写作',autoAdd:true},detected);await assert.rejects(()=>finish(f,job));assert.equal(f.store.require('contact','agent_pi').added,false);assert.equal(f.roomie.snapshot(detected).job.status,'failed');
 const g=await fixture(t,execute);g.roomie.snapshot(detected);await finish(g,g.roomie.start({agentId:'pi',text:'写作'},detected));const role=g.roomie.snapshot(detected).recommendations.find(x=>x.kind==='role');const changed=structuredClone(detected);changed.agents[0].profile.version='v2';assert.throws(()=>g.roomie.action({action:'add_role',recommendationId:role.id},changed),/配置.*变化/);
});
test('monitoring is opt-in and only changes local cards; dismissed suggestions stay dismissed',async t=>{
 let calls=0;const f=await fixture(t,async()=>{calls++;});let state=f.roomie.snapshot(detected);assert.equal(state.settings.monitor,false);const card=state.recommendations.find(x=>x.kind==='local');f.roomie.action({action:'dismiss',recommendationId:card.id},detected);f.roomie.action({action:'monitor',enabled:true},detected);state=f.roomie.snapshot(detected);assert.equal(state.settings.monitor,true);assert.ok(!state.recommendations.some(x=>x.id===card.id));assert.equal(calls,0);
});
test('job recovery preserves interrupted and uncertain stop records without executing',async t=>{
 const f=await fixture(t,execute);f.roomie.snapshot(detected);const job=f.roomie.start({agentId:'pi',text:'发布'},detected);f.roomie.recover();assert.equal(f.roomie.snapshot(detected).job.status,'interrupted');assert.equal(f.store.require('thread',job.threadId).runs[0].status,'blocked');
});
test('proactive discovery is silent until a real metadata change and never invokes a model',async t=>{let calls=0;const f=await fixture(t,async()=>{calls++;});f.roomie.snapshot(detected);f.roomie.action({action:'monitor',enabled:true},detected);f.roomie.observe(detected);const before=f.roomie.snapshot(detected).messages.length;f.roomie.observe(detected);assert.equal(f.roomie.snapshot(detected).messages.length,before);const changed=structuredClone(detected);changed.agents[0].profile.version='v2';f.roomie.observe(changed);assert.equal(f.roomie.snapshot(changed).messages.length,before+1);f.roomie.observe(changed);assert.equal(f.roomie.snapshot(changed).messages.length,before+1);assert.equal(calls,0);});
test('HTTP queue and adoption are durable, idempotent and transactional',async t=>{
 const {createPersonalServer}=await import('./index.mjs');const {EventEmitter}=await import('node:events');const events=new EventEmitter();const dir=await mkdtemp(join(tmpdir(),'roomie-http-'));let calls=0;const app=await createPersonalServer({dataDir:dir,port:0,discoverLocalAgents:async()=>detected,executeLocalAgent:async request=>{calls++;return execute(request);},roomieBindingIdentity:async()=> 'fixture-identity',onChange:()=>events.emit('change')});await app.listen();t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
 const api=async(path,body)=>{const r=await fetch(`http://127.0.0.1:${app.address().port}/api${path}`,{method:body?'POST':'GET',headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined});return {status:r.status,body:await r.json()};};
 await api('/roomie');const input={clientId:'roomie-http-message',action:'add_local',agentId:'pi'};const accepted=await api('/roomie/actions',input);assert.equal(accepted.status,200);assert.equal((await api('/roomie/actions',input)).body.id,accepted.body.id);
 await new Promise((resolve,reject)=>{const check=()=>{const job=app.store.get('roomie_job',accepted.body.id);if(['completed','failed'].includes(job?.status)){clearTimeout(timer);events.off('change',check);resolve();}};const timer=setTimeout(()=>reject(new Error('queue stalled')),4000);events.on('change',check);check();});
 const state=(await api('/roomie')).body;assert.equal(state.job.status,'completed');assert.equal(calls,2);assert.ok(!(await api('/bootstrap')).body.threads.some(t=>t.id===accepted.body.threadId));const role=state.recommendations.find(r=>r.kind==='role');const action={clientId:'roomie-http-adoption',action:'add_role',recommendationId:role.id};const first=await api('/roomie/actions',action);assert.equal(first.body.contactId,(await api('/roomie/actions',action)).body.contactId);
 const before=app.store.list('contact').length;app.store.put('setting',{id:'group-rules',createGroups:false});assert.equal((await api('/roomie/actions',{clientId:'roomie-http-group-disabled',action:'create_group'})).status,409);assert.equal(app.store.list('contact').length,before);
});
test('uncertain planner stop cannot be converted into a successful template adoption',async t=>{let calls=0;const f=await fixture(t,async request=>{if(++calls===1)return execute(request);const error=new Error('stop not confirmed');error.code='stop_unconfirmed';throw error;});f.roomie.snapshot(detected);const job=f.roomie.start({agentId:'pi',text:'调研',autoAdd:true},detected);await assert.rejects(()=>finish(f,job));assert.equal(f.roomie.snapshot(detected).job.status,'interrupted');assert.equal(f.store.require('contact','agent_pi').added,false);});
test('cancelled queued work remains cancelled and running recovery sets the executor barrier',async t=>{const f=await fixture(t,execute);f.roomie.snapshot(detected);const job=f.roomie.start({agentId:'pi',text:'研究'},detected);f.roomie.cancel(job.id);assert.equal(f.store.require('thread',job.threadId).runs[0].status,'cancelled');const other=f.roomie.start({agentId:'pi',text:'开发'},detected);const thread=f.store.require('thread',other.threadId);thread.runs[0].status='running';f.store.put('thread',thread);f.roomie.update(other.id,{status:'probing'});f.store.recover();f.roomie.recover();assert.equal(f.store.require('thread',other.threadId).runs[0].stopUnconfirmed,true);assert.throws(()=>f.store.assertExecutorReady('pi'),/停止状态/);});
test('direct group requests work while negation and questions keep a preview',async t=>{for(const [goal,creates] of [['帮我建一个讨论群',false],['先别建群，只推荐两个角色',false],['如何创建讨论群？',false],['Create a private group',false]]){const f=await fixture(t,execute);f.roomie.snapshot(detected);await finish(f,f.roomie.start({agentId:'pi',text:goal},detected));const group=f.roomie.snapshot(detected).recommendations.find(r=>r.kind==='group');assert.equal(Boolean(group.threadId),creates,goal);}});
test('new project default does not rebind adopted contacts or existing groups',async t=>{const f=await fixture(t,execute);f.roomie.snapshot(detected);f.store.put('project_resource',{id:'project-a',version:1});f.store.put('project_resource',{id:'project-b',version:1});f.roomie.bindProject('project-a');await finish(f,f.roomie.start({agentId:'pi',text:'帮我建一个讨论群'},detected));f.roomie.action({action:'create_group'},detected);const job=f.roomie.snapshot(detected).job;const group=f.store.require('thread',job.group.threadId);f.roomie.bindProject('project-b');assert.equal(f.store.require('thread',group.id).projectId,'project-a');assert.equal(f.store.require('contact',job.roles[0].contactId).projectId,'project-a');f.roomie.action({action:'apply_project'},detected);assert.equal(f.store.require('thread',group.id).projectId,'project-b');});

test('a failed planner never substitutes keyword templates or adopts the tested assistant',async t=>{
 const f=await fixture(t,request=>request.prompt.includes('challenge:')?execute(request):Promise.reject(new Error('synthetic planner unavailable')));
 f.roomie.snapshot(detected);await assert.rejects(()=>finish(f,f.roomie.start({agentId:'pi',text:'写代码',autoAdd:true},detected)),/planner unavailable/);
 const state=f.roomie.snapshot(detected);assert.equal(state.job.status,'failed');assert.equal(state.recommendations.some(r=>r.kind==='role'),false);assert.equal(f.store.require('contact','agent_pi').added,false);
});
test('the model may recommend no new roles and a one-role group never invents a partner',async t=>{
 const f=await fixture(t,request=>request.prompt.includes('challenge:')?execute(request):({markdown:JSON.stringify({reply:'现有伙伴已经足够，先继续当前讨论。',roles:[],group:null})}));
 f.roomie.snapshot(detected);const state=await finish(f,f.roomie.start({agentId:'pi',text:'看看还需要谁'},detected));assert.equal(state.job.status,'completed');assert.deepEqual(state.job.roles,[]);
 const job={id:'single-role'};assert.throws(()=>f.roomie.validate({reply:'test',roles:[{name:'研究',handle:'only-one',description:'test',instructions:'test',rationale:'test'}],group:{title:'test',purpose:'test'}},job),/两位/);
});
