import test from 'node:test';
import assert from 'node:assert/strict';
import { runProbe } from '../scripts/tool-capability-smoke.mjs';
const tool = name => ({ type: 'function', id: 'call_1', function: { name, arguments: '{}' } });
const native = (message) => ({ done: true, done_reason: 'stop', message: { role: 'assistant', ...message } });
const compatible = (message, finish_reason = 'tool_calls') => ({ choices: [{ finish_reason, message: { role: 'assistant', ...message } }] });
const code = 'a3f095cbd254';
for (const protocol of ['native', 'compatible']) {
  const wrap = protocol === 'native' ? native : compatible;
  const call = tool('read_probe_code'); if (protocol === 'native') { delete call.id; call.function.arguments = {}; }
  test(`${protocol}: executes a structured tool request and returns its result to the model`, async () => {
    const sent = [];
    const result = await runProbe({ protocol, model: 'local-test', code, send: async body => {
      sent.push(body);
      return sent.length === 1 ? wrap({ content: '', tool_calls: [call] }) : wrap({ content: code }, 'stop');
    }});
    assert.equal(sent.length, 2); assert.equal(sent[1].messages[2].content, code);
    assert.equal(sent[1].messages[2][protocol === 'native' ? 'tool_name' : 'tool_call_id'], protocol === 'native' ? 'read_probe_code' : 'call_1');
    assert.equal(result.passed, true);
  });
  test(`${protocol}: tool-like prose is rejected with no second request`, async () => {
    let count = 0;
    await assert.rejects(runProbe({ protocol, model: 'local-test', code, send: async () => { count++; return wrap({ content: JSON.stringify(call) }, 'stop'); }}), /NO_SINGLE_STRUCTURED_TOOL_CALL/);
    assert.equal(count, 1);
  });
  test(`${protocol}: unexpected tools and extra arguments do not execute`, async () => {
    for (const bad of [{ ...call, function: { ...call.function, name: 'shell' } }, { ...call, function: { ...call.function, arguments: protocol === 'native' ? { command: 'bad' } : '{"command":"bad"}' } }]) {
      let count = 0;
      await assert.rejects(runProbe({ protocol, model: 'local-test', code, send: async () => { count++; return wrap({ tool_calls: [bad] }); }}), /UNEXPECTED_TOOL|INVALID_TOOL_ARGUMENTS/);
      assert.equal(count, 1);
    }
  });
  test(`${protocol}: a tool call alone is not a passing result`, async () => {
    let count = 0; await assert.rejects(runProbe({ protocol, model: 'local-test', code, send: async () => ++count === 1 ? wrap({ tool_calls: [call] }) : wrap({ content: 'guessed' }, 'stop') }), /TOOL_RESULT_NOT_CONSUMED/);
    assert.equal(count, 2);
  });
}
test('cloud model rejected before contact', async () => { await assert.rejects(runProbe({protocol:'native',model:'test:cloud',send:()=>{throw Error('unexpected request')}}), /LOCAL_MODEL_REQUIRED/); });

// Exercise the operator-facing command against a synthetic loopback server.
// It is a transport/protocol integration check, not live Ollama inference.
test('CLI exchanges both tool results through the actual loopback transport', async () => {
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const stages = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const isNative = req.url === '/api/chat';
      assert.ok(isNative || req.url === '/v1/chat/completions');
      assert.equal(req.method, 'POST'); assert.equal(req.headers.authorization, undefined);
      assert.equal(body.model, 'local-test');
      const followup = body.messages.length === 3;
      stages.push([req.url, followup]);
      let response;
      if (followup) {
        assert.equal(body.messages[2].role, 'tool');
        assert.match(body.messages[2].content, /^[a-f0-9]{12}$/);
        response = isNative ? native({ content: body.messages[2].content }) : compatible({ content: body.messages[2].content }, 'stop');
      } else {
        const call = tool('read_probe_code');
        if (isNative) { delete call.id; delete call.type; call.function.arguments = {}; }
        response = isNative ? native({ tool_calls: [call] }) : compatible({ tool_calls: [call] });
      }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(response));
    } catch (err) { res.writeHead(500); res.end(); }
  });
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const child = spawn(process.execPath, ['scripts/tool-capability-smoke.mjs', 'local-test', String(server.address().port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
    const [exitCode] = await once(child, 'close');
    assert.equal(exitCode, 0, stderr);
    assert.deepEqual(stages, [['/api/chat', false], ['/api/chat', true], ['/v1/chat/completions', false], ['/v1/chat/completions', true]]);
    assert.ok(stdout.trim().split('\n').every(line => JSON.parse(line).passed === true));
  } finally { server.close(); }
});
