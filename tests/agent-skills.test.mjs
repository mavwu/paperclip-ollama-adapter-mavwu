import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, link, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { listSkills, syncSkills, loadSkillContext } from '../dist/server/skills.js';

const OP = 'paperclipai/paperclip/paperclip';
const HIRE = 'paperclipai/paperclip/paperclip-create-agent';
function agent(config) { return { adapterType: 'ollama_local', agentId:'agent', companyId:'company', config }; }
function entry(key, source, options = {}) { return { key, runtimeName: key.split('/').at(-1), source, sourceStatus: 'available', versionId:'v1', ...options }; }
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'paperclip-skill-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const op = path.join(root,'paperclip'), hire = path.join(root,'hire');
  await mkdir(path.join(op,'references'),{recursive:true}); await mkdir(hire);
  await writeFile(path.join(op,'SKILL.md'),'Official heartbeat instructions');
  await writeFile(path.join(op,'references','api.md'),'Official API reference');
  await writeFile(path.join(hire,'SKILL.md'),'Authorized hire instructions');
  return { root, op, hire };
}
test('list and sync are host scoped, ephemeral, honor desired keys and mandatory legacy operational skill', async t => {
  const {op,hire}=await fixture(t);
  const config={paperclipRuntimeSkills:[entry(OP,op), entry(HIRE,hire)],paperclipSkillSync:{desiredSkills:[]}};
  const snap=await listSkills(agent(config));
  assert.equal(snap.supported,true); assert.equal(snap.mode,'ephemeral');
  assert.deepEqual(snap.desiredSkills,[OP]);
  assert.equal(snap.entries.find(e=>e.key===OP).state,'configured');
  assert.equal(snap.entries.find(e=>e.key===HIRE).state,'available');
  assert.equal(snap.entries.find(e=>e.key===OP).readOnly,true);
  const updated=await syncSkills(agent(config),[HIRE,'unknown/skill']);
  assert.equal(updated.entries.find(e=>e.key===HIRE).desired,true);
  assert.equal(updated.entries.find(e=>e.key==='unknown/skill').state,'missing');
  assert.deepEqual(config.paperclipSkillSync.desiredSkills,[]);
});
test('agent loads host authorized original skill and reference only; hiring skill explicitly disabled', async t => {
  const {op,hire}=await fixture(t);
  const ctx=await loadSkillContext({paperclipRuntimeSkills:[entry(OP,op),entry(HIRE,hire)],paperclipSkillSync:{desiredSkills:[]}});
  assert.match(ctx.manifest,/installed, not enabled/);
  assert.equal(await ctx.read(OP),'Official heartbeat instructions');
  assert.equal(await ctx.read(OP,'references/api.md'),'Official API reference');
  await assert.rejects(ctx.read(HIRE),/NOT_ENABLED/);
  await assert.rejects(ctx.read('paperclip'),/NOT_ENABLED/);
});
test('explicit empty or absent host assignment does not discover repository/global skills',async()=>{
  for(const config of [{},{paperclipRuntimeSkills:[]}]){
    const ctx=await loadSkillContext(config); assert.match(ctx.manifest,/No company skill/); await assert.rejects(ctx.read(OP),/NOT_ENABLED/);
  }
});
test('missing optional skills stay unavailable; required source cannot silently be skipped',async t=>{
  const {root,op}=await fixture(t); const missing=path.join(root,'missing');
  const optional=await loadSkillContext({paperclipRuntimeSkills:[entry(OP,op),entry(HIRE,missing,{sourceStatus:'missing'})],paperclipSkillSync:{desiredSkills:[HIRE]}});
  assert.match(optional.manifest,/enabled but unavailable/); await assert.rejects(optional.read(HIRE),/NOT_ENABLED/);
  await assert.rejects(loadSkillContext({paperclipRuntimeSkills:[entry(OP,missing)]}),/REQUIRED_SKILL_UNAVAILABLE/);
  await assert.rejects(loadSkillContext({paperclipRuntimeSkills:[entry(HIRE,missing,{required:true})]}),/REQUIRED_SKILL_UNAVAILABLE/);
});
test('rejects relative root, duplicate keys, malformed metadata, and model traversal',async t=>{
  const {root,op}=await fixture(t);
  for(const bad of [[entry(OP,'../test')],[entry(OP,op),entry(OP,op)],[entry(OP,op,{runtimeName:'../x'})]]) await assert.rejects(loadSkillContext({paperclipRuntimeSkills:bad}),/INVALID_SKILL_CONFIG/);
  const ctx=await loadSkillContext({paperclipRuntimeSkills:[entry(OP,op)]});
  for(const bad of ['../hire/SKILL.md','/etc/passwd','references/../SKILL.md','references\\api.md','./SKILL.md','references//api.md','x\0y'])await assert.rejects(ctx.read(OP,bad),/INVALID_SKILL_PATH/);
  for(const bad of [-1,1.1,99999999])await assert.rejects(ctx.read(OP,'SKILL.md',bad),/INVALID_SKILL_OFFSET/);
  await assert.rejects(ctx.read(root),/NOT_ENABLED/);
});
test('symbolic link files and folders cannot escape materialized skill root',async t=>{
  const {root,op,hire}=await fixture(t);
  await symlink(path.join(hire,'SKILL.md'),path.join(op,'escaped.md'));
  await symlink(hire,path.join(op,'outside'),'dir');
  await link(path.join(hire,'SKILL.md'),path.join(op,'hardcoded.md'));
  const ctx=await loadSkillContext({paperclipRuntimeSkills:[entry(OP,op)]});
  for(const bad of ['escaped.md','outside/SKILL.md','hardcoded.md'])await assert.rejects(ctx.read(OP,bad),/UNAVAILABLE_OR_UNSAFE/);
});
test('UTF-8 bounded reads use offsets and reject binary / oversized files',async t=>{
  const {op}=await fixture(t);
  const text='A'.repeat(11999)+'😀'+'B'.repeat(5000);
  await writeFile(path.join(op,'SKILL.md'),text);
  await writeFile(path.join(op,'binary.md'),Buffer.from([0xff,0xfe]));
  await writeFile(path.join(op,'huge.md'),'x'.repeat(256*1024+1));
  const ctx=await loadSkillContext({paperclipRuntimeSkills:[entry(OP,op)]});
  const first=await ctx.read(OP); assert.match(first,/next offset: 11999/);
  const second=await ctx.read(OP,'SKILL.md',11999); assert.equal(second,'😀'+'B'.repeat(5000));
  for(const bad of ['binary.md','huge.md'])await assert.rejects(ctx.read(OP,bad),/UNAVAILABLE_OR_UNSAFE/);
});

test('managed instructions are anchored to server instance and run agent, not arbitrary external paths',async t=>{
  const {root,op}=await fixture(t);
  const {loadManagedInstructions}=await import('../dist/server/skills.js');
  const oldHome=process.env.PAPERCLIP_HOME, oldInstance=process.env.PAPERCLIP_INSTANCE_ID;
  process.env.PAPERCLIP_HOME=root; process.env.PAPERCLIP_INSTANCE_ID='test';
  t.after(()=>{if(oldHome===undefined)delete process.env.PAPERCLIP_HOME;else process.env.PAPERCLIP_HOME=oldHome;if(oldInstance===undefined)delete process.env.PAPERCLIP_INSTANCE_ID;else process.env.PAPERCLIP_INSTANCE_ID=oldInstance});
  const managed=path.join(root,'instances','test','companies','company','agents','agent','instructions');
  await mkdir(managed,{recursive:true}); await writeFile(path.join(managed,'AGENTS.md'),'Real agent instructions');
  const identity={id:'agent',companyId:'company'};
  const cfg={instructionsBundleMode:'managed',instructionsRootPath:managed,instructionsFilePath:path.join(managed,'AGENTS.md'),instructionsEntryFile:'AGENTS.md'};
  assert.equal(await loadManagedInstructions(cfg,identity),'Real agent instructions');
  await writeFile(path.join(managed,'HEARTBEAT.md'),'Managed reference');
  assert.equal(await loadManagedInstructions(cfg,identity,undefined,{relativePath:'HEARTBEAT.md'}),'Managed reference');
  await assert.rejects(loadManagedInstructions(cfg,identity,undefined,{relativePath:'../other.md'}),/MANAGED_INSTRUCTIONS_UNAVAILABLE/);
  assert.equal(await loadManagedInstructions({},identity),'');
  for(const bad of [{...cfg,instructionsBundleMode:'external'},{...cfg,instructionsRootPath:op,instructionsFilePath:path.join(op,'SKILL.md')},{...cfg,instructionsFilePath:path.join(op,'SKILL.md')},{...cfg,instructionsEntryFile:'../AGENTS.md'}])await assert.rejects(loadManagedInstructions(bad,identity),/MANAGED_INSTRUCTIONS_UNAVAILABLE/);
  await assert.rejects(loadManagedInstructions(cfg,{...identity,id:'other'}),/MANAGED_INSTRUCTIONS_UNAVAILABLE/);
  const workRoot=path.join(path.dirname(managed),'file-sync','runs','run-1','live');
  await mkdir(workRoot,{recursive:true}); await writeFile(path.join(workRoot,'AGENTS.md'),'Current run chat copy');
  const copy={...cfg,instructionsFilePath:path.join(workRoot,'AGENTS.md')};
  assert.equal(await loadManagedInstructions(copy,identity,'run-1'),'Current run chat copy');
  await assert.rejects(loadManagedInstructions(copy,identity,'run-2'),/MANAGED_INSTRUCTIONS_UNAVAILABLE/);
  await assert.rejects(loadManagedInstructions(copy,identity),/MANAGED_INSTRUCTIONS_UNAVAILABLE/);
  await assert.rejects(loadManagedInstructions(copy,{...identity,companyId:'other'},'run-1'),/MANAGED_INSTRUCTIONS_UNAVAILABLE/);

  await rm(path.join(managed,'AGENTS.md'));await symlink(path.join(op,'SKILL.md'),path.join(managed,'AGENTS.md'));
  await assert.rejects(loadManagedInstructions(cfg,identity),/MANAGED_INSTRUCTIONS_UNAVAILABLE/);
});
