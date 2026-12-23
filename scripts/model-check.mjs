// Opt-in source-checkout benchmark. Never calls Paperclip or pulls models.
import { readOllamaConfig } from "../dist/server/config.js";
import { discoverConfiguredModels } from "../dist/server/model-discovery.js";
import { collectDiagnosticSecrets, describeError } from "../dist/server/diagnostics.js";
import { ExecutionControl } from "../dist/server/lifecycle.js";
import { testEnvironment } from "../dist/server/test.js";

const secrets = collectDiagnosticSecrets(process.env);
let control;
try {
  const requested = process.argv.slice(2);
  if (requested.length > 3 || requested.some(x => x.startsWith("-"))) throw Error("Supply up to three installed model identifiers, or no arguments to list models.");
  const config = readOllamaConfig();
  const url = new URL(config.baseUrl);
  if (!["localhost","127.0.0.1","[::1]"].includes(url.hostname) || url.pathname !== "/v1") throw Error("This benchmark requires a canonical loopback Ollama endpoint. Use Paperclip Test Environment for a remote endpoint.");
  control = new ExecutionControl({},5000);
  const catalog = await discoverConfiguredModels(config,control,secrets);
  control.dispose(); control = undefined;
  if (!requested.length) {
    console.log(JSON.stringify({models:catalog.map(x=>x.id),note:"Inventory only; no model loaded or tool capability tested."},null,2));
  } else {
    const names = [...new Set(requested)];
    if (names.some(name=>!catalog.some(x=>x.id===name)||/(?:^|[-:])cloud(?:$|[-:])/i.test(name))) throw Error("Each requested model must exactly match a listed non-cloud model. No models are downloaded.");
    for (const model of names) {
      const checks = [];
      // Three independent random tool-result challenges through the actual adapter
      // contract. No Paperclip tools/credentials. Never retry a failed attempt.
      for (let i=0;i<3;i++) {
        const result = await testEnvironment({companyId:"model-check",adapterType:"ollama_local",config:{MODEL:model,EXECUTION_MODE:"paperclip_agent",ENABLE_PAPERCLIP_ACTIONS:false}});
        checks.push({status:result.status,checks:result.checks.filter(x=>x.code==="ollama_tool_probe" || x.code==="ollama_probe_failed" || x.code==="ollama_probe_metrics" || x.code==="ollama_model_memory")});
      }
      const passed=checks.filter(x=>x.status==="pass").length;
      console.log(JSON.stringify({model,passed,attempts:3,status:passed===3?"3/3 tool probes passed":"tool reliability not established",checks},null,2));
      if(passed!==3)process.exitCode=1;
    }
  }
} catch (error) {
  console.error(describeError(error,secrets)); process.exitCode=1;
} finally { control?.dispose(); }
