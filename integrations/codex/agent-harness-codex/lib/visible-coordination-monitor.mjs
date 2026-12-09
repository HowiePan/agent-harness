import { resolve } from 'node:path';
import { digestJson } from '../../../../src/common/canonical.mjs';
import { assertHarnessWritePath } from '../../../../src/common/write-boundary.mjs';
import { atomicWriteJson, readJson } from '../../../../src/kernel/atomic-io.mjs';

const samePath = (left, right) => process.platform === 'win32'
  ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
  : resolve(left) === resolve(right);
const hasTurn = event => [event?.session_id, event?.turn_id, event?.cwd]
  .every(value => typeof value === 'string' && value.length > 0);
const turnFile = (event, bindingsDir, controlRoot) => assertHarnessWritePath(resolve(bindingsDir,
  'visible-turns', `${digestJson([event.session_id, event.turn_id])}.json`), 'Visible turn', controlRoot);
const monitorFile = ({ dataRoot, controlRoot, commandId }) => assertHarnessWritePath(resolve(dataRoot,
  'coordination-monitor', `${digestJson(commandId)}.json`), 'Visible coordination monitor', controlRoot);

export const isVisibleCoordinatorRunning = async ({ dataRoot, controlRoot, commandId, intentDigest, sessionId, pid }) => {
  const monitor = await readJson(monitorFile({ dataRoot, controlRoot, commandId }), null);
  return monitor?.status === 'running' && monitor.intentDigest === intentDigest
    && monitor.sessionId === sessionId && monitor.pid === pid;
};

export const trackVisibleTurn = async ({ event, bindingsDir, intent }) => {
  if (!hasTurn(event) || event.session_id !== intent.codexSessionId || !samePath(event.cwd, intent.executionWorkspaceRoot)) return;
  const { dataRoot, controlRoot } = intent.harness;
  await atomicWriteJson(turnFile(event, bindingsDir, controlRoot), {
    cwd: event.cwd, dataRoot, commandId: intent.commandId, intentDigest: intent.intentDigest,
  }, { root: controlRoot });
};

export const monitorVisibleCoordination = async (intent, operation) => {
  const { dataRoot, controlRoot } = intent.harness;
  const file = monitorFile({ dataRoot, controlRoot, commandId: intent.commandId });
  const record = { intentDigest: intent.intentDigest, sessionId: intent.codexSessionId, pid: process.pid };
  await atomicWriteJson(file, { ...record, status: 'running' }, { root: dataRoot });
  try { return await operation(); }
  finally { await atomicWriteJson(file, { ...record, status: 'exited' }, { root: dataRoot }); }
};

export const checkVisibleCoordinationStop = async ({ event, bindingsDir, controlRoot }) => {
  if (!hasTurn(event) || event.stop_hook_active) return {};
  const turn = await readJson(turnFile(event, bindingsDir, controlRoot), null);
  if (!turn || !samePath(event.cwd, turn.cwd)) return {};
  const monitor = await readJson(monitorFile({ ...turn, controlRoot }), null);
  if (monitor?.status !== 'running' || monitor.intentDigest !== turn.intentDigest || monitor.sessionId !== event.session_id) return {};
  let running = Number.isSafeInteger(monitor.pid) && monitor.pid > 0;
  if (running) {
    try { process.kill(monitor.pid, 0); }
    catch (error) { running = error.code === 'EPERM'; }
  }
  const instruction = running
    ? '继续监控已有终端会话，处理它原样发出的宿主请求，直到收到终态或确实需要用户决定。'
    : '协调器进程已退出。核对该命令的最新 Authority 和宿主证据，按运维流程准备恢复。';
  return { decision: 'block', reason: `Agent Harness 命令 ${turn.commandId} 仍缺少完整的协调退出记录。${instruction} 禁止重放原命令、重启旧协调器或自行生成新命令。` };
};
