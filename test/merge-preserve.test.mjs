import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeLogs, sessionTimeRange } from '../lib/merge.js';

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

/** Build a v4 session with one completed turn and the given Agent Teams events. */
function sessionWithTeamBoard(id, base, teamEvents = []) {
  let time = base;
  const events = [];
  const add = (type, data, extra = {}) => {
    events.push({ seq: events.length, type, time: time++, data, ...extra });
    return events.length - 1;
  };
  add('turn/start', { turn: 1 });
  add('step/start', { turn: 1, step: 1 });
  add('system/message', { turn: 1, step: 1, message: { role: 'system', id: 'sys-' + id, content: [{ type: 'text', text: 'SYSTEM-' + id }] } }, { surfaceOp: 'append' });
  add('user/message', { role: 'user', id: 'u-' + id, content: [{ type: 'text', text: '问题-' + id }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  for (const teamEvent of teamEvents) {
    add(teamEvent.type, structuredClone(teamEvent.data), teamEvent.time !== undefined ? { time: teamEvent.time } : {});
  }
  add('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', id: 'a-' + id, content: [{ type: 'text', text: '回答-' + id }] }, stream: [] }, { surfaceOp: 'append' });
  add('step/end', { turn: 1, step: 1 });
  add('turn/end', { turn: 1, reason: { kind: 'completed' } });
  return {
    id,
    header: { type: 'session', version: 4, id, createdAt: base, cwd: 'C:\\work', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' },
    events,
  };
}

function teamTaskData(teamId, task) {
  return {
    type: 'team/task',
    data: {
      version: 2,
      teamId,
      task: {
        id: 'task-1',
        revision: 1,
        subject: '共享任务',
        description: '说明',
        status: 'pending',
        blockedBy: [],
        writeScopes: [],
        ...task,
      },
    },
  };
}

test('merge: the newest self-owned Agent Teams board is re-homed to the new session id', () => {
  const target = sessionWithTeamBoard('session-team-target', 1_000_000, [
    { type: 'team/mode', data: { enabled: true } },
    teamTaskData('session-another-team', { id: 'task-1', revision: 1, subject: '另一个团队的任务' }),
  ]);
  const source = sessionWithTeamBoard('session-team-source', 2_000_000, [
    { type: 'team/mode', data: { enabled: true } },
    teamTaskData('session-team-source', { id: 'task-1', revision: 1, status: 'pending' }),
    teamTaskData('session-team-source', { id: 'task-1', revision: 2, status: 'in_progress', ownerId: 'child-worker', ownerName: 'worker' }),
    teamTaskData('session-team-source', { id: 'task-1', revision: 3, status: 'completed', ownerId: 'child-worker', ownerName: 'worker' }),
    teamTaskData('session-team-source', { id: 'task-2', revision: 1, status: 'pending', ownerId: 'session-team-source', ownerName: 'Lead' }),
  ]);
  const result = mergeLogs({ target, sources: [source], preset: 'standard', newId: 'session-team-merged', cwd: 'C:\\work', createdAt: 9_000_000, now: 9_000_000 });
  assert.equal(result.report.teamBoardDonor, source.id, 'the newest self-owned kept board is adopted');
  const teamTasks = result.events.filter((event) => event.type === 'team/task');
  assert.equal(teamTasks.length, 5, 'no team task history is dropped');
  assert.equal(teamTasks.filter((event) => event.data.teamId === 'session-another-team').length, 1, 'foreign team boards keep their identity');
  const adopted = teamTasks.filter((event) => event.data.teamId === 'session-team-merged');
  assert.deepEqual(adopted.map((event) => `${event.data.task.id}@${event.data.task.revision}:${event.data.task.status}`), ['task-1@1:pending', 'task-1@2:in_progress', 'task-1@3:completed', 'task-2@1:pending']);
  assert.equal(adopted[1].data.task.ownerId, 'child-worker', 'a child owner keeps its subagent identity');
  assert.equal(adopted[1].data.task.ownerName, 'worker');
  assert.equal(adopted[3].data.task.ownerId, 'session-team-merged', 'an owner pointing at the old root follows the merged session');
  assert.equal(adopted[3].data.task.ownerName, 'Lead');
  assert.equal(JSON.stringify(teamTasks).includes(source.id), false, 'no adopted task still points at the old root session id');
  const byTask = new Map();
  for (const event of adopted) {
    const task = event.data.task;
    const prior = byTask.get(task.id);
    assert.equal(task.revision, prior === undefined ? 1 : prior.revision + 1, 'the adopted board satisfies contiguous revisions');
    byTask.set(task.id, task);
  }
  assert.equal(byTask.get('task-1').status, 'completed');
  assert.equal(byTask.get('task-2').status, 'pending');
  assert.equal(result.events.some((event) => event.type === 'team/mode'), true, 'team mode selection remains present');
});

test('merge: only the newest self-owned team board is adopted when several participants have one', () => {
  const target = sessionWithTeamBoard('session-board-a', 1_000_000, [
    { type: 'team/mode', data: { enabled: true } },
    teamTaskData('session-board-a', { id: 'task-1', revision: 1, subject: '目标自有任务' }),
    teamTaskData('session-board-a', { id: 'task-1', revision: 2, subject: '目标自有任务', status: 'completed' }),
  ]);
  const source = sessionWithTeamBoard('session-board-b', 2_000_000, [
    { type: 'team/mode', data: { enabled: true } },
    teamTaskData('session-board-b', { id: 'task-1', revision: 1, subject: '最新自有任务' }),
    teamTaskData('session-board-b', { id: 'task-1', revision: 2, subject: '最新自有任务', status: 'in_progress' }),
    teamTaskData('session-board-b', { id: 'task-1', revision: 3, subject: '最新自有任务', status: 'completed' }),
  ]);
  const result = mergeLogs({ target, sources: [source], preset: 'standard', newId: 'session-board-merged', cwd: 'C:\\work', createdAt: 9_000_000, now: 9_000_000 });
  assert.equal(result.report.teamBoardDonor, source.id, 'the newest self-owned board wins over the older target board');
  const tasks = result.events.filter((event) => event.type === 'team/task');
  assert.equal(tasks.length, 5);
  assert.equal(tasks.filter((event) => event.data.teamId === source.id).length, 0);
  assert.deepEqual(tasks.filter((event) => event.data.teamId === 'session-board-a').map((event) => `${event.data.task.id}@${event.data.task.revision}`), ['task-1@1', 'task-1@2'], 'the older target board stays historical under its original teamId');
  assert.deepEqual(tasks.filter((event) => event.data.teamId === 'session-board-merged').map((event) => `${event.data.task.id}@${event.data.task.revision}:${event.data.task.status}`), ['task-1@1:pending', 'task-1@2:in_progress', 'task-1@3:completed'], 'the adopted board keeps revision continuity without mixing boards');
});

test('merge: team/task audit records are kept but do not stretch a session effective range', () => {
  const lateTaskTime = 9_000_000;
  const session = sessionWithTeamBoard('session-team-time', 1_000_000, [
    { ...teamTaskData('session-team-time', { id: 'task-1', revision: 1 }), time: lateTaskTime },
  ]);
  const range = sessionTimeRange(session.header, session.events);
  assert.ok(range.end < lateTaskTime, 'a late task-board update does not extend the effective time range');
  assert.equal(session.events.some((event) => event.type === 'team/task'), true);
});
