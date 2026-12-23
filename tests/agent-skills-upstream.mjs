// Explicit upstream integration fixture test, not part of npm test. Supply a
// local copy of v2026.1221.0's public skills/ tree; no network access here.
// PAPERCLIP_TEST_PINNED_SKILLS=/path/to/paperclip/skills node --test tests/agent-skills-upstream.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadSkillContext } from '../dist/server/skills.js';
const names = ['paperclip','paperclip-board','paperclip-converting-plans-to-tasks','paperclip-create-agent','para-memory-files'];
const key = name => `paperclipai/paperclip/${name}`;
const readAll = async (ctx, skill, relativePath) => {
  let offset=0, collected='';
  for(let i=0;i<30;i++) {
    const result=await ctx.read(skill,relativePath,offset);
    const more=/\n\n\[More content; next offset: (\d+)\]$/.exec(result);
    collected+=more?result.slice(0,more.index):result;
    if(!more)return collected;
    const next=Number(more[1]); assert.ok(next>offset); offset=next;
  }
  throw Error('too many chunks');
};
test('read actual original Paperclip core skill documents and references from a pinned local upstream fixture',async()=>{
  const root=process.env.PAPERCLIP_TEST_PINNED_SKILLS;
  assert.ok(root&&path.isAbsolute(root),'Set PAPERCLIP_TEST_PINNED_SKILLS to an absolute v2026.1221.0 skills checkout');
  const entries=names.map(name=>({key:key(name),runtimeName:name,source:path.join(root,name),sourceStatus:'available'}));
  const ctx=await loadSkillContext({paperclipRuntimeSkills:entries,paperclipSkillSync:{desiredSkills:names.map(key)}});
  for(const name of names){
    const expected=await readFile(path.join(root,name,'SKILL.md'),'utf8');
    assert.ok(expected.includes(`name: ${name}`));
    assert.equal(await readAll(ctx,key(name),'SKILL.md'),expected);
  }
  for(const [name,ref] of [['paperclip','references/issue-documents.md'],['paperclip-create-agent','references/draft-review-checklist.md']])
    assert.equal(await readAll(ctx,key(name),ref),await readFile(path.join(root,name,ref),'utf8'));
  const limited=await loadSkillContext({paperclipRuntimeSkills:entries,paperclipSkillSync:{desiredSkills:[]}});
  await assert.rejects(limited.read(key('paperclip-create-agent')), /NOT_ENABLED/);
});
