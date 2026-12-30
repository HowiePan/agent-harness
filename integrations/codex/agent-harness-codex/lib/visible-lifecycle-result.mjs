import { resolve } from 'node:path';
import { sha256 } from '../../../../src/common/canonical.mjs';
import { safeSegment } from '../../../../src/common/paths.mjs';
import { assertHarnessWritePath } from '../../../../src/common/write-boundary.mjs';
import { atomicWrite } from '../../../../src/kernel/atomic-io.mjs';

// Full immutable context stays on disk. A terminal event must be consumable even
// when Authority contains many historical prompts and submissions.
export const visibleResultSummary = result => {
  const state = result.state;
  return { status: result.status, reason: result.reason ?? null,
    runId: state?.runId ?? null, revision: state?.revision ?? null, sourceDigest: state?.sourceDigest ?? null,
    counts: state ? { features: state.features.length, completed: state.features.filter(item => item.state === 'completed').length,
      submissions: state.submissions.length, activeLeases: state.leases.filter(item => item.status === 'active').length } : null,
    blockedFeatures: (state?.features ?? []).filter(item => ['blocked', 'failed-budget'].includes(item.state)).slice(0, 8)
      .map(item => ({ id: item.id, state: item.state, blocker: item.blocker ? { kind: item.blocker.kind,
        summary: String(item.blocker.summary ?? '').slice(0, 512) } : null })),
    interruption: result.interruption ? { policy: result.interruption.policy, action: result.interruption.action,
      category: result.interruption.category, requiredDecision: result.interruption.requiredDecision,
      evidenceRef: result.interruption.evidenceRef ?? null } : null };
};
const formatList = items => (Array.isArray(items) && items.length > 0 ? items.map(item => `- ${typeof item === 'string' ? item : JSON.stringify(item)}`).join('\n') : '- （无）');

const renderRequirementsReview = (state, canonical) => {
  const lines = [
    `# 需求审阅稿：${canonical.version ?? canonical.id ?? state.runId}`,
    '',
    `- **ID**：\`${canonical.id ?? ''}\``,
    `- **Run ID**：\`${state.runId ?? ''}\``,
    `- **Project ID**：\`${state.projectId ?? ''}\``,
    `- **Source Digest**：\`${state.sourceDigest ?? ''}\``,
    ...(canonical.baseline ? [`- **Baseline**：\`${JSON.stringify(canonical.baseline)}\``] : []),
    '',
    '## 摘要',
    canonical.summary ?? '（无）',
    '',
    '## 范围内（In Scope）',
    formatList(canonical.inScope),
    '',
    '## 范围外（Out of Scope）',
    formatList(canonical.outOfScope),
    '',
    '## 验收标准（Acceptance）',
    formatList(canonical.acceptance),
    '',
  ];
  if (Array.isArray(canonical.coverage) && canonical.coverage.length > 0) {
    lines.push('## 条目覆盖与建议分类', '', '| ID | 状态 | 建议分类 | 说明 | 来源 |', '|:---|:---|:---|:---|:---|');
    for (const row of canonical.coverage) {
      const esc = v => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
      lines.push(`| ${esc(row.id)} | ${esc(row.status)} | ${esc(row.disposition)} | ${esc(row.reason)} | ${esc(row.source)} |`);
    }
    lines.push('');
  }
  lines.push('## 待用户确认事项（Unresolved）', formatList(canonical.unresolved), '');
  if (Array.isArray(canonical.derivedFrom) && canonical.derivedFrom.length > 0) {
    lines.push('## 来源引用', formatList(canonical.derivedFrom), '');
  }
  return `${lines.join('\n')}\n`;
};

const writeRequirementsArtifact = async ({ result, dataRoot, controlRoot }) => {
  const state = result.state;
  const canonical = [...(state?.submissions ?? [])].reverse()
    .map(sub => sub?.result?.outputs?.canonical)
    .find(out => out?.schemaId === 'canonical-requirement-v1' && out?.value);
  if (!canonical || !state?.projectId || !state?.runId) return null;
  const mdPath = assertHarnessWritePath(
    resolve(dataRoot, 'outputs', safeSegment(state.projectId, 'projectId'), safeSegment(state.runId, 'runId'), 'requirements-review.md'),
    'Requirements review', controlRoot,
  );
  const mdBytes = Buffer.from(renderRequirementsReview(state, canonical.value), 'utf8');
  await atomicWrite(mdPath, mdBytes, { root: dataRoot });
  return { path: mdPath, sha256: sha256(mdBytes), size: mdBytes.length };
};

export const preserveVisibleResult = async ({ result, dataRoot, controlRoot, commandId }) => {
  const path = assertHarnessWritePath(resolve(dataRoot, 'coordination-results', `${safeSegment(commandId)}.json`), 'Lifecycle result', controlRoot);
  const bytes = Buffer.from(JSON.stringify(result));
  await atomicWrite(path, bytes, { root: dataRoot });
  const requirementsArtifact = await writeRequirementsArtifact({ result, dataRoot, controlRoot });
  return { ...visibleResultSummary(result), resultArtifact: { path, sha256: sha256(bytes), size: bytes.length },
    ...(requirementsArtifact ? { requirementsArtifact } : {}) };
};
