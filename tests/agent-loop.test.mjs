import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAgentLoop } from '../dist/server/agent-loop.js';
import { readOllamaConfig } from '../dist/server/config.js';
import { ExecutionControl } from '../dist/server/lifecycle.js';
const def = { type: 'function', function: { name:'get_task',description:'Read current issue',parameters:{type:'object',properties:{},additionalProperties:false} } };
const call=(overrides={})=>({id:'call_1',type:'function',function:{name:'get_task',arguments:'{}'},...overrides});
const toolResponse=(calls=[call()])=>({data:{choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:calls}}],usage:{prompt_tokens:10,completion_tokens:5}}});
const final=(text='Task context read.')=>({data:{choices:[{finish_reason:'stop',message:{content:text}}],usage:{prompt_tokens:7,completion_tokens:2}}});
async function fixture(responses, opts={}) {
  const controller=new ExecutionControl({},2000); const actions=[],sent=[],invoked=[],usage=[];
  try {
    const result=await runAgentLoop({config:readOllamaConfig({EXECUTION_MODE:'paperclip_agent',BASE_URL:'http://127.0.0.1:11434/v1',PAPERCLIP_BASE_URL:'http://127.0.0.1:3100',MODEL:'fixture'}),prompt:'Inspect issue',providers:[{definitions:[def],invoke:async(name,args)=>{invoked.push({name,args});return opts.result??{id:'TASK-1',title:'Original task'}}}],clients:{complete:async(body)=>{sent.push(structuredClone(body));return responses.shift()}},control:controller,secrets:opts.secrets??[],actions,onUsage:u=>usage.push(u)});
    return {result,actions,sent,invoked,usage};
  } catch(error) {return {error,actions,sent,invoked,usage};} finally{controller.dispose()}
}
test('agent executes structured calls, preserves tool ID and totals usage', async()=>{
  const x=await fixture([toolResponse(),final()]); assert.equal(x.invoked.length,1);assert.equal(x.sent.length,2);assert.deepEqual(x.result.usage,{inputTokens:17,outputTokens:7});assert.equal(x.sent[1].messages.at(-1).tool_call_id,'call_1');assert.match(x.sent[1].messages.at(-1).content,/Original task/);assert.match(x.result.text,/no confirmed Paperclip write/);
});
test('no fake execution from tool-like model prose',async()=>{const x=await fixture([final(JSON.stringify(call()))]);assert.equal(x.invoked.length,0);assert.match(x.result.text,/no confirmed Paperclip write/);});
test('unknown tool in a batch blocks ALL executions',async()=>{const x=await fixture([toolResponse([call(),call({id:'bad',function:{name:'shell',arguments:'{}'}})])]);assert.equal(x.invoked.length,0);assert.equal(x.error.code,'AGENT_UNKNOWN_TOOL');});
test('unknown tool arguments fail before any invocation',async()=>{const x=await fixture([toolResponse([call({function:{name:'get_task',arguments:'{"issueId":"other"}'}})])]);assert.equal(x.invoked.length,0);assert.equal(x.error.code,'AGENT_UNKNOWN_TOOL_ARGUMENT');});
test('duplicate call id fails closed before re-execution',async()=>{const x=await fixture([toolResponse(),toolResponse()]);assert.equal(x.invoked.length,1);assert.equal(x.error.code,'AGENT_INVALID_TOOL_CALL');});
test('confirmed receipt and unknown outcomes distinguished',async()=>{const x=await fixture([toolResponse(),final()],{result:{success:true,persistence:'confirmed',agentId:'a1',approvalId:'p1',status:'pending_approval'}});assert.equal(x.actions[0].approvalId,'p1');assert.match(x.result.text,/1 confirmed Paperclip write/);const y=await fixture([toolResponse(),final()],{result:{success:false,persistence:'unknown'}});assert.equal(y.sent.length,1);assert.equal(y.error.code,'AGENT_TOOL_OPERATION_FAILED');assert.equal(y.actions[0].persistence,'unknown');});
test('agent mode is trusted configuration only',()=>{assert.equal(readOllamaConfig({},[{EXECUTION_MODE:'paperclip_agent'}]).executionMode,'inference');assert.throws(()=>readOllamaConfig({EXECUTION_MODE:'unrestricted'}));});
