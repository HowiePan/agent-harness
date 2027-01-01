import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { digestJson, sha256 } from '../../../src/common/canonical.mjs';
import { assertHarnessWritePath } from '../../../src/common/write-boundary.mjs';
import { atomicWriteJson, readJson } from '../../../src/kernel/atomic-io.mjs';

const fail = (code, message, details = null) => {
  throw Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
};
const delay = ms => new Promise(done => setTimeout(done, ms));
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const allowedTools = new Set(['invoke_subagent', 'manage_subagents', 'send_message', 'wait_subagent']);
const normalizeHostPath = path => process.platform === 'win32' && path.startsWith('\\\\?\\') ? path.slice(4) : path;
const samePath = (left, right) => process.platform === 'win32'
  ? resolve(normalizeHostPath(left)).toLowerCase() === resolve(normalizeHostPath(right)).toLowerCase()
  : resolve(left) === resolve(right);
const inside = (root, path) => {
  const rel = process.platform === 'win32'
    ? relative(normalizeHostPath(root).toLowerCase(), normalizeHostPath(path).toLowerCase())
    : relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const assertNoSymlinkFile = async filePath => {
  const target = resolve(normalizeHostPath(filePath));
  const stats = await lstat(target);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    fail('ANTIGRAVITY_TRANSCRIPT_PATH_INVALID', 'Antigravity transcript path must be a regular non-symlink file.');
  }
  const canonical = await realpath(target);
  if (!samePath(canonical, target)) {
    fail('ANTIGRAVITY_TRANSCRIPT_PATH_INVALID', 'Antigravity transcript path contains a symbolic link.');
  }
  return canonical;
};

const statTranscriptActivity = async filePath => {
  try {
    const stats = await lstat(filePath);
    if (stats.isSymbolicLink() || !stats.isFile()) return null;
    return { mtimeMs: stats.mtimeMs, size: stats.size };
  } catch {
    return null;
  }
};

const statSubagentActivity = async safeSubagentPath => {
  const transcript = await statTranscriptActivity(safeSubagentPath);
  if (!transcript) return null;
  const tasksDir = resolve(dirname(safeSubagentPath), '..', 'tasks');
  const brainRoot = await realpath(resolve(dirname(safeSubagentPath), '..', '..', '..')).catch(() => null);
  let taskCount = 0;
  let totalTaskBytes = 0;
  let latestTaskMtimeMs = 0;
  const tasksStat = await lstat(tasksDir).catch(() => null);
  if (brainRoot && tasksStat && !tasksStat.isSymbolicLink() && tasksStat.isDirectory()) {
    const canonicalTasks = await realpath(tasksDir).catch(() => null);
    if (canonicalTasks && inside(brainRoot, canonicalTasks)) {
      for (const entry of await readdir(canonicalTasks, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        const fileStats = await statTranscriptActivity(resolve(canonicalTasks, entry.name));
        if (!fileStats) continue;
        taskCount += 1;
        totalTaskBytes += fileStats.size;
        latestTaskMtimeMs = Math.max(latestTaskMtimeMs, fileStats.mtimeMs);
      }
    }
  }
  return {
    transcriptMtimeMs: transcript.mtimeMs,
    transcriptSize: transcript.size,
    taskCount,
    totalTaskBytes,
    latestTaskMtimeMs,
  };
};

const subagentActivityChanged = (before, after) => Boolean(after
  && (!before
    || after.transcriptMtimeMs > before.transcriptMtimeMs
    || after.transcriptSize > before.transcriptSize
    || after.taskCount !== before.taskCount
    || after.totalTaskBytes !== before.totalTaskBytes
    || after.latestTaskMtimeMs > before.latestTaskMtimeMs));

const resolveSafeSubagentTranscriptPath = async (transcriptUri, parentTranscriptPath) => {
  if (typeof transcriptUri !== 'string' || !transcriptUri.length || !parentTranscriptPath) return null;
  let candidatePath = transcriptUri;
  if (transcriptUri.startsWith('file://')) {
    try { candidatePath = fileURLToPath(transcriptUri); }
    catch { return null; }
  }
  if (!isAbsolute(candidatePath)) return null;
  const brainRoot = await realpath(resolve(dirname(parentTranscriptPath), '..', '..', '..')).catch(() => null);
  if (!brainRoot) return null;
  try {
    const canonical = await assertNoSymlinkFile(candidatePath);
    return inside(brainRoot, canonical) ? canonical : null;
  } catch {
    return null;
  }
};

export const decodeAntigravityToolArgs = args => {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const decoded = {};
  for (const [key, raw] of Object.entries(args)) {
    if (typeof raw === 'string') {
      try { decoded[key] = JSON.parse(raw); }
      catch { decoded[key] = raw; }
    } else {
      decoded[key] = raw;
    }
  }
  return decoded;
};

const stripStepTimestamps = content => String(content ?? '')
  .replace(/^Created At:[^\r\n]*\r?\nCompleted At:[^\r\n]*\r?\n/, '');

const truncatedOutputFilePattern = /^The tool's output was truncated due to being too long\. You can find the full output in a file at (file:\/\/[^\r\n]+?)\.(?:\r?\n|$)/m;

export const resolveAntigravityToolOutput = async (rawContent, resolvedTranscriptPath = null) => {
  const body = stripStepTimestamps(rawContent).trim();
  const match = body.match(truncatedOutputFilePattern);
  if (!match) return rawContent;
  if (!resolvedTranscriptPath) {
    fail('ANTIGRAVITY_TRANSCRIPT_RESULT_INVALID', 'Truncated Antigravity tool output requires a bound transcript path to read its full output file.');
  }
  let candidatePath;
  try { candidatePath = fileURLToPath(match[1]); }
  catch { fail('ANTIGRAVITY_TRANSCRIPT_RESULT_INVALID', 'Truncated Antigravity tool output specifies an invalid file URI.'); }
  const stepsRoot = await realpath(resolve(dirname(resolvedTranscriptPath), '..', 'steps')).catch(() => null);
  if (!stepsRoot) {
    fail('ANTIGRAVITY_TRANSCRIPT_PATH_INVALID', 'Antigravity transcript steps directory is unavailable for truncated tool output.');
  }
  const canonical = await assertNoSymlinkFile(candidatePath);
  if (!inside(stepsRoot, canonical)) {
    fail('ANTIGRAVITY_TRANSCRIPT_PATH_INVALID', 'Truncated Antigravity tool output file escapes the bound conversation steps directory.');
  }
  return readFile(canonical, 'utf8');
};

export const parseAntigravityToolOutput = (toolName, args, rawContent) => {
  const body = stripStepTimestamps(rawContent).trim();
  if (toolName === 'invoke_subagent') {
    const marker = 'Created the following subagent:';
    const index = body.indexOf(marker);
    if (index < 0) fail('ANTIGRAVITY_TRANSCRIPT_RESULT_INVALID', 'invoke_subagent output does not declare a created subagent.');
    const tail = body.slice(index + marker.length).trim();
    const start = tail.indexOf('{');
    if (start < 0) fail('ANTIGRAVITY_TRANSCRIPT_RESULT_INVALID', 'invoke_subagent output is missing its subagent JSON payload.');
    let depth = 0;
    let end = -1;
    let inString = false;
    let escaped = false;
    for (let i = start; i < tail.length; i++) {
      const ch = tail[i];
      if (escaped) { escaped = false; continue; }
      if (ch === '\\' && inString) { escaped = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (!inString) {
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) { end = i + 1; break; }
        }
      }
    }
    if (end < 0) fail('ANTIGRAVITY_TRANSCRIPT_RESULT_INVALID', 'invoke_subagent JSON payload is incomplete.');
    const parsed = JSON.parse(tail.slice(start, end));
    if (typeof parsed?.conversationId !== 'string' || !parsed.conversationId.length) {
      fail('ANTIGRAVITY_TRANSCRIPT_RESULT_INVALID', 'invoke_subagent output lacks a valid conversationId.');
    }
    return parsed;
  }
  if (toolName === 'manage_subagents') {
    const action = args?.Action;
    if (action === 'list') {
      if (/^You have 0 active subagent\(s\)/i.test(body) || /^No active subagent/i.test(body)) {
        return { agents: [] };
      }
      const start = body.indexOf('[');
      const end = body.lastIndexOf(']');
      if (start < 0 || end < start) {
        fail('ANTIGRAVITY_TRANSCRIPT_RESULT_INVALID', 'manage_subagents list output is missing its JSON agent array.');
      }
      const agents = JSON.parse(body.slice(start, end + 1));
      if (!Array.isArray(agents)) fail('ANTIGRAVITY_TRANSCRIPT_RESULT_INVALID', 'manage_subagents list output must contain an array.');
      return { agents };
    }
    if (action === 'kill') {
      const match = body.match(/Successfully killed (\d+) subagent\(s\)/i);
      const count = match ? Number(match[1]) : 0;
      return { killed: count > 0, count, raw: body };
    }
    return { raw: body };
  }
  if (toolName === 'send_message') {
    return { sent: true, raw: body };
  }
  return { raw: body };
};

export const parseAntigravitySystemMessage = content => {
  const text = String(content ?? '');
  const innerMatch = text.match(/<SYSTEM_MESSAGE>\s*(\[Message\][\s\S]*)\s*<\/SYSTEM_MESSAGE>/);
  const openTruncatedMatch = !innerMatch && /<truncated \d+ bytes>/.test(text)
    ? text.match(/<SYSTEM_MESSAGE>\s*(\[Message\][\s\S]*)$/)
    : null;
  const inner = (innerMatch ? innerMatch[1] : (openTruncatedMatch ? openTruncatedMatch[1] : text)).trim();
  const match = inner.match(/^\[Message\]\s+timestamp=([^\s]+)\s+sender=([^\s]+)\s+priority=([^\s]+)\s+content=([\s\S]*)$/);
  if (!match) return null;
  let sender = match[2];
  let messageContent = match[4];
  if (sender === 'system') {
    const idleMatch = messageContent.match(/^Subagent\s+([A-Za-z0-9_-]+)\s+has gone idle\.\s+This was the subagent's most recent response:\s*([\s\S]*)$/);
    if (idleMatch) {
      sender = idleMatch[1];
      messageContent = idleMatch[2];
    }
  }
  const truncMarker = messageContent.match(/\r?\n<truncated \d+ bytes>[\s\S]*$/);
  const truncated = Boolean(openTruncatedMatch || truncMarker);
  const truncatedPrefix = truncMarker ? messageContent.slice(0, truncMarker.index) : messageContent;
  return {
    timestamp: match[1],
    sender,
    priority: match[3],
    content: messageContent,
    ...(truncated ? { truncated: true, truncatedPrefix } : {}),
  };
};

const readJsonlLines = async filePath => {
  const records = [];
  const lines = createInterface({ input: createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      if (Buffer.byteLength(line) > 16 * 1024 * 1024) {
        fail('ANTIGRAVITY_TRANSCRIPT_LINE_INVALID', 'Antigravity transcript line exceeds the native event limit.');
      }
      try { records.push(JSON.parse(line)); }
      catch { fail('ANTIGRAVITY_TRANSCRIPT_LINE_INVALID', 'Antigravity transcript contains an invalid JSON line.'); }
    }
  } finally {
    lines.close();
  }
  return records;
};

export const loadAntigravityTranscriptRecords = async transcriptPath => {
  const canonical = await assertNoSymlinkFile(transcriptPath);
  const records = await readJsonlLines(canonical);
  const needsFull = records.some(record => Array.isArray(record?.truncated_fields) && record.truncated_fields.length > 0);
  if (!needsFull) return { transcriptPath: canonical, records };
  const fullCandidate = resolve(dirname(canonical), 'transcript_full.jsonl');
  let fullByStep = null;
  try {
    const fullCanonical = await assertNoSymlinkFile(fullCandidate);
    const fullRecords = await readJsonlLines(fullCanonical);
    fullByStep = new Map(fullRecords.map(item => [item.step_index, item]));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!fullByStep) return { transcriptPath: canonical, records };
  return {
    transcriptPath: canonical,
    records: records.map(record => (Array.isArray(record?.truncated_fields) && record.truncated_fields.length > 0 && fullByStep.has(record.step_index))
      ? fullByStep.get(record.step_index)
      : record),
  };
};

export const extractTranscriptTimeline = records => {
  const toolEvents = [];
  const systemMessages = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record?.type === 'SYSTEM_MESSAGE') {
      const parsed = parseAntigravitySystemMessage(record.content);
      if (parsed) systemMessages.push({ ...parsed, stepIndex: record.step_index, createdAt: record.created_at ?? null });
      continue;
    }
    if (record?.type !== 'PLANNER_RESPONSE' || !Array.isArray(record.tool_calls) || !record.tool_calls.length) continue;
    const generics = [];
    for (let j = i + 1; j < records.length && generics.length < record.tool_calls.length; j++) {
      const next = records[j];
      if (next?.type === 'USER_INPUT' || next?.type === 'PLANNER_RESPONSE') break;
      if (next?.type === 'GENERIC') generics.push(next);
    }
    for (let k = 0; k < record.tool_calls.length; k++) {
      const call = record.tool_calls[k];
      const outputStep = generics[k] ?? null;
      toolEvents.push({
        plannerStepIndex: record.step_index,
        toolIndex: k,
        callKey: `${record.step_index}:${k}`,
        name: call?.name ?? null,
        args: decodeAntigravityToolArgs(call?.args),
        rawArgs: call?.args && typeof call.args === 'object' && !Array.isArray(call.args) ? call.args : {},
        outputStepIndex: outputStep?.step_index ?? null,
        outputStatus: outputStep?.status ?? null,
        outputContent: outputStep?.content ?? null,
        calledAt: record.created_at ?? null,
        completedAt: outputStep?.created_at ?? null,
      });
    }
  }
  return { toolEvents, systemMessages };
};

export const recordAntigravitySession = async ({
  controlRoot,
  dataRoot,
  conversationId,
  transcriptPath,
  artifactDirectoryPath = null,
  cwd = process.cwd(),
  lastHandledUserStepIndex = undefined,
  lastHandledUserPromptDigest = undefined,
  lastHandledUserCreatedAt = undefined,
}) => {
  if (!safeId(conversationId)) fail('ANTIGRAVITY_SESSION_INVALID', 'Antigravity session requires a valid conversationId.');
  if (!isAbsolute(transcriptPath ?? '')) fail('ANTIGRAVITY_TRANSCRIPT_PATH_REQUIRED', 'Antigravity session requires an absolute transcriptPath.');
  const canonicalTranscript = await assertNoSymlinkFile(transcriptPath);
  const sessionsRoot = assertHarnessWritePath(resolve(dataRoot, 'host-bridge', 'antigravity-sessions'), 'Antigravity sessions root', controlRoot);
  await mkdir(sessionsRoot, { recursive: true });
  const file = assertHarnessWritePath(resolve(sessionsRoot, `${conversationId}.json`), 'Antigravity session binding', controlRoot);
  const previous = await readJson(file, null);
  const stepIndex = lastHandledUserStepIndex !== undefined ? lastHandledUserStepIndex : (previous?.lastHandledUserStepIndex ?? null);
  const promptDigest = lastHandledUserPromptDigest !== undefined ? lastHandledUserPromptDigest : (previous?.lastHandledUserPromptDigest ?? null);
  const createdAt = lastHandledUserCreatedAt !== undefined ? lastHandledUserCreatedAt : (previous?.lastHandledUserCreatedAt ?? null);
  const payload = {
    protocolVersion: '1.0',
    kind: 'antigravity-session-binding',
    conversationId,
    transcriptPath: canonicalTranscript,
    artifactDirectoryPath: artifactDirectoryPath ? resolve(artifactDirectoryPath) : null,
    cwd: resolve(cwd),
    ...(stepIndex !== null && stepIndex !== undefined ? { lastHandledUserStepIndex: stepIndex } : {}),
    ...(promptDigest ? { lastHandledUserPromptDigest: promptDigest } : {}),
    ...(createdAt ? { lastHandledUserCreatedAt: createdAt } : {}),
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteJson(file, payload, { root: sessionsRoot });
  return { file, session: payload };
};

export const resolveAntigravitySession = async ({ controlRoot, dataRoot, conversationId, expectedCwd = null, transcriptPath = null } = {}) => {
  if (!safeId(conversationId)) fail('ANTIGRAVITY_SESSION_INVALID', 'Antigravity host exchange requires the current conversationId.');
  if (transcriptPath) {
    const canonical = await assertNoSymlinkFile(transcriptPath);
    return { conversationId, transcriptPath: canonical, cwd: expectedCwd ? resolve(expectedCwd) : null };
  }
  const sessionsRoot = assertHarnessWritePath(resolve(dataRoot, 'host-bridge', 'antigravity-sessions'), 'Antigravity sessions root', controlRoot);
  const file = assertHarnessWritePath(resolve(sessionsRoot, `${conversationId}.json`), 'Antigravity session binding', controlRoot);
  const session = await readJson(file, null);
  if (!session || session.conversationId !== conversationId) {
    fail('ANTIGRAVITY_SESSION_NOT_BOUND', `Antigravity session is not bound for conversationId: ${conversationId}`);
  }
  if (expectedCwd && session.cwd && !samePath(session.cwd, expectedCwd)) {
    fail('ANTIGRAVITY_SESSION_CWD_MISMATCH', 'Bound Antigravity session belongs to a different workspace.');
  }
  const canonical = await assertNoSymlinkFile(session.transcriptPath);
  return { ...session, transcriptPath: canonical };
};

const recoverTruncatedSubagentSendMessage = async ({
  systemMessage,
  subagentId,
  parentConversationId,
  parentTranscriptPath,
  subagentTranscriptUri = null,
  expectedCallKey = null,
  consumedSubagentCalls = null,
}) => {
  if (!safeId(subagentId) || !safeId(parentConversationId) || !parentTranscriptPath) return null;
  const fallbackCandidate = resolve(dirname(parentTranscriptPath), '..', '..', '..', subagentId, '.system_generated', 'logs', 'transcript.jsonl');
  const safeSubagentPath = await resolveSafeSubagentTranscriptPath(subagentTranscriptUri ?? fallbackCandidate, parentTranscriptPath);
  if (!safeSubagentPath) return null;
  const { records, transcriptPath: resolvedSubagentPath } = await loadAntigravityTranscriptRecords(safeSubagentPath);
  const { toolEvents } = extractTranscriptTimeline(records);
  const prefix = String(systemMessage?.truncatedPrefix ?? '');
  const extractMessageText = item => (typeof item.args?.Message === 'string'
    ? item.args.Message
    : (typeof item.rawArgs?.Message === 'string' ? item.rawArgs.Message : null));
  const candidates = toolEvents.filter(item => {
    const messageText = extractMessageText(item);
    return item.name === 'send_message'
      && item.outputStatus === 'DONE'
      && item.args?.Recipient === parentConversationId
      && typeof messageText === 'string'
      && (!prefix.length || messageText.startsWith(prefix))
      && (expectedCallKey ? item.callKey === expectedCallKey : !consumedSubagentCalls?.has(`${subagentId}:${item.callKey}`));
  });
  if (candidates.length !== 1) return null;
  return {
    content: extractMessageText(candidates[0]),
    subagentCallKey: candidates[0].callKey,
    subagentTranscriptPath: resolvedSubagentPath,
  };
};

const writeAntigravityReceipt = async ({ controlRoot, dataRoot, request, callEvent = null, systemMessage = null, subagentRecovery = null, result, transcriptPath }) => {
  const receiptRoot = assertHarnessWritePath(resolve(dataRoot, 'host-bridge', 'antigravity-receipts'), 'Antigravity transcript Host receipts', controlRoot);
  await mkdir(receiptRoot, { recursive: true });
  const receiptFile = assertHarnessWritePath(resolve(receiptRoot, `${request.requestId}-${request.requestDigest.slice(0, 16)}.json`), 'Antigravity transcript Host receipt', controlRoot);
  const body = {
    protocolVersion: '1.0',
    kind: 'antigravity-transcript-host-receipt',
    sessionId: request.sessionId,
    requestId: request.requestId,
    requestDigest: request.requestDigest,
    operation: request.operation,
    tool: request.tool,
    argumentsDigest: digestJson(request.arguments),
    transcriptPathDigest: sha256(transcriptPath),
    ...(callEvent ? {
      plannerStepIndex: callEvent.plannerStepIndex,
      toolIndex: callEvent.toolIndex,
      outputStepIndex: callEvent.outputStepIndex,
    } : {}),
    ...(systemMessage ? {
      systemMessageStepIndex: systemMessage.stepIndex,
      systemMessageTimestamp: systemMessage.timestamp,
      sender: systemMessage.sender,
    } : {}),
    ...(subagentRecovery ? {
      subagentCallKey: subagentRecovery.subagentCallKey,
      subagentTranscriptPathDigest: sha256(subagentRecovery.subagentTranscriptPath),
    } : {}),
    resultDigest: digestJson(result),
    createdAt: new Date().toISOString(),
  };
  const receipt = { ...body, receiptDigest: digestJson(body) };
  await atomicWriteJson(receiptFile, receipt, { root: receiptRoot });
  return { receiptFile, receipt };
};

/** Re-read an already attested native observation from its original Antigravity transcript. */
export const readAntigravityTranscriptObservation = async ({
  controlRoot,
  dataRoot,
  sessionId,
  expectedCwd = null,
  observationRequestDigest,
  agentId,
  transcriptPath = null,
} = {}) => {
  if (!safeId(sessionId) || !safeId(agentId) || !/^[a-f0-9]{64}$/.test(observationRequestDigest ?? '')) {
    fail('ANTIGRAVITY_HISTORICAL_SCOPE_INVALID', 'Historical Host observation requires a bound conversation, subagent ID, and request digest.');
  }
  const receiptRoot = assertHarnessWritePath(resolve(dataRoot, 'host-bridge', 'antigravity-receipts'), 'Antigravity transcript Host receipts', controlRoot);
  let names;
  try { names = (await readdir(receiptRoot)).filter(name => /^host_request_[A-Za-z0-9_-]+-[a-f0-9]{16}\.json$/.test(name)); }
  catch (error) { if (error.code === 'ENOENT') names = []; else throw error; }
  const matches = [];
  for (const name of names) {
    const receipt = await readJson(resolve(receiptRoot, name), null);
    if (receipt?.sessionId === sessionId && receipt?.requestDigest === observationRequestDigest) matches.push(receipt);
  }
  if (matches.length !== 1) fail('ANTIGRAVITY_HISTORICAL_RECEIPT_REQUIRED', 'Exactly one original Antigravity Host receipt must bind the terminal observation.');
  const receipt = matches[0];
  const { receiptDigest, ...body } = receipt;
  if (receipt.protocolVersion !== '1.0' || receipt.kind !== 'antigravity-transcript-host-receipt' || receiptDigest !== digestJson(body)) {
    fail('ANTIGRAVITY_HISTORICAL_RECEIPT_INVALID', 'Original Antigravity Host receipt is invalid.');
  }
  const session = await resolveAntigravitySession({ controlRoot, dataRoot, conversationId: sessionId, expectedCwd, transcriptPath });
  if (sha256(session.transcriptPath) !== receipt.transcriptPathDigest) {
    fail('ANTIGRAVITY_HISTORICAL_PATH_MISMATCH', 'Original Host receipt does not bind this Antigravity transcript.');
  }
  const { records } = await loadAntigravityTranscriptRecords(session.transcriptPath);
  const { systemMessages } = extractTranscriptTimeline(records);
  const msg = systemMessages.find(item => item.sender === agentId && (receipt.systemMessageStepIndex === undefined || item.stepIndex === receipt.systemMessageStepIndex));
  if (!msg) fail('ANTIGRAVITY_HISTORICAL_TERMINAL_REQUIRED', 'The bound Antigravity subagent has no unique completed native message.');
  let rawContent = msg.content;
  if (msg.truncated || receipt.subagentCallKey) {
    const recovered = await recoverTruncatedSubagentSendMessage({
      systemMessage: msg,
      subagentId: agentId,
      parentConversationId: sessionId,
      parentTranscriptPath: session.transcriptPath,
      expectedCallKey: receipt.subagentCallKey ?? null,
    });
    if (!recovered || (receipt.subagentTranscriptPathDigest && sha256(recovered.subagentTranscriptPath) !== receipt.subagentTranscriptPathDigest)) {
      fail('ANTIGRAVITY_HISTORICAL_TERMINAL_REQUIRED', 'Unable to verify original untruncated subagent send_message transcript.');
    }
    rawContent = recovered.content;
  }
  let result;
  try { result = JSON.parse(rawContent.trim()); }
  catch { fail('ANTIGRAVITY_HISTORICAL_RESULT_INVALID', 'The original completed Antigravity subagent result is not structured JSON.'); }
  return { receipt, result, task: { conversationId: agentId, state: 'completed', content: rawContent } };
};

export const createAntigravityTranscriptHostExchange = ({
  controlRoot,
  dataRoot,
  conversationId,
  transcriptPath = null,
  expectedCwd = null,
  output = process.stdout,
  onRejected = null,
  responseTimeoutMs = 120000,
  pollMs = 250,
  requestReminderMs = 180000,
  minStepIndex = -1,
  now = () => new Date().toISOString(),
} = {}) => {
  if (!safeId(conversationId)) fail('ANTIGRAVITY_SESSION_INVALID', 'Antigravity transcript Host exchange requires a valid conversationId.');
  if (!Number.isSafeInteger(responseTimeoutMs) || responseTimeoutMs < 1 || !Number.isSafeInteger(pollMs) || pollMs < 1 || !Number.isSafeInteger(requestReminderMs) || requestReminderMs < 1) {
    fail('ANTIGRAVITY_HOST_TIMEOUT_INVALID', 'Antigravity Host exchange requires positive timeout, poll, and reminder intervals.');
  }
  const pendingRoot = assertHarnessWritePath(resolve(dataRoot, 'host-bridge', 'antigravity-pending'), 'Antigravity pending requests', controlRoot);
  const consumedCalls = new Set();
  const consumedMessages = new Set();
  const consumedSubagentCalls = new Set();
  const activePendingFiles = new Set();
  let watermarkStep = minStepIndex;
  let closed = false;

  const reject = async (code, message, request, observed = null, { closeExchange = true } = {}) => {
    if (closeExchange) closed = true;
    const rawLine = observed ? JSON.stringify(observed) : '';
    const details = {
      requestId: request.requestId,
      requestDigest: request.requestDigest,
      operation: request.operation,
      tool: request.tool,
      rawFrameDigest: sha256(rawLine),
      rawFrameBytes: Buffer.byteLength(rawLine),
    };
    if (typeof onRejected === 'function') {
      try { details.diagnostic = await onRejected({ code, message, request, rawLine, ...details }); }
      catch (error) { details.diagnosticError = { code: error.code ?? 'ANTIGRAVITY_HOST_DIAGNOSTIC_WRITE_FAILED', message: error.message }; }
    }
    throw Object.assign(new Error(message), { code, details });
  };

  return Object.freeze({
    machineBoundResults: true,
    async exchange(request) {
      if (closed) fail('ANTIGRAVITY_TRANSCRIPT_EXCHANGE_CLOSED', 'Antigravity transcript Host exchange is closed.');
      if (!safeId(request?.requestId) || !allowedTools.has(request?.tool) || request.sessionId !== conversationId) {
        fail('ANTIGRAVITY_HOST_REQUEST_INVALID', 'Antigravity Host request has an invalid session, ID, or tool.');
      }
      const { requestDigest, ...body } = request;
      if (requestDigest !== digestJson(body)) fail('ANTIGRAVITY_HOST_REQUEST_DIGEST_MISMATCH', 'Antigravity Host request digest is invalid.');
      const session = await resolveAntigravitySession({ controlRoot, dataRoot, conversationId, expectedCwd, transcriptPath });

      if (watermarkStep < 0) {
        try {
          const initial = await loadAntigravityTranscriptRecords(session.transcriptPath);
          const { toolEvents } = extractTranscriptTimeline(initial.records);
          watermarkStep = toolEvents.reduce((max, item) => Math.max(max, item.plannerStepIndex), -1);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          watermarkStep = -1;
        }
      }

      if (request.tool === 'wait_subagent') {
        const targetAgentId = request.arguments?.conversationId;
        const waitMs = Math.min(request.arguments?.timeoutMs ?? responseTimeoutMs, responseTimeoutMs);
        const safeSubagentPath = await resolveSafeSubagentTranscriptPath(request.arguments?.transcriptUri, session.transcriptPath);
        const initialActivity = safeSubagentPath ? await statSubagentActivity(safeSubagentPath) : null;
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          const { records, transcriptPath: resolvedPath } = await loadAntigravityTranscriptRecords(session.transcriptPath);
          const { systemMessages } = extractTranscriptTimeline(records);
          const pendingMsgs = systemMessages.filter(msg => msg.sender === targetAgentId && !consumedMessages.has(`${msg.stepIndex}:${msg.sender}`));
          for (const matched of pendingMsgs) {
            let messageText = matched.content;
            let subagentRecovery = null;
            if (matched.truncated) {
              subagentRecovery = await recoverTruncatedSubagentSendMessage({
                systemMessage: matched,
                subagentId: targetAgentId,
                parentConversationId: conversationId,
                parentTranscriptPath: resolvedPath,
                subagentTranscriptUri: request.arguments?.transcriptUri ?? null,
                consumedSubagentCalls,
              });
              if (!subagentRecovery) continue;
              consumedSubagentCalls.add(`${targetAgentId}:${subagentRecovery.subagentCallKey}`);
              messageText = subagentRecovery.content;
            }
            consumedMessages.add(`${matched.stepIndex}:${matched.sender}`);
            const result = { message: messageText, timed_out: false, timestamp: matched.timestamp, stepIndex: matched.stepIndex };
            await writeAntigravityReceipt({ controlRoot, dataRoot, request, systemMessage: matched, subagentRecovery, result, transcriptPath: resolvedPath });
            return result;
          }
          await delay(pollMs);
        }
        const afterActivity = safeSubagentPath ? await statSubagentActivity(safeSubagentPath) : null;
        return subagentActivityChanged(initialActivity, afterActivity)
          ? { message: '', timed_out: true, subagentActive: true }
          : { message: '', timed_out: true };
      }

      const requestFloorMs = request.createdAt ? Math.floor(Date.parse(request.createdAt) / 1000) * 1000 : NaN;
      const preExistingDoneCalls = new Set();
      if (Number.isFinite(requestFloorMs)) {
        try {
          const beforeEmit = await loadAntigravityTranscriptRecords(session.transcriptPath);
          const { toolEvents: priorEvents } = extractTranscriptTimeline(beforeEmit.records);
          for (const item of priorEvents) {
            const calledMs = item.calledAt ? Date.parse(item.calledAt) : NaN;
            if (item.outputStatus === 'DONE' && Number.isFinite(calledMs) && calledMs < requestFloorMs) {
              preExistingDoneCalls.add(item.callKey);
            }
          }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }

      await mkdir(pendingRoot, { recursive: true });
      const pendingFile = assertHarnessWritePath(resolve(pendingRoot, `${request.requestId}.json`), 'Antigravity pending request', controlRoot);
      const argsDigest = digestJson(request.arguments ?? {});
      await atomicWriteJson(pendingFile, {
        request,
        requestDigest,
        argumentsDigest: argsDigest,
        conversationId,
        transcriptPath: session.transcriptPath,
        expiresAt: new Date(Date.parse(now()) + responseTimeoutMs).toISOString(),
      }, { root: pendingRoot });
      activePendingFiles.add(pendingFile);

      try {
        const requestLine = `${JSON.stringify(request)}\n`;
        output.write(requestLine);
        const deadline = Date.now() + responseTimeoutMs;
        let nextReminder = Date.now() + requestReminderMs;

        while (Date.now() < deadline) {
          const { records, transcriptPath: resolvedPath } = await loadAntigravityTranscriptRecords(session.transcriptPath);
          const { toolEvents } = extractTranscriptTimeline(records);
          const matches = toolEvents.filter(item =>
            item.plannerStepIndex > watermarkStep
            && !consumedCalls.has(item.callKey)
            && !preExistingDoneCalls.has(item.callKey)
            && item.name === request.tool
            && item.outputStatus === 'DONE'
            && digestJson(item.args) === argsDigest,
          );
          if (matches.length > 1) {
            await reject('ANTIGRAVITY_TRANSCRIPT_CALL_AMBIGUOUS', 'More than one native Antigravity tool call matches the pending Host request.', request, { count: matches.length });
          }
          if (matches.length === 1) {
            const matched = matches[0];
            consumedCalls.add(matched.callKey);
            watermarkStep = Math.max(watermarkStep, matched.plannerStepIndex);
            const resolvedOutput = await resolveAntigravityToolOutput(matched.outputContent, resolvedPath);
            const result = parseAntigravityToolOutput(request.tool, request.arguments, resolvedOutput);
            await writeAntigravityReceipt({ controlRoot, dataRoot, request, callEvent: matched, result, transcriptPath: resolvedPath });
            return structuredClone(result);
          }
          if (Date.now() >= nextReminder) {
            output.write(requestLine);
            nextReminder = Date.now() + requestReminderMs;
          }
          await delay(pollMs);
        }
        await reject(
          'ANTIGRAVITY_TRANSCRIPT_RESPONSE_TIMEOUT',
          'No verified Antigravity transcript tool call reached the pending Host request before timeout.',
          request,
          null,
          { closeExchange: false },
        );
      } finally {
        activePendingFiles.delete(pendingFile);
        await rm(pendingFile, { force: true }).catch(() => {});
      }
    },
    close() {
      closed = true;
      for (const file of activePendingFiles) {
        rm(file, { force: true }).catch(() => {});
      }
      activePendingFiles.clear();
    },
  });
};
