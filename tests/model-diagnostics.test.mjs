import assert from "node:assert/strict";
import test from "node:test";
import axios from "axios";
import {createServerAdapter} from "../dist/index.js";
import {parseModelCatalog,readModelMemory} from "../dist/server/model-discovery.js";
import {RuntimeMetrics} from "../dist/server/runtime-metrics.js";

const adapter=createServerAdapter();
const modelConfig={BASE_URL:"http://127.0.0.1:11434/v1",PAPERCLIP_BASE_URL:"http://127.0.0.1:3100",MODEL:"model:latest",API_KEY:"fake-provider-secret",ENABLE_PAPERCLIP_ACTIONS:false};
async function mock(fn,work) {
  const old=axios.defaults.adapter;
  const requests=[];
  axios.defaults.adapter=async c=>{
    requests.push(c);
    const data=await fn(c,typeof c.data==="string"?JSON.parse(c.data):c.data);
    return {config:c,status:data?.httpStatus??200,headers:{},data:data?.httpStatus?data.body:data};
  };
  try {return {value:await work(),requests}} finally {axios.defaults.adapter=old}
}
const final=(content="ok",usage={prompt_tokens:12,completion_tokens:4})=>({choices:[{finish_reason:"stop",message:{content}}],usage});
const runContext=()=>({runId:"diagnostic",agent:{id:"agent",companyId:"company",name:"Test",adapterConfig:{}},config:modelConfig,authToken:"fake-run-token",runtime:{sessionId:null,sessionParams:null,sessionDisplayId:null},context:{prompt:"Say ok"},onLog:async()=>{}});

test("model catalog is sorted, deduplicated and strips unsafe or secret identifiers",()=>{
  assert.deepEqual(parseModelCatalog({data:[{id:"z:latest"},{id:"a:2b"},{id:"a:2b"},{id:"bad<script>"},{id:"https://bad.example"},{id:"fake-provider-secret"},{id:42}]},["fake-provider-secret"]),[{id:"a:2b",label:"a:2b"},{id:"z:latest",label:"z:latest"}]);
  assert.deepEqual(parseModelCatalog({data:[]},[]),[]);
  assert.throws(()=>parseModelCatalog({data:{}},[]));
  assert.throws(()=>parseModelCatalog({data:[{id:"<invalid>"}]},[]));
  assert.throws(()=>parseModelCatalog({data:Array(4097).fill({id:"a"})},[]));
});
test("factory model discovery uses process defaults and explicit refresh returns current inventory",async()=>{
  const saved={BASE_URL:process.env.BASE_URL,API_KEY:process.env.API_KEY};
  Object.assign(process.env,{BASE_URL:modelConfig.BASE_URL,API_KEY:modelConfig.API_KEY});
  try {
    let n=0;
    const {value,requests}=await mock(()=>({data:[{id:++n===1?"first:latest":"new:latest"}]}),async()=>[await adapter.listModels(),await adapter.refreshModels()]);
    assert.equal(value[0][0].id,"first:latest");assert.equal(value[1][0].id,"new:latest");
    assert.equal(requests.length,2);
    for(const request of requests) {
      assert.equal(request.url,modelConfig.BASE_URL+"/models");
      assert.equal(request.method,"get");
      assert.equal(request.headers.Authorization,"Bearer fake-provider-secret");
      assert.equal(request.headers["X-Paperclip-Run-Id"],undefined);
      assert.equal(request.maxRedirects,0);assert.equal(request.maxContentLength,1048576);
    }
    const fallback=await mock(()=>({httpStatus:302,body:{}}),()=>adapter.listModels());
    assert.ok(fallback.value.every(x=>x.label.includes("unverified suggestion")));
    const empty=await mock(()=>({data:[]}),()=>adapter.refreshModels());
    assert.deepEqual(empty.value,[]);
  } finally {for(const [key,value] of Object.entries(saved)) if(value===undefined) delete process.env[key];else process.env[key]=value}
});
test("explicit environment check verifies actual structured tool use and reports local memory",async()=>{
  let step=0;
  const {value,requests}=await mock((c,b)=>{
    if(c.url.endsWith("/models"))return {data:[{id:"model:latest"}]};
    if(c.url.endsWith("/api/ps"))return {models:[{name:"model:latest",size:6000,size_vram:4000,context_length:4096},{name:"other",size:99,size_vram:0}]};
    if(++step===1)return {choices:[{finish_reason:"tool_calls",message:{tool_calls:[{type:"function",id:"probe",function:{name:"read_probe_code",arguments:"{}"}}]}}],usage:{prompt_tokens:10,completion_tokens:2}};
    return final(JSON.parse(b.messages.at(-1).content).code);
  },()=>adapter.testEnvironment({companyId:"company",adapterType:"ollama_local",config:{...modelConfig,EXECUTION_MODE:"paperclip_agent"}}));
  assert.equal(value.status,"pass");assert.equal(step,2);
  assert.ok(value.checks.some(x=>x.code==="ollama_tool_probe"));
  const metrics=JSON.parse(value.checks.find(x=>x.code==="ollama_probe_metrics").detail);
  assert.deepEqual(metrics.reportedTokens,{input:22,output:6,complete:true});assert.equal(metrics.model.requests,2);
  assert.deepEqual(JSON.parse(value.checks.find(x=>x.code==="ollama_model_memory").detail),{sizeBytes:6000,vramBytes:4000,contextLength:4096});
  assert.ok(requests.every(x=>x.headers["X-Paperclip-Run-Id"]===undefined));
});
test("remote compatible gateway is never queried at a guessed native path; failed catalog is nonfatal",async()=>{
  const {value,requests}=await mock(c=>c.url.endsWith("/models")?{httpStatus:404,body:{error:"not supported"}}:final(),()=>adapter.testEnvironment({companyId:"company",adapterType:"ollama_local",config:{...modelConfig,BASE_URL:"https://model.invalid/gateway/v1"}}));
  assert.equal(value.status,"pass");
  assert.deepEqual(requests.map(x=>x.url),["https://model.invalid/gateway/v1/chat/completions","https://model.invalid/gateway/v1/models"]);
  assert.match(value.checks.find(x=>x.code==="ollama_model_catalog").message,/unavailable/);
});
test("memory is only reported for exactly one matching model and valid resource data",()=>{
  assert.equal(readModelMemory({models:[{name:"other",size:10,size_vram:5}]},"model"),undefined);
  assert.equal(readModelMemory({models:[{name:"model:latest",size:10,size_vram:20}]},"model"),undefined);
  assert.equal(readModelMemory({models:[{name:"model:latest",size:10,size_vram:5},{name:"model",size:10,size_vram:5}]},"model"),undefined);
  assert.deepEqual(readModelMemory({models:[{name:"model:latest",size:10,size_vram:5}]},"model"),{sizeBytes:10,vramBytes:5});
});
test("normal execution collects runtime metrics without extra requests",async()=>{
  const logs=[];const ctx=runContext();ctx.onLog=async(_s,t)=>logs.push(t);
  const {value,requests}=await mock(()=>final(),()=>adapter.execute(ctx));
  assert.equal(value.exitCode,0);assert.equal(requests.length,1);
  const metrics=value.resultJson.runtimeDiagnostics;
  assert.equal(metrics.model.requests,1);assert.equal(metrics.model.responses,1);assert.equal(metrics.paperclip.requests,0);
  assert.deepEqual(metrics.reportedTokens,{input:12,output:4,complete:true});
  assert.ok(metrics.adapterProcessRssBytes>0);assert.ok(metrics.durationMs>=0);
  assert.ok(logs.some(x=>x.includes("runtime diagnostics")));assert.equal(logs.at(-1),"ok");
  assert.ok(!JSON.stringify(metrics).includes("fake-"));
});
test("failure records safe reason and does not invent usage or resource claims",async()=>{
  const {value,requests}=await mock(()=>{const e=Error("DNS fake-provider-secret");e.code="ENOTFOUND";throw e},()=>adapter.execute(runContext()));
  assert.equal(value.exitCode,1);assert.equal(requests.length,1);
  const metrics=value.resultJson.runtimeDiagnostics;
  assert.equal(metrics.model.lastFailure,"DNS");assert.equal(metrics.model.failures,1);
  assert.equal(metrics.reportedTokens,null);assert.equal(metrics.outputTokensPerModelSecond,null);
  assert.ok(!JSON.stringify(metrics).includes("fake-provider-secret"));
});
test("partial usage is distinguished from a complete token count; no provider timings are invented",()=>{
  const m=new RuntimeMetrics();
  m.observe({service:"model",elapsedMs:1000,success:true,data:{usage:{prompt_tokens:10,completion_tokens:5}}});
  m.observe({service:"model",elapsedMs:500,success:true,data:{usage:{prompt_tokens:-5,completion_tokens:1}}});
  m.observe({service:"paperclip",elapsedMs:10,success:true,data:{usage:{prompt_tokens:100,completion_tokens:100}}});
  const s=m.snapshot();
  assert.deepEqual(s.reportedTokens,{input:10,output:5,complete:false});
  assert.equal(s.outputTokensPerModelSecond,null);
  assert.equal(s.paperclip.responses,1);
});

test("operator CLI exercises three independent tool round trips against a synthetic loopback server",async()=>{
  const {createServer}=await import("node:http");
  const {spawn}=await import("node:child_process");
  const nonces=[];let requests=0;const paths=[];
  const server=createServer(async(req,res)=>{
    paths.push(req.url);
    let payload;
    if(req.url==="/v1/models") payload={data:[{id:"fixture:latest"}]};
    else if(req.url==="/api/ps") payload={models:[{name:"fixture:latest",size:100,size_vram:0}]};
    else if(req.url==="/v1/chat/completions"){
      const chunks=[];for await(const c of req)chunks.push(c);
      const body=JSON.parse(Buffer.concat(chunks).toString());
      requests++;
      if(requests%2===1) payload={choices:[{finish_reason:"tool_calls",message:{tool_calls:[{type:"function",id:"probe",function:{name:"read_probe_code",arguments:"{}"}}]}}]};
      else {const code=JSON.parse(body.messages.at(-1).content).code;nonces.push(code);payload=final(code);}
    } else {res.statusCode=404;payload={error:"unexpected route"}}
    res.setHeader("Content-Type","application/json");res.end(JSON.stringify(payload));
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  try {
    const base=`http://127.0.0.1:${server.address().port}/v1`;
    const env={...process.env,BASE_URL:base,API_KEY:"",PAPERCLIP_BASE_URL:"http://127.0.0.1:3100"};
    const child=spawn(process.execPath,["scripts/model-check.mjs","fixture:latest"],{env,stdio:["ignore","pipe","pipe"]});
    let stdout="",stderr="";child.stdout.on("data",s=>stdout+=s);child.stderr.on("data",s=>stderr+=s);
    const code=await new Promise((resolve,reject)=>{child.on("error",reject);child.on("exit",resolve)});
    assert.equal(code,0,stderr);const result=JSON.parse(stdout);
    assert.equal(result.passed,3);assert.equal(requests,6);assert.equal(new Set(nonces).size,3);
    assert.ok(paths.every(x=>["/v1/models","/v1/chat/completions","/api/ps"].includes(x)));
    const bad=spawn(process.execPath,["scripts/model-check.mjs","missing:latest"],{env,stdio:"ignore"});
    assert.equal(await new Promise((resolve,reject)=>{bad.on("error",reject);bad.on("exit",resolve)}),1);
    assert.equal(requests,6);
  }finally{ server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));}
});
