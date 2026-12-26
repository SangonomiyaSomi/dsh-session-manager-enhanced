import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeLogs } from '../lib/merge.js';

/** Build a v4 session with one completed user turn, carrying durable panel metadata. */
function sessionWithPanelData(id, base, role) {
  let time = base;
  const events = [];
  const add = (type, data, extra = {}) => {
    events.push({ seq: events.length, type, time: time++, data, ...extra });
    return events.length - 1;
  };
  const preset = 'standard';
  if (role === 'source') {
    add('subagent/catalog', { version: 3, childId: 'child-source-prefix', childCreatedAt: base, mode: 'continuable', label: '前缀目录子代理', name: 'prefix-worker' });
    add('plugin:timeline/tree', { version: 1, sessionId: id, callId: 'call-prefix-tree', tree: { id: 'tree-source-prefix', title: '前缀时间线', tasks: [], createdAt: base } });
  } else {
    add('permission/preset', { preset: 'danger-full-access' });
    add('sandbox/mode', { mode: 'danger-full-access' });
    add('approval/policy', { policy: 'never' });
  }
  add('turn/start', { turn: 1 });
  add('step/start', { turn: 1, step: 1 });
  const sysSeq = add('system/message', { turn: 1, step: 1, message: { role: 'system', id: 'sys-' + id, content: [{ type: 'text', text: 'SYSTEM-' + id }] } }, { surfaceOp: 'append' });
  const headerSeq = add('request/header', { header: { config: { provider: 'test', model: 'test-model' }, tools: [{ name: 'pwsh', description: 'shell', parameters: { type: 'object' } }] }, reason: 'initial' });
  add('developer/message', { turn: 1, step: 1, headerSeq, message: { role: 'developer', id: 'dev-' + id, source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'pwsh' }] } }, { surfaceOp: 'append' });
  add('request/context', { provider: 'test', model: 'test-model', contextWindow: 128000, systemPromptUpdate: 'in-history' });
  const userSeq = add('user/message', { role: 'user', id: 'u-' + id, content: [{ type: 'text', text: '问题-' + role }], source: { kind: 'user' } }, { surfaceOp: 'append' });

  // Durable metadata written during the healthy turn: titles, goals, todos, team, commands, approvals, deliverables.
  add('session/title', { title: role === 'target' ? '第一阶段标题' : '第二阶段标题', messageSeqs: [userSeq], source: { kind: 'user' } });
  add('session/title-llm-request', { titleProvider: 'test', messageSeqs: [userSeq], route: { provider: 'test', model: 'test' }, system: 'x', messages: [], maxTokens: 64 });
  add('web/deepseek-search-llm-request', { endpoint: 'x', apiVersion: 'v1', body: { model: 'test', messages: [] } });
  add('goal/change', { kind: 'set', version: 1, operation: 'set', goal: { id: 'goal-' + role, revision: 1, objective: '保留所有面板信息', phase: 'active', maxGoalRounds: 8 }, roundsStarted: 0, createdAt: time, updatedAt: time });
  add('todo/write', { todos: [{ content: '保留变更请求与时间线', status: 'completed' }] });
  add('team/mode', { enabled: true });
  add('command/run', { commandId: 'cmd-' + role, name: 'compact', args: '', source: { kind: 'user' } });
  add('command/done', { commandId: 'cmd-' + role, kind: 'success', text: 'done' });
  add('approval/asked', { id: 'approval-' + role, toolName: 'pwsh', callId: 'call-approval-' + role, reason: '需要授权' });
  add('approval/decided', { id: 'approval-' + role, outcome: 'approved' });
  add('deliverables/presented', { turn: 1, callId: 'call-deliver-' + role, files: [{ path: 'report.md', description: '报告' }] });
  add('subagent/catalog', { version: 3, childId: role === 'target' ? 'child-target-1' : 'child-source-history', childCreatedAt: base, mode: 'continuable', label: role === 'target' ? '目标子代理' : '来源子代理', name: role === 'target' ? 'target-worker' : 'source-worker' });
  add('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'inj-1', role: 'user', content: [{ type: 'text', text: '队列注入' }], source: { kind: 'agent' } }], removedCount: 0, outcome: 'ok' });
  add('agent-preset/selected', { agentPreset: preset });
  if (role === 'source') add('agent-preset/selected', { agentPreset: 'foreign-preset' });

  // Forge change-request bindings, plugin timeline records and translator records.
  add('plugin:forge-session/binding', { action: role === 'target' ? 'dismiss' : 'track', url: 'https://github.com/example/repo/pull/' + (role === 'target' ? '7' : '42') });
  add('plugin:timeline/tree', { version: 1, sessionId: id, callId: 'call-tree-' + role, tree: { id: 'tree-' + role, title: '时间线-' + role, tasks: [], createdAt: base } });
  add('plugin:timeline/request', { version: 1, sessionId: id, id: 'timeline-request-' + role, contextSeq: userSeq, prefixLength: 12, request: { provider: 'test', model: 'test', purpose: 'timeline', sessionId: id, messages: [] } });
  add('plugin:timeline/report', { version: 1, sessionId: id, report: { id: 'timeline-report-' + role, level: 0, start: base, end: base, contextSeq: userSeq, toolCount: 1 } });
  if (role === 'target') add('plugin:timeline/select', { version: 1, sessionId: id, callId: 'call-tree-target', treeId: 'tree-target' });
  const translatorSeq = add('plugin:translator/request', { provider: 'bing', text: 'hello', sourceLanguage: 'en', targetLanguage: 'zh', recipe: 'test' });
  add('plugin:translator/result', { requestSeq: translatorSeq, text: '你好' });

  // These protocol records must never travel into the merged log.
  add('session/end-seed', {});
  add('environment/change', { id: 'environment-' + role });
  add('session-log-deepseek/delivery-accepted', { messageId: 'delivery-' + role });

  add('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', id: 'a-' + role, content: [{ type: 'text', text: '回答-' + role }] }, stream: [] }, { surfaceOp: 'append' });
  add('step/end', { turn: 1, step: 1 });
  add('turn/end', { turn: 1, reason: { kind: 'completed' } });
  return { id, header: { type: 'session', version: 4, id, createdAt: base, cwd: 'C:\\work', isSeeded: false, delegationDepth: 0, agentPreset: preset }, events, marks: { userSeq, translatorSeq, sysSeq } };
}

test('merge: durable panel metadata from every participant survives with ids, references and seqs rewritten', () => {
  const target = sessionWithPanelData('session-target-history', 1_000_000, 'target');
  const source = sessionWithPanelData('session-source-history', 2_000_000, 'source');
  const result = mergeLogs({ target, sources: [source], preset: 'standard', newId: 'session-merged-preserve', cwd: 'C:\\work', createdAt: 9_000_000, now: 9_000_000 });
  const { events } = result;
  assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index));
  const of = (type) => events.filter((event) => event.type === type);
  const text = JSON.stringify(events);

  // Subagent catalog, Forge bindings and timeline records from both segments are present.
  assert.deepEqual(of('subagent/catalog').map((event) => event.data.childId), ['child-target-1', 'child-source-prefix', 'child-source-history']);
  assert.deepEqual(of('plugin:forge-session/binding').map((event) => event.data.action + ':' + event.data.url.split('/').pop()), ['dismiss:7', 'track:42']);
  assert.deepEqual(of('plugin:timeline/tree').map((event) => event.data.tree.id), ['tree-target', 'tree-source-prefix', 'tree-source']);
  assert.equal(of('plugin:timeline/request').length, 2);
  assert.equal(of('plugin:timeline/report').length, 2);
  assert.equal(of('plugin:timeline/select').length, 1);

  // Every plugin record follows the merged session; contextSeq/requestSeq point at the remapped events.
  for (const event of events.filter((item) => item.type.startsWith('plugin:timeline/'))) {
    assert.equal(event.data.sessionId, 'session-merged-preserve');
    assert.equal(JSON.stringify(event.data).includes(target.id) || JSON.stringify(event.data).includes(source.id), false);
  }
  for (const request of of('plugin:timeline/request')) {
    assert.equal(events[request.data.contextSeq].type, 'user/message');
    assert.equal(request.data.request.sessionId, 'session-merged-preserve');
  }
  for (const report of of('plugin:timeline/report')) assert.equal(events[report.data.report.contextSeq].type, 'user/message');
  for (const translated of of('plugin:translator/result')) assert.equal(events[translated.data.requestSeq].type, 'plugin:translator/request');

  // Titles, goals, todos, teams, commands, approvals, deliverables and inbox injections are durable facts.
  assert.equal(of('session/title').length, 3);
  assert.equal(events.at(-1).type, 'session/title');
  assert.equal(events.at(-1).data.title, result.title);
  for (const title of of('session/title')) for (const seq of title.data.messageSeqs) assert.equal(events[seq].type, 'user/message');
  assert.equal(of('session/title-llm-request').length, 2);
  assert.equal(of('web/deepseek-search-llm-request').length, 2);
  assert.equal(of('goal/change').length, 2);
  assert.equal(of('todo/write').length, 2);
  assert.equal(of('team/mode').length, 2);
  assert.deepEqual(of('command/run').map((event) => event.data.commandId), ['cmd-target', 'cmd-source']);
  assert.deepEqual(of('command/done').map((event) => event.data.commandId), ['cmd-target', 'cmd-source']);
  assert.deepEqual(of('approval/asked').map((event) => event.data.id), ['approval-target', 'approval-source']);
  assert.deepEqual(of('approval/decided').map((event) => event.data.id), ['approval-target', 'approval-source']);
  assert.equal(of('deliverables/presented').length, 2);
  assert.deepEqual(of('agent/inbox/spliced').map((event) => event.data.inserted[0].id), ['inj-1', 'inj-1']);
  // A recorded selection equal to the chosen preset is true history; a foreign preset selection is not.
  assert.deepEqual(of('agent-preset/selected').map((event) => event.data.agentPreset), ['standard', 'standard']);
  assert.equal(text.includes('foreign-preset'), false);

  // Only protocol records are dropped, and no dangling references or old session ids remain.
  for (const dropped of ['session/end-seed', 'environment/change', 'session-log-deepseek/delivery-accepted']) assert.equal(of(dropped).length, 0, dropped);
  for (const event of events) {
    const data = event.data || {};
    for (const field of ['headerSeq', 'requestSeq', 'contextSeq']) {
      if (Object.hasOwn(data, field)) assert.ok(Number.isInteger(data[field]) && data[field] >= 0 && data[field] < events.length, `${event.type}.${field}`);
    }
    if (data.report && Object.hasOwn(data.report, 'contextSeq')) assert.ok(events[data.report.contextSeq].type === 'user/message');
  }
  assert.equal(result.report.segments.every((segment) => segment.droppedTypeCounts['subagent/catalog'] === undefined), true);
  assert.equal(result.events.some((event) => event.type === 'environment/change'), false);
});
