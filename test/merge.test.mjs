import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeLogs, prepareSegment, trailingFailureCut, sourceStartOf, effectivePresetOf, resolvePresetId, presetCompatibility, sessionTimeRange, timeRangesOverlap } from '../lib/merge.js';

const CWD = 'D:\\Workspace\\Demo';

/** Small event-log builder. Sequence numbers and timestamps are assigned automatically. */
function logBuilder(baseTime = 1700000000000) {
  const events = [];
  const add = (type, data, extra = {}) => {
    const event = { type, seq: events.length, time: baseTime + events.length, data, ...extra };
    events.push(event);
    return event.seq;
  };
  return { events, add };
}

function systemMessage(text, id) {
  return {
    role: 'system',
    id,
    content: [{ type: 'text', text }],
    source: { kind: 'system-prompt', reset: true, complete: true, sections: [{ name: 'identity', order: 1, state: 'active', contentIndex: 0 }] },
  };
}

function userMessage(text, id, source = { kind: 'user', rpcId: 'rpc-' + id }) {
  return { role: 'user', id, content: [{ type: 'text', text }], source };
}

function assistantMessage(text, id) {
  return {
    role: 'assistant',
    id,
    content: Array.isArray(text) ? text : [{ type: 'text', text }],
    source: { kind: 'model', provider: 'test', model: 'test-model' },
  };
}

function requestHeader(seq, toolName) {
  return {
    header: { config: { provider: 'test', model: 'test-model' }, tools: [{ name: toolName, description: 'tool ' + toolName, parameters: { type: 'object' } }] },
    reason: 'initial',
  };
}

/**
 * Build a synthetic v4 session. Every turn is described as
 * { user, reply, outcome: 'completed' | 'error' | 'open' | 'aborted', echo?, prompt?, tools? }.
 * The first turn additionally carries the initial system prompt, optional
 * request header / developer tool registry, and the selected preset record.
 */
let nextSessionTimeBase = 1700000000000;
const SESSION_TIME_GAP = 10_000_000;

function makeSession(id, options = {}) {
  // Sessions get disjoint time ranges by default: each one starts a full gap after the previous default.
  const timeBase = typeof options.timeBase === 'number'
    ? options.timeBase
    : typeof options.createdAt === 'number'
      ? options.createdAt
      : (nextSessionTimeBase += SESSION_TIME_GAP);
  const b = logBuilder(timeBase);
  const preset = options.preset ?? 'standard';
  const selected = options.selected;
  const title = options.title;
  const turns = options.turns ?? [];
  b.add('permission/preset', { preset: 'danger-full-access' });
  b.add('sandbox/mode', { mode: 'danger-full-access' });
  b.add('approval/policy', { policy: 'never' });
  if (selected) b.add('agent-preset/selected', { agentPreset: selected });
  if (options.team) b.add('team/mode', { enabled: true });
  if (options.leadInbox) b.add('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ content: [{ type: 'text', text: 'LEAD-INBOX-' + id }] }], removedCount: 0, outcome: 'ok' });
  let assistantSeq = null;
  turns.forEach((turn, index) => {
    const turnNo = turn.number ?? index + 1;
    b.add('turn/start', { turn: turnNo });
    b.add('step/start', { turn: turnNo, step: 1 });
    if (index === 0) {
      b.add('system/message', { turn: turnNo, step: 1, message: systemMessage(turn.prompt ?? ('SYSTEM-' + id), 'sys-' + id) }, { surfaceOp: 'append' });
      if (turn.requestTools !== false) {
        const headerSeq = b.add('request/header', requestHeader(null, turn.tools ?? 'pwsh'));
        if (turn.developer !== false) {
          b.add('developer/message', {
            turn: turnNo,
            step: 1,
            headerSeq,
            message: { role: 'developer', id: 'dev-' + id, source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: turn.tools ?? 'pwsh' }] },
          }, { surfaceOp: 'append' });
        }
      }
      b.add('request/context', { provider: 'test', model: 'test-model', contextWindow: 128000, systemPromptUpdate: 'in-history' });
    }
    b.add('user/message', userMessage(turn.user, 'u-' + id + '-' + turnNo), { surfaceOp: 'append' });
    if (turn.injected) {
      b.add('user/message', userMessage(turn.injected, 'inj-' + id + '-' + turnNo, { kind: 'time-context', form: 'snapshot' }), { surfaceOp: 'append' });
    }
    if (turn.echo) {
      // A compaction checkpoint replaces the user message (and its injected reminder) with a summary node.
      const startSeq = b.events.findIndex((event) => event.type === 'user/message' && event.data.id === 'u-' + id + '-' + turnNo);
      const endSeq = b.events.length - 1;
      const sourceEventSeqs = [];
      for (let seq = startSeq; seq <= endSeq; seq++) sourceEventSeqs.push(seq);
      b.add('user/message', { role: 'user', id: 'echo-' + id + '-' + turnNo, content: [{ type: 'text', text: 'ECHO-' + id }], source: { kind: 'spine-checkpoint' } }, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs });
    }
    if (turn.outcome === 'open') return;
    if (turn.failBeforeReply) {
      b.add('user/message', userMessage(turn.failUser ?? ('FAILED-' + id), 'fail-' + id + '-' + turnNo), { surfaceOp: 'append' });
    } else if (turn.toolCallId) {
      const callBlock = { type: 'tool-call', id: turn.toolCallId, name: turn.tools ?? 'pwsh', arguments: '{}' };
      b.add('assistant/message', { turn: turnNo, step: 1, message: assistantMessage([{ type: 'text', text: turn.reply ?? ('reply-' + id + '-' + turnNo) }, callBlock], 'a-' + id + '-' + turnNo), stream: [] }, { surfaceOp: 'append' });
      b.add('tool/call', { turn: turnNo, step: 1, callId: turn.toolCallId, name: turn.tools ?? 'pwsh', arguments: '{}' });
      b.add('tool/result', { turn: turnNo, step: 1, message: { role: 'tool', toolCallId: turn.toolCallId, source: { kind: 'tool', callId: turn.toolCallId }, content: [{ type: 'text', text: turn.toolText ?? ('tool-output-' + id) }] } }, { surfaceOp: 'append' });
    } else if (turn.outcome === 'error' || turn.outcome === 'aborted' || turn.outcome === 'open') {
      // Failed turn: keep user message, no final assistant reply.
    } else {
      b.add('assistant/message', { turn: turnNo, step: 1, message: assistantMessage(turn.reply ?? ('reply-' + id + '-' + turnNo), 'a-' + id + '-' + turnNo), stream: [] }, { surfaceOp: 'append' });
    }
    if (turn.systemUpdate) {
      // Rebuild of the initial system node, recorded in the middle of the history.
      const head = b.events.find((event) => event.type === 'system/message');
      b.add('system/message', { turn: turnNo, step: 1, message: systemMessage(turn.systemUpdate, 'sys-up-' + id + '-' + turnNo) }, { surfaceOp: { op: 'replace', startSeq: head.seq, endSeq: head.seq }, sourceEventSeqs: [head.seq] });
    }
    if (turn.toolUpdate) {
      const headerSeq = b.add('request/header', requestHeader(null, turn.toolUpdate));
      b.add('developer/message', { turn: turnNo, step: 1, headerSeq, message: { role: 'developer', id: 'dev-up-' + id + '-' + turnNo, source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: turn.toolUpdate }] } }, { surfaceOp: 'append' });
    }
    if (turn.pluginEvent) b.add('plugin:timeline/tree', { version: 1, sessionId: id, callId: 'call-' + id, tree: { id: 'tree-1', title: 'T' } });
    if (turn.job) b.add('job/registered', { jobId: 'job-' + id + '-' + turnNo, owner: id, kind: 'pwsh', label: 'job' });
    b.add('step/end', { turn: turnNo, step: 1 });
    if (turn.outcome === 'completed' || turn.outcome === undefined) b.add('turn/end', { turn: turnNo, reason: { kind: 'completed' } });
    else if (turn.outcome === 'error') b.add('turn/end', { turn: turnNo, reason: { kind: 'error', error: { message: 'failed', code: 'TEST' } } });
    else if (turn.outcome === 'aborted') b.add('turn/end', { turn: turnNo, reason: { kind: 'aborted', reason: 'user' } });
  });
  if (title) b.add('session/title', { title, messageSeqs: [], source: { kind: 'user' } });
  return { id, header: { type: 'session', version: 4, id, createdAt: timeBase, cwd: CWD, isSeeded: false, delegationDepth: 0, agentPreset: preset }, events: b.events };
}

function merge(input) {
  return mergeLogs({
    newId: 'session-merged-test',
    cwd: CWD,
    createdAt: 1800000000000,
    now: 1800000000000,
    ...input,
  });
}

/** Independent structural audit of the produced log. */
function audit(result) {
  const { header, events } = result;
  const problems = [];
  if (header.id !== 'session-merged-test') problems.push('new id missing');
  if (header.isSeeded !== false) problems.push('isSeeded must be false');
  events.forEach((event, index) => { if (event.seq !== index) problems.push('non-contiguous seq at ' + index); });
  const nodes = [];
  for (const event of events) {
    if (event.surfaceOp === undefined) continue;
    if (event.surfaceOp === 'append') { nodes.push(event.seq); continue; }
    const op = event.surfaceOp;
    const start = nodes.indexOf(op.startSeq);
    const end = nodes.indexOf(op.endSeq);
    if (start === -1 || end === -1 || start > end) { problems.push('dangling replace at ' + event.seq + ' ' + event.type); continue; }
    for (const seq of nodes.slice(start, end + 1)) if (!(event.sourceEventSeqs || []).includes(seq)) problems.push('replace ' + event.seq + ' misses source ' + seq);
    nodes.splice(start, end - start + 1, event.seq);
  }
  let openTurn = null;
  let openStep = null;
  const turnNumbers = [];
  const toolCalls = [];
  const results = new Set();
  const firstSurface = events.find((event) => event.surfaceOp !== undefined);
  if (events.some((event) => event.type === 'system/message')
    && !(firstSurface && firstSurface.type === 'system/message' && firstSurface.surfaceOp === 'append')) {
    problems.push('system/message present without a protected first surface head');
  }
  for (const event of events) {
    const data = event.data || {};
    if (event.type === 'turn/start') { if (openTurn !== null) problems.push('nested turn/start at ' + event.seq); openTurn = data.turn; turnNumbers.push(data.turn); }
    if (event.type === 'turn/end') { if (openTurn !== data.turn) problems.push('turn/end mismatch at ' + event.seq); openTurn = null; }
    if (event.type === 'step/start') { if (openStep !== null) problems.push('nested step/start at ' + event.seq); openStep = data.turn + ':' + data.step; }
    if (event.type === 'step/end') { if (openStep !== data.turn + ':' + data.step) problems.push('step/end mismatch at ' + event.seq); openStep = null; }
    if (['system/message', 'developer/message', 'assistant/attempt'].includes(event.type)) {
      if (openTurn !== data.turn || openStep !== data.turn + ':' + data.step) problems.push(event.type + ' outside its open turn/step at ' + event.seq);
    }
    if (event.type === 'assistant/message') for (const block of data.message.content || []) if (block.type === 'tool-call') toolCalls.push(block.id);
    if (event.type === 'tool/result') results.add(data.message.toolCallId);
    if (event.type === 'developer/message' && data.headerSeq !== undefined) {
      if (!events[data.headerSeq] || events[data.headerSeq].type !== 'request/header') problems.push('headerSeq not pointing at request/header for seq ' + event.seq);
    }
    if (Number.isInteger(data.turn) && !['turn/start', 'turn/end', 'step/start', 'step/end', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'developer/message', 'system/message', 'request/header'].includes(event.type)) {
      // meta events still carry a remapped turn number
    }
  }
  if (openTurn !== null) problems.push('unclosed turn at end');
  if (openStep !== null) problems.push('unclosed step at end');
  for (let i = 1; i < turnNumbers.length; i++) if (turnNumbers[i] !== turnNumbers[i - 1] + 1) problems.push('turn numbers not consecutive: ' + turnNumbers.join(','));
  for (const id of toolCalls) if (!results.has(id)) problems.push('tool call without result: ' + id);
  return { problems, nodes, turnNumbers };
}

function texts(result) {
  const out = [];
  for (const event of result.events) {
    if (event.type === 'user/message') out.push(event.data.content.filter((b) => b.type === 'text').map((b) => b.text).join(''));
    if (event.type === 'assistant/message') out.push(event.data.message.content.filter((b) => b.type === 'text').map((b) => b.text).join(''));
    if (event.type === 'system/message') out.push(event.data.message.content.filter((b) => b.type === 'text').map((b) => b.text).join(''));
  }
  return out;
}

function typeCount(result, type) {
  return result.events.filter((event) => event.type === type).length;
}

test('merge: target, reordered multi-source merge produces C → D → B → A and drops the target failed tail', () => {
  const a = makeSession('session-A', {
    title: '会话A',
    createdAt: 4_000_000,
    turns: [
      { user: 'msg-A1', reply: 'reply-A1' },
      { user: 'msg-A2', reply: 'reply-A2' },
      { user: 'msg-A3-failed-error', echo: true, outcome: 'error', systemUpdate: 'SYSTEM-A-UPDATED-IN-FAILED-TURN', toolUpdate: 'late-tool' },
      { user: 'msg-A4-failed-open', outcome: 'open' },
    ],
  });
  const b = makeSession('session-B', {
    title: '会话B',
    createdAt: 3_000_000,
    turns: [
      { user: 'msg-B1', reply: 'reply-B1', injected: 'INJECTED-AFTER-B1', echo: true, job: true },
      { user: 'msg-B2', reply: 'reply-B2', outcome: 'completed', toolCallId: 'call-B2', systemUpdate: 'SYSTEM-B-UPDATED' },
    ],
  });
  const c = makeSession('session-C', { createdAt: 1_000_000, turns: [{ user: 'msg-C1', reply: 'reply-C1' }] });
  const d = makeSession('session-D', { createdAt: 2_000_000, turns: [{ user: 'msg-D1', reply: 'reply-D1' }] });
  const result = merge({ target: a, sources: [b, c, d], order: [c.id, d.id, b.id, a.id], preset: 'standard' });
  const auditResult = audit(result);
  assert.deepEqual(auditResult.problems, []);
  assert.deepEqual(auditResult.turnNumbers, [1, 2, 3, 4, 5, 6]);
  const out = texts(result);
  assert.ok(out.includes('msg-C1'));
  assert.ok(out.includes('msg-D1'));
  assert.ok(out.includes('msg-B1'));
  assert.ok(out.includes('msg-B2'));
  assert.ok(out.includes('msg-A1'));
  assert.ok(out.includes('msg-A2'));
  // final reading order: C, D, B, A
  const order = ['msg-C1', 'msg-D1', 'msg-B1', 'msg-B2', 'msg-A1', 'msg-A2'].map((text) => out.indexOf(text));
  assert.deepEqual(order, order.slice().sort((x, y) => x - y));
  // failed trailing turns of the target disappear together with their user messages and meta events
  assert.ok(!out.some((text) => text.includes('msg-A3-failed-error')));
  assert.ok(!out.some((text) => text.includes('msg-A4-failed-open')));
  assert.ok(!out.includes('FAILED-session-A'));
  assert.ok(!out.includes('SYSTEM-A-UPDATED-IN-FAILED-TURN'));
  assert.equal(result.events.some((event) => event.data && event.data.message && event.data.message.id === 'a-session-A-3'), false);
  assert.equal(result.events.some((event) => event.type === 'developer/message' && event.headerSeq === undefined && JSON.stringify(event.data).includes('late-tool')), false);
  // tail of every participant: sources keep failed tails as instructed, only A is trimmed
  assert.equal(result.header.agentPreset, 'standard');
  assert.equal(result.header.cwd, CWD);
  assert.equal(result.title, '会话A');
  assert.equal(result.events.at(-1).type, 'session/title');
  assert.equal(result.events.at(-1).data.title, '会话A');
  // initial prompts: only the target keeps its initial system prompt; each source loses its own
  assert.equal(out.filter((text) => text === 'SYSTEM-session-A').length, 1);
  assert.ok(!out.includes('SYSTEM-session-B'));
  assert.ok(!out.includes('SYSTEM-session-C'));
  assert.ok(!out.includes('SYSTEM-session-D'));
  // B's mid-history prompt rebuild replaced its initial system node, which sources never carry,
  // so the reference closure drops that rebuild together with the node it used to rewrite.
  assert.ok(!out.includes('SYSTEM-B-UPDATED'));
  const segBMid = result.report.segments.find((segment) => segment.id === 'session-B');
  assert.ok(segBMid.droppedForReferences >= 1);
  // The target's initial system prompt becomes the protected first surface node, hosted inside the
  // opening step of the first segment (C); the rest of the text order still follows C → D → B → A.
  const headIndex = result.events.findIndex((event) => event.type === 'system/message' && event.data.message.id === 'sys-session-A');
  const firstTurnIndex = result.events.findIndex((event) => event.type === 'turn/start');
  const firstStepIndex = result.events.findIndex((event) => event.type === 'step/start');
  assert.ok(firstTurnIndex >= 0 && firstStepIndex > firstTurnIndex && headIndex > firstStepIndex);
  assert.equal(result.events[headIndex].data.turn, 1);
  assert.equal(result.events[headIndex].data.step, 1);
  assert.equal(result.events[headIndex].surfaceOp, 'append');
  assert.equal(result.events.find((event) => event.surfaceOp !== undefined).seq, headIndex);
  assert.equal(result.events[headIndex + 1].data.id, 'u-session-C-1');
  assert.equal(result.report.headProvider, 'session-A');
  assert.equal(result.report.protectedHeadSeq, headIndex);
  // durable titles from healthy segments survive; the final title still names the merged session
  assert.ok(typeCount(result, 'session/title') >= 1);
  assert.equal(result.events.at(-1).data.title, result.title);
  for (const event of result.events.filter((item) => item.type.startsWith('plugin:'))) {
    assert.equal(JSON.stringify(event.data).includes('"sessionId":"session-'), false);
  }
  const jobs = result.events.filter((event) => event.type === 'job/registered');
  assert.ok(jobs.length > 0);
  for (const job of jobs) assert.equal(job.data.owner, 'session-merged-test');
  // source starts at its first real user message with turn/start + step/start shells only
  const segB = result.report.segments.find((segment) => segment.id === 'session-B');
  assert.equal(segB.firstRealUserSeq, b.events.find((event) => event.type === 'user/message' && event.data.source.kind === 'user').seq);
  assert.equal(segB.shellSeqs.length, 2);
  assert.equal(segB.droppedFailedTurns.length, 0);
  // A's dropped turns are reported
  const segA = result.report.segments.find((segment) => segment.id === 'session-A');
  assert.deepEqual(segA.droppedFailedTurns.map((turn) => [turn.turn, turn.reason]), [[3, 'error'], [4, null]]);
});

test('merge: single source defaults to target then source; sources keep only first-user-onward content', () => {
  const a = makeSession('session-A', { title: 'A标题', turns: [{ user: 'hello-A', reply: 'hi-A' }] });
  const b = makeSession('session-B', {
    title: 'B标题',
    turns: [
      { user: 'hello-B', reply: 'hi-B', injected: 'TIME-B' },
      { user: 'hello-B2', reply: 'hi-B2', toolCallId: 'call-B2', toolUpdate: 'new_tool' },
    ],
  });
  const result = merge({ target: a, sources: [b], preset: 'standard' });
  assert.deepEqual(audit(result).problems, []);
  assert.deepEqual(result.report.order, ['session-A', 'session-B']);
  const out = texts(result);
  assert.ok(out.indexOf('hello-A') < out.indexOf('hello-B'));
  assert.ok(out.indexOf('hello-B') < out.indexOf('TIME-B'));
  assert.ok(!out.includes('SYSTEM-session-B'));
  assert.ok(!out.includes('ECHO-session-B'));
  // the source's leading permission/inbox/bootstrap records never travel
  assert.equal(result.events.some((event) => event.type === 'agent-preset/selected'), false);
  assert.equal(result.events.some((event) => event.type === 'agent/inbox/spliced'), false);
  assert.equal(result.events.filter((event) => event.type === 'permission/preset').length, 1);
  // B's initial tool registry and request header (bootstrap content) are dropped...
  assert.equal(result.events.some((event) => event.type === 'developer/message' && event.data.message.id === 'dev-session-B'), false);
  const headers = result.events.filter((event) => event.type === 'request/header');
  assert.equal(headers.length, 2); // the target's own header + B's later tool update, not B's bootstrap header
  assert.equal(headers.filter((event) => event.data.header.tools.some((tool) => tool.name === 'pwsh')).length, 1);
  assert.ok(headers.some((event) => event.data.header.tools.some((tool) => tool.name === 'new_tool')));
  // ...but its tool call + result pair and the later tool update with its headerSeq reference survive
  assert.ok(result.events.some((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'call-B2'));
  const devB = result.events.find((event) => event.type === 'developer/message' && String(event.data.message.id).includes('dev-up-session-B'));
  assert.ok(devB);
  assert.equal(result.events[devB.data.headerSeq].type, 'request/header');
  assert.ok(result.events[devB.data.headerSeq].data.header.tools.some((tool) => tool.name === 'new_tool'));
  assert.equal(result.title, 'A标题');
});

test('merge: target without title takes the first titled segment title', () => {
  const a = makeSession('session-A', { turns: [{ user: 'only-A', reply: 'r-A' }] });
  const b = makeSession('session-B', { title: '只有B有标题', turns: [{ user: 'only-B', reply: 'r-B' }] });
  const result = merge({ target: a, sources: [b], preset: 'standard' });
  assert.equal(result.title, '只有B有标题');
  assert.equal(result.events.at(-1).data.title, '只有B有标题');
});

test('merge: a different selected preset strips incompatible control records but keeps conversation and tool results', () => {
  const a = makeSession('session-A', { preset: 'standard', turns: [{ user: 'hello-A', reply: 'hi-A' }] });
  const b = makeSession('session-B', { preset: 'ptc', selected: 'ops-ptc', turns: [{ user: 'hello-B', reply: 'hi-B', toolCallId: 'call-ptc-1', tools: 'run_code', systemUpdate: 'PTC-UPDATE' }] });
  const result = merge({ target: a, sources: [b], preset: 'standard' });
  assert.deepEqual(audit(result).problems, []);
  assert.equal(result.header.agentPreset, 'standard');
  const out = texts(result);
  assert.ok(out.includes('SYSTEM-session-A')); // compatible target keeps its system prompt
  assert.ok(!out.includes('SYSTEM-session-B'));
  assert.ok(!out.includes('PTC-UPDATE'));
  assert.ok(out.includes('hello-B'));
  assert.ok(out.includes('hi-B'));
  assert.ok(result.events.some((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'call-ptc-1'));
  const segB = result.report.segments.find((segment) => segment.id === 'session-B');
  assert.equal(segB.compatible, false);
  assert.equal(segB.sourcePreset, 'ops-ptc');
  // no control event from B survives; B's system update replace was dropped by the reference closure as well
  const fromB = result.events.filter((event) => event.data && event.data.message && /session-B/.test(String(event.data.message.id)));
  assert.equal(fromB.some((event) => event.type === 'system/message' || event.type === 'developer/message'), false);
  assert.equal(result.events.some((event) => event.type === 'request/header' && JSON.stringify(event.data.header).includes('run_code')), false);
  // exactly one initial system prompt from the target remains
  assert.equal(typeCount(result, 'request/header'), 1);
  assert.equal(typeCount(result, 'developer/message'), 1);
});

test('merge: selecting the preset a PTC segment actually recorded keeps its control records', () => {
  const a = makeSession('session-A', { preset: 'ptc', selected: 'ops-ptc', turns: [{ user: 'hello-A', reply: 'hi-A', tools: 'run_code', systemUpdate: 'OPS-PTC-REBUILD' }] });
  const b = makeSession('session-B', { preset: 'standard', turns: [{ user: 'hello-B', reply: 'hi-B' }] });
  const result = merge({ target: a, sources: [b], preset: 'ops-ptc' });
  assert.deepEqual(audit(result).problems, []);
  assert.equal(result.header.agentPreset, 'ops-ptc');
  const out = texts(result);
  assert.ok(out.includes('SYSTEM-session-A'));
  assert.ok(out.includes('OPS-PTC-REBUILD'));
  assert.ok(!out.includes('SYSTEM-session-B'));
  // The recorded selection agrees with the chosen preset, so it is a true fact of the history and survives.
  assert.equal(typeCount(result, 'agent-preset/selected'), 1);
  assert.equal(result.events.find((event) => event.type === 'agent-preset/selected').data.agentPreset, 'ops-ptc');
  const segA = result.report.segments.find((segment) => segment.id === 'session-A');
  assert.equal(segA.compatible, true);
  assert.equal(segA.sourcePreset, 'ops-ptc');
  assert.equal(result.events.some((event) => event.type === 'system/message' && String(event.data.message.id).includes('session-B')), false);
});

test('merge: target-only preset mismatch strips target prompt records while keeping its messages', () => {
  const a = makeSession('session-A', { preset: 'standard', title: 'A', turns: [{ user: 'hello-A', reply: 'hi-A', toolCallId: 'call-A' }] });
  const b = makeSession('session-B', { preset: 'ops-ptc', turns: [{ user: 'hello-B', reply: 'hi-B' }] });
  const result = merge({ target: a, sources: [b], preset: 'ops-ptc' });
  assert.deepEqual(audit(result).problems, []);
  assert.equal(result.header.agentPreset, 'ops-ptc');
  const segA = result.report.segments.find((segment) => segment.id === 'session-A');
  assert.equal(segA.compatible, false);
  const out = texts(result);
  assert.ok(!out.includes('SYSTEM-session-A'));
  assert.ok(out.includes('hello-A'));
  assert.ok(out.includes('hi-A'));
  assert.ok(result.events.some((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'call-A'));
  // The target ran another preset, so the compatible source B donates the chosen preset's
  // environment: only its initial system prompt becomes the protected first surface head,
  // hosted in the opening step of the first segment. The rest of B's bootstrap control
  // records (initial request header, tool registry, request context) still stay out because
  // sources always start at their first real user message.
  assert.ok(out.includes('SYSTEM-session-B'));
  const head = result.events.find((event) => event.type === 'system/message');
  assert.ok(head);
  assert.equal(head.surfaceOp, 'append');
  assert.equal(head.data.message.id, 'sys-session-B');
  assert.equal(head.data.turn, 1);
  assert.equal(head.data.step, 1);
  assert.equal(result.events.find((event) => event.surfaceOp !== undefined).seq, head.seq);
  assert.equal(result.report.headProvider, 'session-B');
  assert.equal(typeCount(result, 'system/message'), 1);
  assert.equal(typeCount(result, 'request/header'), 0);
  assert.equal(typeCount(result, 'developer/message'), 0);
  assert.equal(typeCount(result, 'request/context'), 0);
});

test('merge: mixed preset selections inside one segment count as incompatible', () => {
  const a = makeSession('session-A', { preset: 'standard', selected: 'chat', turns: [{ user: 'hello-A', reply: 'hi-A' }] });
  const result = merge({ target: a, sources: [makeSession('session-B', { turns: [{ user: 'hello-B', reply: 'hi-B' }] })], preset: 'chat' });
  // header standard + only a chat selection record => recorded preset is chat, treated as compatible
  assert.equal(result.report.segments[0].compatible, true);
  const mixed = makeSession('session-M', { preset: 'standard', selected: 'chat', turns: [{ user: 'hello-M', reply: 'hi-M' }] });
  // Add a second, different selection after the first turn (a mixed history)
  mixed.events.splice(mixed.events.length - 1, 0, { type: 'agent-preset/selected', seq: 0, time: 1700000000100, data: { agentPreset: 'standard' } });
  mixed.events.forEach((event, index) => { event.seq = index; });
  const prepared = prepareSegment({ id: 'session-M', role: 'target', header: mixed.header, events: mixed.events, preset: 'chat' });
  assert.equal(prepared.compatible, false);
  assert.equal(prepared.keptSeqs.some((seq) => mixed.events[seq].type === 'system/message'), false);
});

test('merge: references are remapped across reordering and replaced ranges stay valid', () => {
  // B exists first, so its time range is earlier than A's; the requested order B → A is chronological.
  const b = makeSession('session-B', {
    turns: [
      { user: 'msg-B1', reply: 'reply-B1', echo: true, injected: 'inject-B' },
      { user: 'msg-B2', reply: 'reply-B2', outcome: 'completed', toolCallId: 'call-B2', systemUpdate: 'SYSTEM-B-NEW' },
    ],
  });
  const a = makeSession('session-A', { turns: [{ user: 'msg-A', reply: 'reply-A', echo: true }] });
  const beforeB1 = b.events.findIndex((event) => event.type === 'user/message' && event.data.id === 'u-session-B-1');
  const result = merge({ target: a, sources: [b], order: ['session-B', 'session-A'], preset: 'standard' });
  assert.deepEqual(audit(result).problems, []);
  // the replace event of B now points at B's remapped injection/user node; C-style ordering put B first
  const replaceB = result.events.find((event) => event.type === 'user/message' && event.data.id === 'echo-session-B-1');
  assert.ok(replaceB);
  assert.ok(replaceB.seq > 0);
  assert.equal(replaceB.surfaceOp.op, 'replace');
  const shadowed = result.events[replaceB.surfaceOp.startSeq];
  assert.equal(shadowed.type, 'user/message');
  assert.equal(shadowed.data.id, 'u-session-B-1');
  assert.equal(result.events[replaceB.surfaceOp.endSeq].data.id, 'inj-session-B-1');
  assert.deepEqual(replaceB.sourceEventSeqs, [replaceB.surfaceOp.startSeq, replaceB.surfaceOp.endSeq]);
  assert.ok(replaceB.surfaceOp.startSeq < replaceB.seq);
  assert.ok(replaceB.surfaceOp.endSeq < replaceB.seq);
  // B's system prompt rebuild was dropped because initial system prompt of a source does not travel
  assert.equal(result.events.some((event) => event.data && event.data.message && event.data.message.id === 'sys-up-session-B-2'), false);
  // A's replace is remapped after the moved B segment
  const replaceA = result.events.find((event) => event.type === 'user/message' && event.data.id === 'echo-session-A-1');
  assert.ok(replaceA);
  assert.equal(result.events[replaceA.surfaceOp.startSeq].data.id, 'u-session-A-1');
  // user message seqs differ from the original log (B is shifted)
  assert.notEqual(beforeB1, result.events.find((event) => event.type === 'user/message' && event.data.id === 'echo-session-B-1').surfaceOp.startSeq);
});

test('merge: tool updates keep headerSeq pointing at their remapped request header', () => {
  const b = makeSession('session-B', { turns: [{ user: 'hello-B', reply: 'reply-B', injected: 'inj-B' }, { user: 'second-B', reply: 'reply-B2', outcome: 'completed', toolCallId: 'call-B', toolUpdate: 'new_tool' }] });
  const a = makeSession('session-A', { turns: [{ user: 'hello-A', reply: 'reply-A' }] });
  const result = merge({ target: a, sources: [b], order: ['session-B', 'session-A'], preset: 'standard' });
  assert.deepEqual(audit(result).problems, []);
  const updates = result.events.filter((event) => event.type === 'developer/message' && String(event.data.message.id).includes('dev-up-session-B'));
  assert.equal(updates.length, 1);
  const headerSeq = updates[0].data.headerSeq;
  assert.equal(result.events[headerSeq].type, 'request/header');
  assert.ok(result.events[headerSeq].data.header.tools.some((tool) => tool.name === 'new_tool'));
  assert.ok(headerSeq < updates[0].seq);
});

test('merge: trailing failure detection only trims the trailing run of unhealthy turns', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } },
    { seq: 2, type: 'turn/start', data: { turn: 2 } },
    { seq: 3, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    { seq: 4, type: 'session/title', data: { title: 'x' } },
  ];
  assert.deepEqual(trailingFailureCut(events), { cut: 5, droppedTurns: [] });
  events.push({ seq: 5, type: 'turn/start', data: { turn: 3 } });
  events.push({ seq: 6, type: 'turn/end', data: { turn: 3, reason: { kind: 'aborted', reason: 'user' } } });
  events.push({ seq: 7, type: 'turn/start', data: { turn: 4 } });
  events.push({ seq: 8, type: 'turn/end', data: { turn: 4, reason: { kind: 'interrupted' } } });
  const cut = trailingFailureCut(events);
  assert.equal(cut.cut, 5);
  assert.deepEqual(cut.droppedTurns.map((turn) => [turn.turn, turn.reason, turn.startSeq, turn.endSeq]), [[3, 'aborted', 5, 6], [4, 'interrupted', 7, 8]]);
  events.push({ seq: 9, type: 'turn/start', data: { turn: 5 } });
  events.push({ seq: 10, type: 'user/message', data: { role: 'user' } });
  const open = trailingFailureCut(events);
  assert.equal(open.cut, 5);
  assert.deepEqual(open.droppedTurns.map((turn) => turn.reason), ['aborted', 'interrupted', null]);
  // a healthy final turn means the earlier failed turn stays
  events.push({ seq: 11, type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } });
  assert.equal(trailingFailureCut(events).cut, events.length);
});

test('merge: source start detection uses the first real user message (not bootstrap user/approval records)', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'system/message', data: {} },
    { seq: 3, type: 'user/message', data: { source: { kind: 'user-approval' } } },
    { seq: 4, type: 'user/message', data: { source: { kind: 'time-context' } } },
    { seq: 5, type: 'user/message', data: { source: { kind: 'user' } } },
    { seq: 6, type: 'assistant/message', data: {} },
  ];
  assert.deepEqual(sourceStartOf(events), { firstRealIndex: 5, turnStartIndex: 0, stepStartIndex: 1 });
  assert.equal(sourceStartOf(events.filter((event) => event.data && event.data.source && event.data.source.kind !== 'user' && event.type === 'user/message')), null);
});

test('merge: invalid inputs are rejected with descriptive errors', () => {
  const a = makeSession('session-A', { turns: [{ user: 'hello-A', reply: 'hi-A' }] });
  const b = makeSession('session-B', { turns: [{ user: 'hello-B', reply: 'hi-B' }] });
  assert.throws(() => merge({ target: a, sources: [b], preset: '' }), /Agent preset/);
  assert.throws(() => merge({ target: a, sources: [], preset: 'standard' }), /at least one source/);
  assert.throws(() => merge({ target: a, sources: [b], order: ['session-B', 'session-B'], preset: 'standard' }), /order/);
  assert.throws(() => merge({ target: a, sources: [b], order: ['session-B'], preset: 'standard' }), /order/);
  assert.throws(() => merge({ target: a, sources: [a], preset: 'standard' }), /target cannot also be a source/);
  const noUser = makeSession('session-empty', { turns: [] });
  assert.throws(() => merge({ target: a, sources: [noUser], preset: 'standard' }), /no real user message/);
  const old = { ...a, header: { ...a.header, version: 3 } };
  assert.throws(() => merge({ target: old, sources: [b], preset: 'standard' }), /unsupported session format/);
  assert.throws(() => merge({ target: a, sources: [b], preset: 'standard', cwd: '' }), /workspace path/);
});

test('merge: effective preset follows the last selection record, otherwise the header', () => {
  const events = [
    { type: 'agent-preset/selected', data: { agentPreset: 'chat' } },
    { type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
  ];
  assert.equal(effectivePresetOf({ agentPreset: 'ptc' }, events), 'standard');
  assert.equal(effectivePresetOf({ agentPreset: 'ptc' }, []), 'ptc');
  assert.equal(effectivePresetOf({}, []), null);
});

test('merge: session time ranges must be disjoint and newer sessions stay at the end', () => {
  const early = makeSession('session-early', { title: '早', createdAt: 1_000_000, turns: [{ user: 'hello-early', reply: 'r-early' }] });
  const late = makeSession('session-late', { title: '晚', createdAt: 3_000_000, turns: [{ user: 'hello-late', reply: 'r-late' }] });
  const middle = makeSession('session-middle', { title: '中', createdAt: 2_000_000, turns: [{ user: 'hello-middle', reply: 'r-middle' }] });

  // Without an explicit order, the earliest range goes first regardless of the target/source roles.
  const result = merge({ target: late, sources: [early, middle], preset: 'standard' });
  assert.deepEqual(result.report.order, ['session-early', 'session-middle', 'session-late']);
  assert.deepEqual(audit(result).problems, []);
  const out = texts(result);
  const positions = ['hello-early', 'hello-middle', 'hello-late'].map((text) => out.indexOf(text));
  assert.deepEqual(positions, positions.slice().sort((left, right) => left - right));
  // The latest session is the target: its initial system prompt is still hosted in the opening step of the earliest one.
  const head = result.events.find((event) => event.type === 'system/message');
  assert.equal(head.data.message.id, 'sys-session-late');
  assert.equal(head.data.turn, 1);
  assert.equal(head.data.step, 1);
  assert.equal(result.events.find((event) => event.surfaceOp !== undefined).seq, head.seq);
  assert.equal(result.report.headProvider, 'session-late');

  // A chronological explicit order is accepted.
  const explicit = merge({ target: late, sources: [early, middle], order: ['session-early', 'session-middle', 'session-late'], preset: 'standard' });
  assert.deepEqual(explicit.report.order, ['session-early', 'session-middle', 'session-late']);
  assert.deepEqual(audit(explicit).problems, []);

  // Putting a newer session in front of an older one is refused, with the hint that it belongs at the end.
  for (const badOrder of [
    ['session-late', 'session-early', 'session-middle'],
    ['session-early', 'session-late', 'session-middle'],
    ['session-middle', 'session-early', 'session-late'],
  ]) {
    assert.throws(() => merge({ target: late, sources: [early, middle], order: badOrder, preset: 'standard' }), /newer sessions belong at the end/);
  }

  // Overlapping ranges are refused regardless of the order, even when sorted by start time.
  const overlapEarly = makeSession('session-overlap-a', { createdAt: 5_000_000, turns: [{ user: 'overlap-a', reply: 'r-overlap-a' }] });
  const overlapLate = makeSession('session-overlap-b', { createdAt: 5_000_010, turns: [{ user: 'overlap-b', reply: 'r-overlap-b' }] });
  assert.throws(() => merge({ target: overlapLate, sources: [overlapEarly], order: ['session-overlap-a', 'session-overlap-b'], preset: 'standard' }), /time ranges overlap/);
  assert.throws(() => merge({ target: overlapLate, sources: [overlapEarly], preset: 'standard' }), /time ranges overlap/);

  // Sharing only the boundary instant still counts as an overlap.
  const first = makeSession('session-touch-a', { title: '端点早', createdAt: 7_000_000, turns: [{ user: 'touch-a', reply: 'r-touch-a' }] });
  const firstEffectiveEnd = sessionTimeRange(first.header, first.events).end;
  // The inherited-excluded session/title after the last turn must not stretch the effective range.
  assert.ok(firstEffectiveEnd < first.events.at(-1).time);
  const touching = makeSession('session-touch-b', { createdAt: firstEffectiveEnd, turns: [{ user: 'touch-b', reply: 'r-touch-b' }] });
  assert.throws(() => merge({ target: touching, sources: [first], order: ['session-touch-a', 'session-touch-b'], preset: 'standard' }), /time ranges overlap/);

  // One millisecond of separation is enough for disjoint ranges, and the older session stays in front.
  const after = makeSession('session-after', { createdAt: firstEffectiveEnd + 1, turns: [{ user: 'after', reply: 'r-after' }] });
  const adjacent = merge({ target: after, sources: [first], order: ['session-touch-a', 'session-after'], preset: 'standard' });
  assert.deepEqual(audit(adjacent).problems, []);
  assert.deepEqual(adjacent.report.order, ['session-touch-a', 'session-after']);
  assert.deepEqual(adjacent.events.filter((event) => event.type === 'user/message').map((event) => event.data.content[0].text), ['touch-a', 'after']);
});

test('merge: trailing failed turns are removed from every participant and never stretch the effective time range', () => {
  // Three same-project sessions whose raw tails overlap: each one has a failed final turn and
  // late presentation/end-seed records long after its last healthy reply.
  const first = makeSession('session-first', {
    title: '第一会话',
    createdAt: 1_000_000,
    turns: [{ user: 'first-q1', reply: 'first-a1' }, { user: 'first-q2', reply: 'first-a2' }, { user: 'first-failed-late', outcome: 'error' }],
  });
  const firstFailedStart = first.events.findIndex((event) => event.type === 'turn/start' && event.data.turn === 3);
  for (const event of first.events.slice(firstFailedStart)) event.time += 50_000_000;
  first.events.push({ type: 'session/end-seed', seq: first.events.length, time: 80_000_000, data: {} });

  const second = makeSession('session-second', {
    title: '中间会话',
    createdAt: 10_000_000,
    turns: [{ user: 'second-q1', reply: 'second-a1' }, { user: 'second-q2', reply: 'second-a2' }, { user: 'second-failed-late', outcome: 'error' }],
  });
  const secondFailedStart = second.events.findIndex((event) => event.type === 'turn/start' && event.data.turn === 3);
  for (const event of second.events.slice(secondFailedStart)) event.time += 100_000_000;
  second.events.push({ type: 'session/end-seed', seq: second.events.length, time: 300_000_000, data: {} });

  const third = makeSession('session-third', {
    title: '最新会话',
    createdAt: 200_000_000,
    turns: [{ user: 'third-q1', reply: 'third-a1' }, { user: 'third-failed-late', outcome: 'error' }],
  });
  const thirdFailedStart = third.events.findIndex((event) => event.type === 'turn/start' && event.data.turn === 2);
  for (const event of third.events.slice(thirdFailedStart)) event.time += 200_000_000;
  third.events.push({ type: 'session/end-seed', seq: third.events.length, time: 500_000_000, data: {} });

  // Effective ranges ignore the failed tail and the non-inherited late records; the three sessions are ordered and disjoint again.
  const r1 = sessionTimeRange(first.header, first.events);
  const r2 = sessionTimeRange(second.header, second.events);
  const r3 = sessionTimeRange(third.header, third.events);
  assert.ok(r1.end < 50_000_000);
  assert.ok(r2.end < 110_000_000);
  assert.ok(r3.end < 400_000_000);
  assert.ok(r1.start <= r1.end && r1.end < r2.start && r2.end < r3.start);
  assert.equal(timeRangesOverlap(r1, r2), false);
  assert.equal(timeRangesOverlap(r2, r3), false);

  // The newest third session is the target; the older two are sources. Every trailing failed turn is removed.
  const result = mergeLogs({ target: third, sources: [first, second], preset: 'standard', newId: 'session-merged-test', cwd: CWD, createdAt: 900_000_000, now: 900_000_000 });
  assert.deepEqual(result.report.order, ['session-first', 'session-second', 'session-third']);
  assert.equal(result.header.agentPreset, 'standard');
  assert.equal(result.title, '最新会话');
  const out = texts(result);
  for (const text of ['first-q1', 'first-a1', 'first-q2', 'first-a2', 'second-q1', 'second-a1', 'second-q2', 'second-a2', 'third-q1', 'third-a1']) {
    assert.ok(out.includes(text), 'missing healthy content ' + text);
  }
  assert.ok(out.indexOf('first-q2') < out.indexOf('second-q1'));
  assert.ok(out.indexOf('second-q2') < out.indexOf('third-q1'));
  // No user message or content from any dropped trailing failed turn survives, target included.
  for (const text of ['first-failed-late', 'second-failed-late', 'third-failed-late']) assert.equal(out.includes(text), false, text + ' leaked from a dropped failed turn');
  const byId = new Map(result.report.segments.map((segment) => [segment.id, segment]));
  assert.deepEqual(byId.get('session-first').droppedFailedTurns.map((turn) => turn.reason), ['error']);
  assert.deepEqual(byId.get('session-second').droppedFailedTurns.map((turn) => turn.reason), ['error']);
  assert.deepEqual(byId.get('session-third').droppedFailedTurns.map((turn) => turn.reason), ['error']);
  // Only the merged title is appended; no late metadata or failed turn events enter the result.
  assert.equal(result.events.filter((event) => event.type === 'session/title').length, 1);
  assert.equal(result.events.some((event) => event.type === 'session/end-seed'), false);
  assert.equal(result.events.filter((event) => event.type === 'turn/start').length, 2 + 2 + 1);
  // The environment head still comes from the target (third segment) and is hosted in the first segment's opening step.
  assert.equal(result.report.headProvider, 'session-third');
  const head = result.events[result.report.protectedHeadSeq];
  assert.equal(head.type, 'system/message');
  assert.equal(head.data.message.id, 'sys-session-third');
  assert.equal(head.data.turn, 1);
  assert.equal(head.data.step, 1);
  assert.equal(result.events[head.seq - 1].type, 'step/start');
  assert.deepEqual(audit(result).problems, []);
});

test('merge: the selected preset must be recorded by a participating session', () => {
  const standard = makeSession('session-A', { preset: 'standard', turns: [{ user: 'hello-A', reply: 'hi-A' }] });
  const ptc = makeSession('session-B', { preset: 'ops-ptc', turns: [{ user: 'hello-B', reply: 'hi-B' }] });
  assert.throws(() => merge({ target: standard, sources: [ptc], preset: 'chat' }), /no compatible initial system prompt/);
  assert.throws(() => merge({ target: ptc, sources: [standard], preset: 'cordis' }), /no compatible initial system prompt/);
});

test('merge: DSH 0.4.1 historical cordis segments resolve to standard only through the declared alias', () => {
  const aliases = { cordis: 'standard' };
  assert.equal(resolvePresetId('cordis', aliases), 'standard');
  assert.equal(resolvePresetId('standard', aliases), 'standard');
  assert.equal(resolvePresetId('chat', aliases), 'chat');
  assert.equal(resolvePresetId('cordis', {}), 'cordis');
  const oldCordis = makeSession('session-old-cordis', {
    preset: 'standard', selected: 'cordis', title: '旧创造会话',
    turns: [{ user: 'old-cordis-q', reply: 'old-cordis-a' }],
  });
  const oldStandard = makeSession('session-old-standard', {
    preset: 'standard', title: '旧传统会话',
    turns: [{ user: 'old-std-q', reply: 'old-std-a' }],
  });
  assert.equal(presetCompatibility(oldCordis.header, oldCordis.events, 'standard', aliases).compatible, true);
  assert.equal(presetCompatibility(oldCordis.header, oldCordis.events, 'standard').compatible, false);
  const result = mergeLogs({
    target: oldStandard, sources: [oldCordis], preset: 'cordis', presetAliases: aliases,
    newId: 'session-merged-test', cwd: CWD, createdAt: Date.now() + 1_000_000, now: Date.now() + 1_000_000,
  });
  assert.equal(result.header.agentPreset, 'standard');
  assert.equal(result.report.preset, 'standard');
  assert.deepEqual(audit(result).problems, []);
  const segments = new Map(result.report.segments.map(segment => [segment.id, segment]));
  assert.equal(segments.get('session-old-cordis').sourcePreset, 'standard');
  assert.equal(segments.get('session-old-cordis').compatible, true);
  // The historical Creator selection is not treated as a foreign preset and
  // its original system prompt remains available when it is the head donor.
  const oldOnly = makeSession('session-old-only', {
    preset: 'standard', selected: 'cordis', turns: [{ user: 'q-old', reply: 'a-old' }],
  });
  const oldOnlySource = makeSession('session-old-only-source', {
    preset: 'standard', selected: 'cordis', turns: [{ user: 'q-old-2', reply: 'a-old-2' }],
  });
  const oldOnlyResult = mergeLogs({
    target: oldOnly, sources: [oldOnlySource], preset: 'standard', presetAliases: aliases,
    newId: 'session-merged-test', cwd: CWD, createdAt: Date.now() + 2_000_000, now: Date.now() + 2_000_000,
  });
  assert.equal(oldOnlyResult.report.headProvider, 'session-old-only');
  assert.equal(oldOnlyResult.events.find(event => event.type === 'system/message').data.message.id, 'sys-session-old-only');
  assert.ok(oldOnlyResult.events.some(event => event.type === 'agent-preset/selected' && event.data.agentPreset === 'cordis'));
  assert.deepEqual(audit(oldOnlyResult).problems, []);
  // A profile with its own declared `cordis` does not receive the alias.
  const customCordis = makeSession('session-custom-cordis', {
    preset: 'cordis', selected: 'cordis', turns: [{ user: 'q-custom', reply: 'a-custom' }],
  });
  const customResult = mergeLogs({
    target: customCordis, sources: [oldOnlySource], preset: 'cordis', presetAliases: {},
    newId: 'session-merged-test', cwd: CWD, createdAt: Date.now() + 3_000_000, now: Date.now() + 3_000_000,
  });
  assert.equal(customResult.header.agentPreset, 'cordis');
  assert.equal(customResult.report.segments.find(segment => segment.id === 'session-custom-cordis').compatible, true);
});
