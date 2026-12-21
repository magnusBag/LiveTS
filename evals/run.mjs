#!/usr/bin/env node
// LiveTS agent evals. See evals/README.md.
//
//   node evals/run.mjs --reference                 # self-test, no LLM (CI)
//   node evals/run.mjs --agent claude --tasks 01   # one task, both conditions
//   node evals/run.mjs --agent codex --runs 3 --model gpt-5.5 --condition baseline

import { chromium, expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  EVALS_DIR,
  REPO_ROOT,
  freePortPair,
  grade,
  listTasks,
  prepareApp,
  readTaskMeta,
  run,
  startApp,
  typecheck
} from './lib/harness.mjs';

const HELP = `Usage: node evals/run.mjs [options]

  --reference            Self-test: grade each task's reference solution (must pass)
                         and its unsolved starting project (must fail). No agent, no cost.
  --agent <name|cmd>     claude | codex | a shell command template (see README).
  --model <id>           Passed to the agent (--model for claude, -m for codex, {model}).
  --tasks <a,b,...>      Task ids or prefixes (e.g. 01,03-clock). Default: all.
  --condition <c,...>    baseline, with-agents-md, or both (default: both when an
                         AGENTS.md is available, else baseline).
  --agents-md <path>     AGENTS.md for the with-agents-md condition. Default: the
                         first of AGENTS.md, packages/core/AGENTS.md in the repo.
  --runs <n>             Runs per task and condition (pass@k). Default 1.
  --timeout <minutes>    Agent time limit per run. Default 20.
  --out <dir>            Results directory. Default evals/results/<timestamp>.
  --keep                 Keep work directories of reference runs (agent runs are kept).
  -h, --help
`;

const PRESETS = {
  claude: ({ model }) =>
    'claude -p --dangerously-skip-permissions --output-format stream-json --verbose' +
    (model ? ` --model ${shellQuote(model)}` : ''),
  codex: ({ model }) =>
    'codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json' +
    (model ? ` -m ${shellQuote(model)}` : '') +
    ' -'
};

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function parse() {
  const { values } = parseArgs({
    options: {
      reference: { type: 'boolean', default: false },
      agent: { type: 'string' },
      model: { type: 'string' },
      tasks: { type: 'string' },
      condition: { type: 'string' },
      'agents-md': { type: 'string' },
      runs: { type: 'string', default: '1' },
      timeout: { type: 'string', default: '20' },
      out: { type: 'string' },
      keep: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  });
  return values;
}

async function selectTasks(filter) {
  const all = await listTasks();
  if (!filter) return all;
  const wanted = filter
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const picked = all.filter(id => wanted.some(w => id === w || id.startsWith(w)));
  const unknown = wanted.filter(w => !all.some(id => id === w || id.startsWith(w)));
  if (unknown.length) throw new Error(`Unknown task(s): ${unknown.join(', ')}`);
  return picked;
}

function findAgentsMd(explicit) {
  if (explicit) {
    const p = path.resolve(explicit);
    if (!existsSync(p)) throw new Error(`--agents-md ${p} does not exist`);
    return p;
  }
  return ['AGENTS.md', 'packages/core/AGENTS.md']
    .map(p => path.join(REPO_ROOT, p))
    .find(p => existsSync(p));
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
function fmtMs(ms) {
  if (ms == null) return '–';
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${(ms / 60_000).toFixed(1)}m`;
}

/** Type-checks, boots and grades the app in `dir`. */
async function gradeApp(taskId, dir, browser) {
  const started = Date.now();
  const tc = await typecheck(dir);
  const checks = [
    { name: 'typecheck', ok: tc.ok, ...(tc.ok ? {} : { error: tc.output.slice(-1500) }) }
  ];
  let appLogs = '';
  try {
    const port = await freePortPair();
    const app = await startApp(dir, port);
    try {
      checks.push(
        ...(await grade({ taskId, baseUrl: `http://localhost:${port}`, browser, expect }))
      );
    } finally {
      appLogs = app.logs();
      await app.stop();
    }
  } catch (err) {
    checks.push({ name: 'start', ok: false, error: String(err?.message ?? err).slice(0, 1500) });
  }
  const pass = checks.length > 1 && checks.every(c => c.ok);
  return { pass, checks, gradeMs: Date.now() - started, appLogs };
}

async function runReference(tasks, browser, opts) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'livets-evals-ref-'));
  const results = [];
  for (const taskId of tasks) {
    for (const variant of ['reference', 'start']) {
      const dir = path.join(root, `${taskId}__${variant}`);
      await prepareApp({ taskId, dest: dir, reference: variant === 'reference' });
      const r = await gradeApp(taskId, dir, browser);
      // The unsolved starting project must fail, or the grader checks nothing.
      const ok = variant === 'reference' ? r.pass : !r.pass;
      results.push({ task: taskId, variant, ok, ...r, workDir: dir });
      const failed = r.checks.filter(c => !c.ok);
      const note =
        variant === 'reference'
          ? `${r.checks.filter(c => c.ok).length}/${r.checks.length} checks`
          : `fails at: ${failed[0]?.name ?? '(nothing failed)'}`;
      console.log(
        `${ok ? '✅' : '❌'} ${taskId} ${variant.padEnd(9)} ${fmtMs(r.gradeMs).padStart(6)}  ${note}`
      );
      if (!ok && variant === 'reference') {
        for (const c of failed) console.log(`     ✗ ${c.name}: ${c.error}`);
        if (r.appLogs) console.log(`     app log tail:\n${r.appLogs.slice(-800)}`);
      }
    }
  }
  if (!opts.keep) await rm(root, { recursive: true, force: true });
  const bad = results.filter(r => !r.ok);
  console.log(
    `\n${bad.length ? '❌' : '✅'} reference self-test: ${results.length - bad.length}/${results.length} as expected` +
      ` (${tasks.length} tasks: reference passes, starting project fails)`
  );
  return bad.length === 0;
}

async function runAgent(taskId, condition, runIdx, ctx) {
  const { outDir, workRoot, browser, agentCmd, timeoutMs, agentsMd, model } = ctx;
  const name = `${taskId}__${condition}__${runIdx}`;
  const dir = path.join(workRoot, name);
  await prepareApp({
    taskId,
    dest: dir,
    agentsMd: condition === 'with-agents-md' ? agentsMd : undefined
  });
  await run(
    'git init -q && git add -A && git -c user.name=eval -c user.email=eval@localhost commit -qm start',
    {
      cwd: dir
    }
  );

  const preamble = await readFile(path.join(EVALS_DIR, 'PREAMBLE.md'), 'utf8');
  const taskPrompt = await readFile(path.join(EVALS_DIR, 'tasks', taskId, 'prompt.md'), 'utf8');
  const prompt = preamble + taskPrompt;
  const promptFile = path.join(outDir, 'prompts', `${name}.md`);
  await writeFile(promptFile, prompt);

  const cmd = agentCmd
    .replaceAll('{prompt_file}', shellQuote(promptFile))
    .replaceAll('{dir}', shellQuote(dir))
    .replaceAll('{model}', model ? shellQuote(model) : '');
  const transcript = path.join(outDir, 'transcripts', `${name}.log`);
  console.log(`▶ ${name}  (${dir})`);
  const started = Date.now();
  const res = await run(cmd, { cwd: dir, stdin: prompt, timeoutMs });
  const agentMs = Date.now() - started;
  await writeFile(
    transcript,
    `$ ${cmd}\n# exit ${res.code}${res.timedOut ? ' (timed out)' : ''}\n${res.output}`
  );

  const diffFile = path.join(outDir, 'diffs', `${name}.patch`);
  const diff = await run('git add -A && git diff --cached --stat && git diff --cached', {
    cwd: dir
  });
  await writeFile(diffFile, diff.output);

  const g = await gradeApp(taskId, dir, browser);
  const usage = parseUsage(res.output);
  const status = g.pass ? '✅ pass' : `❌ fail at ${g.checks.find(c => !c.ok)?.name}`;
  console.log(
    `  ${status}  agent ${fmtMs(agentMs)}${res.timedOut ? ' (timed out)' : ''}, grading ${fmtMs(g.gradeMs)}`
  );
  return {
    task: taskId,
    condition,
    run: runIdx,
    pass: g.pass,
    agentMs,
    ...usage,
    agentExitCode: res.code,
    timedOut: res.timedOut,
    gradeMs: g.gradeMs,
    checks: g.checks,
    transcript,
    diff: diffFile,
    workDir: dir
  };
}

/**
 * Best-effort cost and token usage from the agent's JSON output: Claude
 * Code's stream-json `result` event, or Codex's `turn.completed` events.
 */
function parseUsage(output) {
  const usage = {};
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'result' && typeof ev.total_cost_usd === 'number') {
      usage.costUsd = ev.total_cost_usd;
      usage.turns = ev.num_turns;
    }
    const u = ev.type === 'turn.completed' || ev.type === 'result' ? ev.usage : null;
    if (u) {
      usage.inputTokens = (usage.inputTokens ?? 0) + (u.input_tokens ?? 0);
      usage.outputTokens = (usage.outputTokens ?? 0) + (u.output_tokens ?? 0);
    }
  }
  return usage;
}

/** Unbiased pass@k (Chen et al. 2021): 1 - C(n-c, k) / C(n, k). */
function passAtK(n, c, k) {
  if (n - c < k) return 1;
  let p = 1;
  for (let i = n - c + 1; i <= n; i++) p *= 1 - k / i;
  return 1 - p;
}

function costLine(results) {
  const priced = results.filter(r => typeof r.costUsd === 'number');
  if (!priced.length) return 'n/a (the agent did not report it)';
  const total = priced.reduce((sum, r) => sum + r.costUsd, 0);
  return `$${total.toFixed(2)} over ${priced.length} run(s)`;
}

function summarize(results, meta) {
  const conditions = [...new Set(results.map(r => r.condition))];
  const tasks = [...new Set(results.map(r => r.task))];
  const n = meta.runs;
  const pct = x => `${Math.round(x * 100)}%`;
  const lines = [
    `# LiveTS agent evals`,
    '',
    `- Agent: \`${meta.agentCmd}\``,
    `- Model: ${meta.model ?? '(agent default)'}`,
    `- Runs per task and condition: ${n}`,
    `- AGENTS.md: ${meta.agentsMd ?? '(none)'}`,
    `- Started: ${meta.startedAt}, finished: ${new Date().toISOString()}`,
    `- Agent cost reported: ${costLine(results)}`,
    '',
    `| Task | ${conditions.map(c => `${c} pass@1 | ${c} pass@${n} | ${c} mean time`).join(' | ')} |`,
    `|---|${conditions.map(() => '---|---|---').join('|')}|`
  ];
  const totals = Object.fromEntries(conditions.map(c => [c, { p1: 0, pk: 0, tasks: 0 }]));
  for (const task of tasks) {
    const cells = conditions.map(cond => {
      const rs = results.filter(r => r.task === task && r.condition === cond);
      if (!rs.length) return '– | – | –';
      const c = rs.filter(r => r.pass).length;
      const p1 = c / rs.length;
      const pk = passAtK(rs.length, c, rs.length);
      totals[cond].p1 += p1;
      totals[cond].pk += pk;
      totals[cond].tasks++;
      const mean = rs.reduce((s, r) => s + r.agentMs, 0) / rs.length;
      return `${c}/${rs.length} | ${pk ? '✅' : '❌'} | ${fmtMs(mean)}`;
    });
    lines.push(`| ${task} | ${cells.join(' | ')} |`);
  }
  lines.push(
    `| **Overall** | ${conditions
      .map(c => {
        const t = totals[c];
        return `**${pct(t.p1 / (t.tasks || 1))}** | **${pct(t.pk / (t.tasks || 1))}** | –`;
      })
      .join(' | ')} |`
  );
  lines.push('', '## Failures', '');
  const failures = results.filter(r => !r.pass);
  if (!failures.length) lines.push('None.');
  for (const r of failures) {
    const c = r.checks.find(x => !x.ok);
    lines.push(
      `- **${r.task}** (${r.condition}, run ${r.run}): \`${c?.name}\`` +
        `${r.timedOut ? ' (agent timed out)' : ''}: ${String(c?.error ?? '')
          .split('\n')[0]
          .slice(0, 200)}` +
        `  \n  transcript: \`${r.transcript}\``
    );
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const opts = parse();
  if (opts.help) return void console.log(HELP);
  const tasks = await selectTasks(opts.tasks);

  const browser = await chromium.launch({
    executablePath: process.env.PW_CHROMIUM_PATH || undefined
  });
  try {
    if (opts.reference) {
      process.exitCode = (await runReference(tasks, browser, opts)) ? 0 : 1;
      return;
    }
    if (!opts.agent)
      throw new Error('Pass --agent claude|codex|"<command>" or --reference (see --help)');

    const agentCmd = PRESETS[opts.agent]?.({ model: opts.model }) ?? opts.agent;
    const agentsMd = findAgentsMd(opts['agents-md']);
    const both = opts.condition === 'both' || (!opts.condition && agentsMd);
    const conditions = both
      ? ['baseline', 'with-agents-md']
      : (opts.condition ?? 'baseline').split(',');
    for (const c of conditions) {
      if (!['baseline', 'with-agents-md'].includes(c)) throw new Error(`Unknown condition ${c}`);
    }
    if (conditions.includes('with-agents-md') && !agentsMd) {
      throw new Error(
        'with-agents-md needs an AGENTS.md: none in the repo, pass --agents-md <path>'
      );
    }
    if (!agentsMd) console.log('No AGENTS.md found: running the baseline condition only.');

    const runs = Math.max(1, Number(opts.runs) || 1);
    const outDir = path.resolve(opts.out ?? path.join(EVALS_DIR, 'results', stamp()));
    for (const sub of ['transcripts', 'diffs', 'prompts'])
      await mkdir(path.join(outDir, sub), { recursive: true });
    const workRoot = await mkdtemp(path.join(os.tmpdir(), 'livets-evals-'));
    const meta = {
      agentCmd,
      model: opts.model,
      runs,
      agentsMd,
      tasks,
      conditions,
      startedAt: new Date().toISOString(),
      timeoutMinutes: Number(opts.timeout),
      workRoot
    };
    console.log(
      `${tasks.length} task(s) × ${conditions.length} condition(s) × ${runs} run(s) = ` +
        `${tasks.length * conditions.length * runs} agent runs. Results: ${outDir}`
    );

    const ctx = {
      outDir,
      workRoot,
      browser,
      agentCmd,
      model: opts.model,
      agentsMd,
      timeoutMs: Number(opts.timeout) * 60_000
    };
    const results = [];
    const save = async () => {
      await writeFile(
        path.join(outDir, 'results.json'),
        JSON.stringify({ meta, tasks: tasks.map(readTaskMeta), results }, null, 2)
      );
      await writeFile(path.join(outDir, 'summary.md'), summarize(results, meta));
    };
    for (const taskId of tasks) {
      for (const condition of conditions) {
        for (let i = 1; i <= runs; i++) {
          results.push(await runAgent(taskId, condition, i, ctx));
          await save(); // partial results survive an interrupted run
        }
      }
    }
    console.log('\n' + summarize(results, meta));
    console.log(
      `Results: ${path.join(outDir, 'results.json')}\nSummary: ${path.join(outDir, 'summary.md')}`
    );
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error(err?.stack ?? err);
  process.exit(1);
});
