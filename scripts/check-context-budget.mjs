#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const AGENTS_MAX_LINES = 80;
const SKILL_MAX_LINES = 200;
const SKILL_MAX_BYTES = 32 * 1024;
const SKILL_MAX_COUNT = 7;
const DEFAULT_SKILL_ROOTS = ['integrations/codex/agent-harness-codex/skills'];

const lineCount = content => content.split(/\r?\n/).length - (content.endsWith('\n') ? 1 : 0);

const walk = async (directory, predicate) => {
  if (!existsSync(directory)) return [];
  const output = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) output.push(...await walk(path, predicate));
    else if (predicate(path)) output.push(path);
  }
  return output;
};

const maskStringsAndComments = text => {
  const out = [...text];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? text.length : end;
      for (let j = i; j < stop; j += 1) out[j] = ' ';
      i = stop;
    } else if (text[i] === '/' && text[i + 1] === '*') {
      let depth = 1;
      const start = i;
      i += 2;
      while (i < text.length && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') { depth += 1; i += 2; }
        else if (text[i] === '*' && text[i + 1] === '/') { depth -= 1; i += 2; }
        else i += 1;
      }
      for (let j = start; j < i; j += 1) if (out[j] !== '\n') out[j] = ' ';
    } else if (text[i] === 'r' && /^r(#*)"/.test(text.slice(i, i + 16))) {
      const hashes = text.slice(i + 1).match(/^#*/)?.[0] ?? '';
      const close = `"${hashes}`;
      const end = text.indexOf(close, i + 2 + hashes.length);
      const stop = end < 0 ? text.length : end + close.length;
      for (let j = i; j < stop; j += 1) if (out[j] !== '\n') out[j] = ' ';
      i = stop;
    } else if (text[i] === '"') {
      const start = i;
      i += 1;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\') i += 2;
        else i += 1;
      }
      if (i < text.length) i += 1;
      for (let j = start; j < i; j += 1) if (out[j] !== '\n') out[j] = ' ';
    } else {
      i += 1;
    }
  }
  return out.join('');
};

const checkInlineTestBlocks = (masked, maxLines) => {
  const violations = [];
  const pattern = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]/g;
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    let cursor = match.index + match[0].length;
    while (cursor < masked.length && masked[cursor] !== '{' && masked[cursor] !== ';') cursor += 1;
    if (cursor >= masked.length || masked[cursor] !== '{') continue;
    let depth = 0;
    let close = -1;
    for (let index = cursor; index < masked.length; index += 1) {
      if (masked[index] === '{') depth += 1;
      else if (masked[index] === '}' && --depth === 0) { close = index; break; }
    }
    if (close > cursor) {
      const startLine = masked.slice(0, match.index).split(/\r?\n/).length;
      const blockLines = masked.slice(match.index, close + 1).split(/\r?\n/).length;
      if (blockLines > maxLines) violations.push({ startLine, blockLines });
    }
  }
  return violations;
};

export const checkContextBudget = async (root, options = {}) => {
  const errors = [];
  const agentsMaxLines = options.agentsMaxLines ?? AGENTS_MAX_LINES;
  const skillMaxLines = options.skillMaxLines ?? SKILL_MAX_LINES;
  const skillMaxBytes = options.skillMaxBytes ?? SKILL_MAX_BYTES;
  const skillMaxCount = options.skillMaxCount ?? SKILL_MAX_COUNT;
  const skillRoots = options.skillRoots ?? DEFAULT_SKILL_ROOTS;
  const agents = resolve(root, 'AGENTS.md');
  if (existsSync(agents) && lineCount(await readFile(agents, 'utf8')) > agentsMaxLines) {
    errors.push(`AGENTS.md exceeds the ${agentsMaxLines}-line context budget`);
  }
  for (const relative of skillRoots) {
    const directory = resolve(root, relative);
    const markdown = await walk(directory, path => path.endsWith('.md'));
    const skills = options.countAllMarkdownSkills ? markdown : markdown.filter(path => path.endsWith('SKILL.md'));
    if (skills.length > skillMaxCount) errors.push(`${relative} contains ${skills.length} Skills; the budget allows ${skillMaxCount}`);
    for (const path of markdown) {
      const content = await readFile(path, 'utf8');
      const lines = lineCount(content);
      const bytes = (await stat(path)).size;
      if (lines > skillMaxLines) errors.push(`${relative} entry exceeds the ${skillMaxLines}-line budget: ${path.slice(root.length + 1)} (${lines})`);
      if (bytes > skillMaxBytes) errors.push(`${relative} entry exceeds the ${skillMaxBytes}-byte budget: ${path.slice(root.length + 1)} (${bytes})`);
    }
  }
  if (options.sourceDir && options.sourceExt && options.sourceMaxLines) {
    for (const path of await walk(resolve(root, options.sourceDir), value => value.endsWith(options.sourceExt))) {
      const content = await readFile(path, 'utf8');
      const lines = lineCount(content);
      if (lines > options.sourceMaxLines) errors.push(`${path.slice(root.length + 1)} exceeds ${options.sourceMaxLines} lines (${lines})`);
      if (options.inlineTestMaxLines) {
        const masked = maskStringsAndComments(content);
        for (const block of checkInlineTestBlocks(masked, options.inlineTestMaxLines)) {
          errors.push(`${path.slice(root.length + 1)}:${block.startLine} inline test block exceeds ${options.inlineTestMaxLines} lines (${block.blockLines})`);
        }
      }
    }
  }
  if (options.testDir && options.sourceExt && options.testMaxLines) {
    for (const path of await walk(resolve(root, options.testDir), value => value.endsWith(options.sourceExt) && !/[\\/](?:target|pkg|\.git)[\\/]/.test(value))) {
      const lines = lineCount(await readFile(path, 'utf8'));
      if (lines > options.testMaxLines) errors.push(`${path.slice(root.length + 1)} exceeds ${options.testMaxLines} lines (${lines})`);
    }
  }
  return errors;
};

const parseCliArgs = argv => {
  const take = flag => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const rootArg = take('--root');
  const skillsRoot = take('--skills-root');
  const skillMaxBytes = take('--skill-max-bytes');
  const sourceDir = take('--source-dir');
  const sourceExt = take('--source-ext');
  const sourceMaxLines = take('--source-max-lines');
  const testDir = take('--test-dir');
  const testMaxLines = take('--test-max-lines');
  const inlineTestMaxLines = take('--inline-test-max-lines');
  const packageRoot = resolve(fileURLToPath(import.meta.url), '..', '..');
  const hasExplicitRoot = Boolean(rootArg || skillsRoot || sourceDir || testDir);
  const root = rootArg ? resolve(rootArg) : hasExplicitRoot ? process.cwd() : packageRoot;
  return {
    root,
    options: {
      ...(skillsRoot ? { skillRoots: [skillsRoot], countAllMarkdownSkills: true } : {}),
      ...(skillMaxBytes ? { skillMaxBytes: Number(skillMaxBytes) } : {}),
      ...(sourceDir ? { sourceDir } : {}),
      ...(sourceExt ? { sourceExt } : {}),
      ...(sourceMaxLines ? { sourceMaxLines: Number(sourceMaxLines) } : {}),
      ...(testDir ? { testDir } : {}),
      ...(testMaxLines ? { testMaxLines: Number(testMaxLines) } : {}),
      ...(inlineTestMaxLines ? { inlineTestMaxLines: Number(inlineTestMaxLines) } : {}),
    },
  };
};

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { root, options } = parseCliArgs(process.argv.slice(2));
  const errors = await checkContextBudget(root, options);
  if (errors.length) {
    process.stderr.write(`${JSON.stringify({ status: 'failed', errors }, null, 2)}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`${JSON.stringify({ status: 'passed', summary: 'Context budgets are within limits.' })}\n`);
  }
}
