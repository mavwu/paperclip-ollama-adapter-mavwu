import { randomUUID, createHash } from 'node:crypto';
import type { AdapterExecutionContext } from '@paperclipai/adapter-utils';
import type { OllamaConfig } from './config.js';
import type { ServiceClients } from './http.js';
import type { AgentTools } from './agent-loop.js';
import type { ExecutionControl } from './lifecycle.js';
import { errorHttpStatus, redactKnownSecrets } from './diagnostics.js';
import { WriteRequestError } from './http.js';
import { executionError } from './lifecycle.js';
const KEY = 'ollama-task-result-v1';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const obj=(v:unknown):Record<string,unknown>=>v && typeof v==='object' && !Array.isArray(v) ? v as Record<string,unknown> : {};
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const fail=(reason:string,persistence='not_attempted')=>({success:false,reason,persistence});

export function createSubmitTools(ctx: AdapterExecutionContext, config: OllamaConfig, clients: ServiceClients, control: ExecutionControl, secrets: readonly string[]): AgentTools {
  // Explicitly experimental: old host write races are not certified fixed. This tool is
  // unavailable by default; use only with a verified isolated, compatible host.
  const scopeId=obj(ctx.context.paperclipIssue).id;
  const issueId=scopeId ?? ctx.context.issueId;
  const eligible=config.enablePaperclipActions && config.delegationStorage==='paperclip_documents_v1' && typeof issueId==='string' && UUID.test(issueId) && !(scopeId && ctx.context.issueId && scopeId!==ctx.context.issueId);
  const definitions:AgentTools['definitions']=eligible?[{type:'function',function:{name:'paperclip_submit_task_result',description:'Submit your completed research or work evidence on this assigned issue for human review. Never use for an incomplete task, or to claim work you did not verify. One submission per issue; no automatic retry.',parameters:{type:'object',properties:{comment:{type:'string',maxLength:10000,description:'Summary, evidence, verification and remaining limitations'}},required:['comment'],additionalProperties:false}}}]:[];
  async function ownership(){
    control.check();
    if(!eligible || !ctx.authToken || ![ctx.runId,ctx.agent.id,ctx.agent.companyId].every(v=>typeof v==='string'&&UUID.test(v)))throw Error('INVALID_RUN_SCOPE');
    const self=obj((await clients.getSelf()).data), run=obj((await clients.getRun(ctx.runId)).data), issue=obj((await clients.getIssue(issueId as string)).data);
    control.check();
    const safety=obj(run.contextSnapshot);
    if(self.id!==ctx.agent.id||self.companyId!==ctx.agent.companyId||self.keyScope!=null||self.trustPreset==='low_trust_review'||!['active','running','idle'].includes(String(self.status))||run.id!==ctx.runId||run.agentId!==ctx.agent.id||run.companyId!==ctx.agent.companyId||run.status!=='running'||run.scopeKind!=='issue'||run.issueId!==issueId||issue.id!==issueId||issue.companyId!==ctx.agent.companyId||issue.assigneeAgentId!==ctx.agent.id||issue.status!=='in_progress'||issue.workMode!=='standard'||issue.executionRunId!==ctx.runId||(issue.checkoutRunId!==null&&issue.checkoutRunId!==ctx.runId)||safety.recoveryIntent==='status_only'||safety.allowDeliverableWork===false||safety.allowDocumentUpdates===false)throw Error('ISSUE_OWNERSHIP_UNVERIFIED');
  }
  return {definitions,async invoke(name,args){
    if(name!=='paperclip_submit_task_result'||!eligible)return fail('TASK_SUBMISSION_DISABLED');
    const comment=args.comment;
    if(Object.keys(args).length!==1||typeof comment!=='string'||!comment.trim()||comment.length>10000||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(comment)||redactKnownSecrets(comment,secrets)!==comment)return fail('INVALID_TASK_RESULT');
    let dispatched=false;
    try{
      await ownership();
      try{await clients.getDocument(issueId as string,KEY);return fail('EXISTING_SUBMISSION_RESERVATION_REVIEW_REQUIRED','unknown');}catch(e){if(errorHttpStatus(e)!==404)throw e;}
      const body=JSON.stringify({version:1,nonce:randomUUID(),companyId:ctx.agent.companyId,issueId,agentId:ctx.agent.id,runId:ctx.runId,commentHash:hash(comment)});
      const reservation=await clients.createDocument(issueId as string,KEY,body);
      control.check();
      const rd=obj(reservation.data);
      if(reservation.status!==201||rd.key!==KEY||rd.issueId!==issueId||rd.companyId!==ctx.agent.companyId||rd.body!==body||rd.format!=='markdown'||typeof rd.latestRevisionId!=='string'||rd.lockedAt!=null||reservation.interruption)return fail('EXCLUSIVE_RESERVATION_UNVERIFIED');
      await ownership();
      dispatched=true;
      const receipt=await clients.patchIssue(issueId as string,{status:'in_review',comment});
      const data=obj(receipt.data), c=obj(data.comment);
      // Keep the observed receipt before checking cancellation. No second write.
      if(receipt.status!==200||data.id!==issueId||data.companyId!==ctx.agent.companyId||data.status!=='in_review'||c.issueId!==issueId||c.authorAgentId!==ctx.agent.id||c.createdByRunId!==ctx.runId||c.body!==comment||typeof c.id!=='string'||!UUID.test(c.id))return fail('TASK_UPDATE_RECEIPT_UNVERIFIED','unknown');
      return {success:true,persistence:'confirmed',issueId,commentId:c.id,status:'in_review',outcome:'submitted_for_review'};
    }catch(err){
      if(!dispatched&&executionError(err))throw err;
      // A lost or malformed write response is not proof of failure to persist.
      return fail('TASK_SUBMISSION_NOT_VERIFIED',dispatched?(err instanceof WriteRequestError?err.persistence:'unknown'):'not_attempted');
    }
  }};
}
