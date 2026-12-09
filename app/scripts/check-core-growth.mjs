import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {ESLint} from 'eslint';

const app = fileURLToPath(new URL('../', import.meta.url));
const maximumLines = 500;
const maximumComplexity = 25;

export const growthRules = {
  'max-lines': ['warn', maximumLines],
  complexity: ['warn', maximumComplexity],
};

export function measureCore(reports, root = app) {
  const measured = {};
  for (const report of reports) {
    const file = path.relative(root, report.filePath).split(path.sep).join('/');
    const metrics = {};
    for (const {ruleId, message, line, fatal} of report.messages) {
      if (fatal) throw new Error(`${file}:${line} ${message}`);
      if (ruleId === 'max-lines') {
        const match = /^File has too many lines \((\d+)\)\./u.exec(message);
        if (!match) throw new Error(`Unexpected ESLint line count diagnostic: ${message}`);
        metrics.lines = Number(match[1]);
      }
      if (ruleId === 'complexity') {
        const match = /^(.*) has a complexity of (\d+)\./u.exec(message);
        if (!match) throw new Error(`Unexpected ESLint complexity diagnostic: ${message}`);
        const [_, label, score] = match;
        metrics.complexity ??= {};
        metrics.complexity[label] ??= [];
        metrics.complexity[label].push(Number(score));
      }
    }
    for (const scores of Object.values(metrics.complexity ?? {})) scores.sort((left, right) => right - left);
    if (Object.keys(metrics).length) measured[file] = metrics;
  }
  return measured;
}

export function coreGrowthProblems(measured, baseline) {
  const failures = [];
  for (const [file, metrics] of Object.entries(measured)) {
    const existing = baseline[file];
    const lineLimit = existing?.lines ?? maximumLines;
    if (metrics.lines > lineLimit) failures.push(`${file} has ${metrics.lines} lines, above ${lineLimit}.`);
    for (const [label, scores] of Object.entries(metrics.complexity ?? {})) {
      const previous = existing?.complexity?.[label] ?? [];
      for (const [index, score] of scores.entries()) {
        const limit = previous[index] ?? maximumComplexity;
        if (score > limit) failures.push(`${file} ${label} has complexity ${score}, above ${limit}.`);
      }
    }
  }
  return failures;
}

async function check() {
  const baseline = JSON.parse(fs.readFileSync(new URL('../core-growth-baseline.json', import.meta.url), 'utf8'));
  const eslint = new ESLint({cwd: app, allowInlineConfig: false, overrideConfig: {rules: growthRules}});
  const reports = await eslint.lintFiles(['core']);
  const failures = coreGrowthProblems(measureCore(reports), baseline);
  if (failures.length) {
    for (const message of failures) console.error(`[core-growth] ${message}`);
    process.exitCode = 1;
  } else {
    console.log(`[core-growth] Checked ${reports.length} core files for line count and cyclomatic complexity.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await check();
