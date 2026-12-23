import { createHash, randomUUID } from "node:crypto";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import type { OllamaConfig } from "./config.js";
import type { ServiceClients } from "./http.js";
import { WriteRequestError } from "./http.js";
import { collectDiagnosticSecrets, errorHttpStatus, redactKnownSecrets } from "./diagnostics.js";
import { executionError } from "./lifecycle.js";

// Paperclip v2026.1221.0: createAgentHireSchema and POST /companies/:companyId/agent-hires.
// This is an experimental one-hire-per-source fence, not a transactional host ownership lease.
export const HIRE_DOCUMENT = "ollama-hire-v1";
export const HIRE_RECEIPT_DOCUMENT = "ollama-hire-receipt-v1";
const ROLES = ["cto","cmo","cfo","security","engineer","designer","pm","qa","devops","researcher","general"] as const;
const ICON = "bot";
const goodStates = ["idle", "active", "running"];
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
function own(value: unknown, key: string): unknown {
  try { return value && typeof value === "object" ? Object.getOwnPropertyDescriptor(value,key)?.value : undefined; } catch { return undefined; }
}
function record(value: unknown): Record<string, unknown> | undefined { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function normalized(value: string) { return value.normalize("NFKC").trim().toLowerCase(); }
function denied(reason: string, persistence: "not_attempted"|"unknown"|"confirmed" = "not_attempted", attempted = false) {
  return { type:"hire_agent", success:false, attempted, persistence, reason, message:"No verified hire completion. Do not retry an unresolved hire; inspect the source issue and agent roster." };
}
const schema = { type:"object", properties:{
  name:{type:"string",minLength:1,maxLength:120,description:"Unique new agent name"},
  role:{type:"string",enum:[...ROLES],description:"Paperclip agent role (CEO hiring excluded)"},
  title:{type:"string",minLength:1,maxLength:160},
  description:{type:"string",minLength:1,maxLength:1800,description:"Role capabilities and responsibilities; never secrets or credential instructions"},
  reports_to:{type:"string",minLength:1,maxLength:120,description:"Optional exact existing manager name or ID, defaults to calling agent"},
},required:["name","role","title","description"],additionalProperties:false};
const definition = (name: string, description: string) => ({type:"function" as const,function:{name,description,parameters:schema}});

export function createHireTools(ctx: AdapterExecutionContext, config: OllamaConfig, clients: ServiceClients) {
  const secrets = collectDiagnosticSecrets(ctx.config,{authToken:ctx.authToken,...(config.apiKey!=="ollama"?{apiKey:config.apiKey}:{})},process.env);
  const company = ctx.agent.companyId, agent = ctx.agent.id, run = ctx.runId;
  const context = ctx.context;
  const source = own(context,"issueId") ?? own(context,"taskId");
  const enabled = config.enablePaperclipActions && Boolean(ctx.authToken);
  const writeEnabled = enabled && config.delegationStorage === "paperclip_documents_v1";
  function safeText(value:unknown, max:number): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= max && value.trim() === value &&
      !/[<>\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value) &&
      !/(?:\b(?:Bearer|Basic)\s+[^\s]+|\b(?:sk-|ghp_|github_pat_|npm_)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:password|api[_ -]?key|secret|auth[_ -]?token)\s*[:=])/i.test(value) &&
      redactKnownSecrets(value,secrets) === value;
  }
  async function ownership() {
    if (!enabled || !uuid(source) || !uuid(company) || !uuid(agent) || !uuid(run) || [source,company,agent,run].some(id=>redactKnownSecrets(id as string,secrets)!==id)) throw new Error("HIRE_SCOPE_INVALID");
    const wake=own(context,"paperclipWake");
    const wakeIssue=own(wake,"issue");
    const alternateIds=[own(context,"taskId"),own(own(context,"paperclipIssue"),"id"),own(wake,"issueId"),own(wakeIssue,"id")];
    if(alternateIds.some(id=>id != null&&id!==source)) throw new Error("HIRE_SCOPE_INVALID");
    const self = (await clients.getSelf()).data;
    if (own(self,"id")!==agent || own(self,"companyId")!==company || !goodStates.includes(String(own(self,"status"))) || own(self,"keyScope")!=null || own(own(self,"permissions"),"canCreateAgents")!==true) throw new Error("HIRE_PERMISSION_UNVERIFIED");
    const issue = (await clients.getIssue(source)).data;
    if (own(issue,"id")!==source || own(issue,"companyId")!==company || own(issue,"assigneeAgentId")!==agent || own(issue,"status")!=="in_progress" || own(issue,"workMode")!=="standard" || own(issue,"executionRunId")!==run || (own(issue,"checkoutRunId")!==null && own(issue,"checkoutRunId")!==run)) throw new Error("HIRE_OWNERSHIP_UNVERIFIED");
    const activeRun = (await clients.getRun(run)).data;
    if (own(activeRun,"id")!==run || own(activeRun,"agentId")!==agent || own(activeRun,"companyId")!==company || own(activeRun,"status")!=="running" || own(activeRun,"scopeKind")!=="issue" || own(activeRun,"issueId")!==source) throw new Error("HIRE_RUN_UNVERIFIED");
    const snapshot=own(activeRun,"contextSnapshot");
    if (own(snapshot,"recoveryIntent")==="status_only" || own(snapshot,"allowDeliverableWork")===false || own(snapshot,"allowDocumentUpdates")===false) throw new Error("HIRE_RECOVERY_FORBIDDEN");
    return {self,issue};
  }
  async function draft(args:unknown) {
    const raw=record(args);
    if (!raw || Object.keys(raw).some(k=>!["name","role","title","description","reports_to"].includes(k))) throw new Error("HIRE_ARGUMENTS_INVALID");
    const name=own(raw,"name"), role=own(raw,"role"), title=own(raw,"title"), description=own(raw,"description"), reportsTo=own(raw,"reports_to");
    if(!safeText(name,120)||!safeText(title,160)||!safeText(description,1800)||!ROLES.includes(role as typeof ROLES[number])||(reportsTo!==undefined&&!safeText(reportsTo,120))) throw new Error("HIRE_ARGUMENTS_INVALID");
    const {self,issue}=await ownership();
    const response=(await clients.listAgents(company)).data;
    if(!Array.isArray(response)||response.length>10_000)throw new Error("HIRE_ROSTER_UNVERIFIED");
    if(response.some(row=>own(row,"companyId")!==company||!uuid(own(row,"id"))||!safeText(own(row,"name"),120)))throw new Error("HIRE_ROSTER_UNVERIFIED");
    if(response.some(row=>normalized(String(own(row,"name")))===normalized(name)))throw new Error("HIRE_NAME_ALREADY_EXISTS");
    const candidates=reportsTo===undefined?[self]:response.filter(row=>own(row,"id")===reportsTo||normalized(String(own(row,"name")))===normalized(reportsTo as string));
    if(candidates.length!==1 || !uuid(own(candidates[0],"id")) || own(candidates[0],"companyId")!==company || !goodStates.includes(String(own(candidates[0],"status"))))throw new Error("HIRE_MANAGER_AMBIGUOUS_OR_INELIGIBLE");
    const manager=own(candidates[0],"id") as string;
    if(!safeText(config.model,512)||!safeText(config.baseUrl,2048))throw new Error("HIRE_CONFIG_INVALID");
    // Never inherit arbitrary permissions, secrets, environment, commands, custom system prompts or tools.
    const payload={name,role,title,icon:ICON,reportsTo:manager,capabilities:description,adapterType:"ollama_local",runner:"legacy",sourceIssueId:source as string,
      adapterConfig:{MODEL:config.model,BASE_URL:config.baseUrl,EXECUTION_MODE:"paperclip_agent",ENABLE_PAPERCLIP_ACTIONS:true,AUTO_MARK_DONE:false,DELEGATION_STORAGE:"disabled"},
      instructionsBundle:{entryFile:"AGENTS.md",files:{"AGENTS.md":`# ${name} — ${title}

Role: ${role}.

Responsibilities: ${description}

Follow assigned Paperclip work and use only the skills and tools authorized by the host. Report outcomes truthfully. Never grant permissions, expose credentials, or claim an unverified completion. Ask the responsible operator when authority or requirements are unclear.
`}},
      runtimeConfig:{heartbeat:{enabled:false,wakeOnDemand:true}},budgetMonthlyCents:0,permissions:{canCreateAgents:false,canCreateSkills:false}};
    return {payload,issue};
  }
  async function ensureAbsent(key:string) {
    try{await clients.getDocument(source as string,key);return false;}catch(error){if(errorHttpStatus(error)===404)return true;throw error;}
  }
  function exactDocument(response:Awaited<ReturnType<ServiceClients["createDocument"]>>,key:string,body:string) {
    const data=response.data;
    return response.status===201&&own(data,"key")===key&&own(data,"companyId")===company&&own(data,"issueId")===source&&own(data,"format")==="markdown"&&own(data,"lockedAt")==null&&uuid(own(data,"latestRevisionId"))&&own(data,"body")===body;
  }
  // A model tool invocation is not itself authority. Restrict experimental writes to an explicit hire/create-agent task in its current authenticated source issue.
  function explicitHire(issue:unknown) {
    const comment=own(own(context,"paperclipWakeComment"),"body");
    const task=[own(issue,"title"),own(issue,"description"),comment].filter(v=>typeof v==="string").join("\n");
    if (/\b(?:do not|don.t|never|avoid|no need to|without|not authorized to|not allowed to|only draft)\s+(?:actually\s+)?(?:hire|recruit|onboard|create|add|provision)\b/i.test(task)) return false;
    return /(?:^|\n)\s*(?:please\s+)?(?:hire|recruit|onboard)\b|(?:^|\n)\s*(?:please\s+)?(?:create|add|provision)\b.{0,60}\bagents?\b/i.test(task);
  }
  return {
    definitions: enabled?[definition("paperclip_draft_hire","Validate a proposed new agent against the authenticated company roster. No agent is created."),...(writeEnabled?[definition("paperclip_request_hire","Experimental, explicit hire task only. Request one new agent through the official Paperclip approval flow. Server may return pending approval; never approve it yourself. Do not repeat an unresolved request.")]:[])]:[],
    async invoke(name:string,args:unknown):Promise<unknown> {
      if(!enabled||!['paperclip_draft_hire','paperclip_request_hire'].includes(name))return denied("HIRE_TOOL_DISABLED");
      const write=name==="paperclip_request_hire";
      if(write&&!writeEnabled)return denied("HIRE_STORAGE_REQUIRED");
      let reservationConfirmed=false,postStarted=false;
      try {
        const {payload,issue}=await draft(args);
        // Draft output contains only sanitized business fields, never the model endpoint, credentials or permission/config objects.
        if(!write)return {type:"draft_hire",success:true,attempted:false,persistence:"not_attempted",created:false,name:payload.name,role:payload.role,title:payload.title,capabilities:payload.capabilities,reportsTo:payload.reportsTo,message:"Validated draft only. No agent created; Paperclip server makes the actual authorization and approval decision."};
        if(!explicitHire(issue))return denied("HIRE_EXPLICIT_REQUEST_REQUIRED");
        if(!(await ensureAbsent(HIRE_DOCUMENT))||!(await ensureAbsent(HIRE_RECEIPT_DOCUMENT)))return denied("HIRE_RESERVATION_EXISTS","unknown");
        // No secret values are persisted in the reservation. Hash a fixed immutable payload.
        const reservation=JSON.stringify({version:1,companyId:company,sourceIssueId:source,agentId:agent,runId:run,nonce:randomUUID(),payloadHash:hash(payload),createdAt:new Date().toISOString()});
        await ownership();
        const reserved=await clients.createDocument(source as string,HIRE_DOCUMENT,reservation);
        if(reserved.interruption||!exactDocument(reserved,HIRE_DOCUMENT,reservation))return denied("HIRE_RESERVATION_UNCONFIRMED","unknown");
        reservationConfirmed=true;
        // Recheck immediately before POST; this reduces stale writes but does NOT make check+POST atomic on the server.
        const current=await ownership();
        if(!explicitHire(current.issue))return denied("HIRE_EXPLICIT_REQUEST_CHANGED");
        postStarted=true;
        const result=await clients.requestHire(company,payload);
        const hired=own(result.data,"agent"),approval=own(result.data,"approval"),id=own(hired,"id");
        const validAgent=uuid(id)&&id!==agent&&own(hired,"companyId")===company&&own(hired,"name")===payload.name&&own(hired,"role")===payload.role&&own(hired,"reportsTo")===payload.reportsTo&&own(hired,"adapterType")===payload.adapterType;
        const pending=own(hired,"status")==="pending_approval"&&uuid(own(approval,"id"))&&own(approval,"type")==="hire_agent"&&own(approval,"status")==="pending"&&own(approval,"companyId")===company&&own(own(approval,"payload"),"agentId")===id;
        const active=own(hired,"status")==="idle"&&approval===null;
        const created=result.status===201, reused=result.status===200&&own(result.data,"idempotent")===true;
        if(!validAgent||(!pending&&!active)||(!created&&!reused))return denied("HIRE_RECEIPT_UNVERIFIED","unknown",true);
        const receipt={type:"hire_agent",success:true,attempted:true,persistence:"confirmed",creationOutcome:created?"created":"reused",agentId:id,status:pending?"pending_approval":"idle",approvalId:pending?own(approval,"id"):null,
          message:pending?"A hire request exists and awaits board approval. It is not an active hire.":"Paperclip reports an idle agent. No execution or additional permission is verified."};
        // Capture the authoritative IDs before the cancellation boundary; never lose a known receipt or resend a POST.
        if(result.interruption)return {...receipt,success:false,reason:"HIRE_RECEIPT_REQUIRES_REVIEW",errorCode:result.interruption.code};
        try {
          await ownership();
          const receiptBody=JSON.stringify({version:1,companyId:company,sourceIssueId:source,agentId:id,approvalId:receipt.approvalId,status:receipt.status,creationOutcome:receipt.creationOutcome,payloadHash:hash(payload)});
          const stored=await clients.createDocument(source as string,HIRE_RECEIPT_DOCUMENT,receiptBody);
          if(stored.interruption||!exactDocument(stored,HIRE_RECEIPT_DOCUMENT,receiptBody))return {...receipt,success:false,reason:"HIRE_RECEIPT_REQUIRES_REVIEW",...(stored.interruption?{errorCode:stored.interruption.code}:{})};
          return receipt;
        }catch(error){const stop=executionError(error);return {...receipt,success:false,reason:"HIRE_RECEIPT_REQUIRES_REVIEW",...(stop?{errorCode:stop.code}:{})};}
      }catch(error){
        const stop=executionError(error)??(error instanceof WriteRequestError?error.interruption:undefined);
        const reason=error instanceof Error&&/^HIRE_[A-Z_]+$/.test(error.message)?error.message:"HIRE_REQUEST_UNVERIFIED";
        if(stop&&!postStarted)throw stop;
        const persistence=postStarted?(error instanceof WriteRequestError&&error.persistence==='not_attempted'?"not_attempted":"unknown"):reservationConfirmed?"not_attempted":"not_attempted";
        return {...denied(reason,persistence,postStarted),...(stop?{errorCode:stop.code}:{})};
      }
    },
  };
}
