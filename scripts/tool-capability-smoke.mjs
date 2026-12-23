// Isolated, opt-in tool-capability diagnostic. This is NOT an adapter tool runtime.
// No company credentials, real files, shell execution, or Paperclip requests.
import { randomBytes } from 'node:crypto';
import { Agent, request } from 'node:http';
import { pathToFileURL } from 'node:url';

const toolName = 'read_probe_code';
const tools = [{ type: 'function', function: { name: toolName,
  description: 'Return the randomly generated code for this diagnostic. Call with no arguments.',
  parameters: { type: 'object', properties: {}, additionalProperties: false } } }];
const prompt = { role: 'user', content: 'Call read_probe_code with no arguments. After receiving its tool result, return exactly the code and nothing else. Do not guess or invent a code.' };

function requireResult(condition, error) { if (!condition) throw new Error(error); }
function getMessage(response, protocol) {
  const message = protocol === 'native' ? response?.message : response?.choices?.[0]?.message;
  requireResult(message && typeof message === 'object' && message.role === 'assistant', 'MISSING_ASSISTANT_MESSAGE');
  requireResult(!message.refusal, 'MODEL_REFUSAL');
  if (protocol === 'native') requireResult(response.done === true && response.done_reason !== 'length', 'INCOMPLETE_RESPONSE');
  else requireResult(['stop', 'tool_calls'].includes(response.choices[0].finish_reason), 'INCOMPLETE_RESPONSE');
  return message;
}

export async function runProbe({ protocol, model, send, code = randomBytes(6).toString('hex') }) {
  requireResult(['native', 'compatible'].includes(protocol), 'INVALID_PROTOCOL');
  requireResult(typeof model === 'string' && model.trim() && !/cloud/i.test(model), 'LOCAL_MODEL_REQUIRED');
  const settings = protocol === 'native'
    ? { options: { temperature: 0, num_ctx: 2048, num_predict: 128 }, think: false, keep_alive: '2m' }
    : { temperature: 0, max_tokens: 128 };
  const base = { model, stream: false, tools, ...settings };
  const first = await send({ ...base, messages: [prompt] });
  const message = getMessage(first, protocol);
  // Ordinary JSON-looking text is not a tool call.
  requireResult(Array.isArray(message.tool_calls) && message.tool_calls.length === 1, 'NO_SINGLE_STRUCTURED_TOOL_CALL');
  if (protocol === 'compatible') requireResult(first.choices[0].finish_reason === 'tool_calls', 'INVALID_TOOL_STOP_REASON');
  const call = message.tool_calls[0];
  requireResult(call && (call.type === 'function' || (protocol === 'native' && call.type === undefined)) && call.function?.name === toolName, 'UNEXPECTED_TOOL');
  let args = call.function.arguments;
  if (protocol === 'compatible') {
    requireResult(typeof call.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(call.id), 'INVALID_TOOL_ID');
    requireResult(typeof args === 'string', 'INVALID_TOOL_ARGUMENTS');
    try { args = JSON.parse(args); } catch { throw new Error('INVALID_TOOL_ARGUMENTS'); }
  }
  requireResult(args && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0, 'INVALID_TOOL_ARGUMENTS');
  const assistant = { role: 'assistant', content: '', tool_calls: [{ type: 'function',
    ...(protocol === 'compatible' ? { id: call.id } : {}), function: { name: toolName,
      ...(protocol === 'native' && Number.isSafeInteger(call.function.index) ? { index: call.function.index } : {}),
      arguments: protocol === 'native' ? {} : '{}' } }] };
  const toolResult = { role: 'tool', content: code, ...(protocol === 'native' ? { tool_name: toolName } : { tool_call_id: call.id }) };
  const second = await send({ ...base, messages: [prompt, assistant, toolResult] });
  const final = getMessage(second, protocol);
  requireResult(!final.function_call && (final.tool_calls === undefined || (Array.isArray(final.tool_calls) && final.tool_calls.length === 0)), 'EXTRA_TOOL_CALL');
  if (protocol === 'compatible') requireResult(second.choices[0].finish_reason === 'stop', 'INVALID_FINAL_STOP_REASON');
  requireResult(typeof final.content === 'string' && final.content.trim() === code, 'TOOL_RESULT_NOT_CONSUMED');
  return { protocol, structuredToolCall: true, executed: true, consumedToolResult: true, passed: true };
}

// Fixed loopback URL and routes; a private direct transport never follows redirects.
function loopbackSender(protocol, port, signal) {
  const agent = new Agent();
  const path = protocol === 'native' ? '/api/chat' : '/v1/chat/completions';
  const send = body => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request({ hostname: '127.0.0.1', port, path, method: 'POST', agent, signal,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, res => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP_${res.statusCode}`)); return; }
      let size = 0; const chunks = [];
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('RESPONSE_ABORTED')));
      res.on('data', part => { size += part.length; if (size > 1024 * 1024) { res.destroy(new Error('RESPONSE_TOO_LARGE')); return; } chunks.push(part); });
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('INVALID_JSON_RESPONSE')); } });
    });
    req.on('error', reject);
    req.end(data);
  });
  return { send, dispose: () => agent.destroy() };
}

async function main() {
  const [model, portText = '11434'] = process.argv.slice(2);
  const port = Number(portText);
  requireResult(model && !/cloud/i.test(model) && Number.isInteger(port) && port > 0 && port <= 65535, 'USAGE: node scripts/tool-capability-smoke.mjs LOCAL_MODEL [PORT]');
  for (const protocol of ['native', 'compatible']) {
    const start = Date.now();
    const conn = loopbackSender(protocol, port, AbortSignal.timeout(180000));
    try { console.log(JSON.stringify({ ...await runProbe({ protocol, model, send: conn.send }), durationMs: Date.now() - start })); }
    catch (err) { console.error(JSON.stringify({ protocol, passed: false, code: err.code ?? err.message, durationMs: Date.now() - start })); process.exitCode = 1; }
    finally { conn.dispose(); }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(err => { console.error(err.message); process.exitCode = 1; });
