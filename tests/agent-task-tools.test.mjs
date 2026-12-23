import { strict as assert } from 'node:assert';
import test from 'node:test';
import { createTaskTools } from '../dist/server/agent-task-tools.js';
const ids = { agent: '00000000-0000-4000-8000-000000000001', company: '00000000-0000-4000-8000-000000000002', run: '00000000-0000-4000-8000-000000000003', issue: '00000000-0000-4000-8000-000000000004', other: '00000000-0000-4000-8000-000000000005' };
function fixture() {
  const ctx = { authToken: 'fixture-secret-token', runId: ids.run, agent: { id: ids.agent, companyId: ids.company }, config: {}, context: { paperclipIssue: { id: ids.issue } } };
  const self = { id: ids.agent, companyId: ids.company, status: 'running', name: 'worker', adapterConfig: { apiKey: 'other-secret' } };
  const run = { id: ids.run, companyId: ids.company, agentId: ids.agent, status: 'running', scopeKind: 'issue', issueId: ids.issue };
  const issue = { id: ids.issue, companyId: ids.company, title: 'Current task', identifier: 'T-1', status: 'in_progress', description: 'Do work. Authorization: Bearer fixture-secret-token', raw: 'never included' };
  const calls = [];
  const wrap = (name, data) => (...args) => { calls.push([name,...args]); return Promise.resolve({data}); };
  const clients = { getSelf:wrap('self',self),getRun:wrap('run',run),getIssue:wrap('issue',issue), getInboxLite:wrap('inbox',[issue]),listAgents:wrap('agents',[self,{...self,id:ids.other,companyId:ids.other}]) };
  return {ctx,self,run,issue,calls,clients};
}
test('only fixed read-only tools, no model supplied IDs', async () => {
  const f=fixture(), tools=createTaskTools(f.ctx,f.clients);
  assert.deepEqual(tools.definitions.map(x=>x.function.name), ['get_agent_identity','get_task_context','list_my_tasks','list_agents']);
  for (const def of tools.definitions) assert.equal(def.function.parameters.additionalProperties,false);
  await assert.rejects(tools.invoke('get_task_context',{issueId:ids.other}),/arguments/);
  await assert.rejects(tools.invoke('hire_agent',{}),/Unknown/);
  assert.deepEqual(f.calls,[]);
});
test('task reads use authenticated identity and verified active issue; sensitive raw fields omitted', async()=>{
  const f=fixture(), tools=createTaskTools(f.ctx,f.clients);
  const result=await tools.invoke('get_task_context',{});
  assert.deepEqual(f.calls,[['self'],['run',ids.run],['issue',ids.issue]]);
  assert.equal(result.task.id,ids.issue); assert.equal(result.readOnly,true);
  assert.ok(!JSON.stringify(result).includes('fixture-secret-token'));
  assert.ok(!JSON.stringify(result).includes('never included'));
});
test('roster restricted to current company and projected',async()=>{
  const f=fixture(), r=await createTaskTools(f.ctx,f.clients).invoke('list_agents',{});
  assert.deepEqual(f.calls,[['self'],['run',ids.run],['agents',ids.company]]);
  assert.equal(r.agents.length,1); assert.ok(!JSON.stringify(r).includes('other-secret'));
});
test('compact inbox uses current identity only and bounds large result',async()=>{
  const f=fixture(); f.clients.getInboxLite=async()=>({data:Array.from({length:50},()=>f.issue)});
  const r=await createTaskTools(f.ctx,f.clients).invoke('list_my_tasks',{});
  assert.equal(r.tasks.length,40); assert.equal(r.truncated,true); assert.ok(!JSON.stringify(r).includes('description'));
});
test('no authentication means no reads',async()=>{
  const f=fixture();delete f.ctx.authToken;
  await assert.rejects(createTaskTools(f.ctx,f.clients).invoke('list_agents',{}),/failed/);
  assert.deepEqual(f.calls,[]);
});
test('identity mismatch, scoped actor, cancelled run, and mismatched issue never fetch target',async()=>{
  for(const mutate of [f=>f.self.companyId=ids.other,f=>f.self.keyScope={kind:'skill_test'},f=>f.run.status='cancelled',f=>f.run.issueId=ids.other,f=>f.ctx.context.issueId=ids.other]){
    const f=fixture();mutate(f);await assert.rejects(createTaskTools(f.ctx,f.clients).invoke('get_task_context',{}),/failed/); assert.ok(!f.calls.some(x=>x[0]==='issue'));
  }
});
test('malformed response errors cannot leak service detail',async()=>{
  const f=fixture(); f.clients.getSelf=async()=>{throw new Error('api token fixture-secret-token')};
  await assert.rejects(createTaskTools(f.ctx,f.clients).invoke('get_agent_identity',{}),error=>!error.message.includes('fixture-secret-token'));
});
