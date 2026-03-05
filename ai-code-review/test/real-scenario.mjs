#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { AzureOpenAI } from 'openai';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    args[key.slice(2)] = value;
  }
  return args;
}

function requireFile(filePath, label) {
  if (!filePath) {
    throw new Error(`Missing --${label} argument.`);
  }
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`${label} file does not exist: ${abs}`);
  }
  return abs;
}

function buildUnifiedDiff(oldFile, newFile) {
  try {
    return execFileSync('git', ['diff', '--no-index', '--unified=5', '--no-prefix', '--text', oldFile, newFile], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (error) {
    if (typeof error.stdout === 'string' && error.stdout.length > 0) {
      return error.stdout;
    }
    throw error;
  }
}

function generateNumberedDiff(diff) {
  const lines = diff.split('\n');
  const numberedDiff = [];
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    const hunkMatch = /^@@ -(\d+),?\d* \+(\d+),?\d* @@/.exec(line);
    if (hunkMatch) {
      oldLine = parseInt(hunkMatch[1], 10);
      newLine = parseInt(hunkMatch[2], 10);
      numberedDiff.push(line);
      continue;
    }

    if (line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('+++') || line.startsWith('---')) {
      continue;
    }

    if (line.startsWith('+')) {
      numberedDiff.push(`${newLine} +${line.slice(1)}`);
      newLine++;
      continue;
    }

    if (line.startsWith('-')) {
      numberedDiff.push(`${oldLine} -${line.slice(1)}`);
      oldLine++;
      continue;
    }

    if (line.startsWith(' ')) {
      numberedDiff.push(`${newLine}  ${line.slice(1)}`);
      oldLine++;
      newLine++;
    }
  }

  return numberedDiff.join('\n');
}

async function createClient() {
  const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
  const apiKey = process.env.AZURE_OPENAI_KEY;
  const apiVersion = process.env.AZURE_OPENAI_API_VERSION || '2024-12-01-preview';

  if (!endpoint || !apiKey) {
    throw new Error('AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_KEY must be set in your environment.');
  }

  return new AzureOpenAI({ endpoint, apiKey, apiVersion });
}

async function runLineReview(client, model, fileName, numberedDiff, reasoningEffort) {
  const systemPrompt = `You are a code reviewer. Analyze the provided code diff and generate specific line-by-line comments for CRITICAL ISSUES ONLY.

IMPORTANT: Only comment on critical issues such as serious bugs, major security vulnerabilities, significant performance problems, or critical best practice violations that can cause major issues.

RESPONSE FORMAT (JSON ONLY):
{
  "comments": [
    { "startLine": 10, "endLine": 10, "comment": "Critical issue details" }
  ]
}

If no critical issues are found, return: {"comments": []}`;

  const request = {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `File: ${fileName}\n\nNumbered diff:\n${numberedDiff}` }
    ],
    max_completion_tokens: 1200
  };

  if (reasoningEffort) {
    request.reasoning_effort = reasoningEffort;
  }

  const response = await client.chat.completions.create(request);
  const content = response.choices?.[0]?.message?.content || '';

  if (!content.trim()) {
    return [];
  }

  try {
    const parsed = JSON.parse(content);
    const comments = Array.isArray(parsed.comments) ? parsed.comments : [];
    return comments.map((c) => ({
      startLine: Number(c.startLine),
      endLine: Number(c.endLine),
      comment: String(c.comment || '')
    })).filter((c) => Number.isFinite(c.startLine) && Number.isFinite(c.endLine) && c.comment);
  } catch (e) {
    console.error('\nFailed to parse line-review JSON. Falling back to empty comments. Raw model content:\n');
    console.error(content);
    return [];
  }
}

async function runFollowUp(client, model, fileName, previousThreads, numberedDiff, reasoningEffort) {
  const systemPrompt = `You are a code reviewer performing a FOLLOW-UP review.
Evaluate each prior thread against the latest diff and decide resolved vs unresolved.
Return JSON only in this shape:
{
  "acknowledgements": [ { "threadId": 1, "message": "Fixed." } ],
  "resolvedThreadIds": [1],
  "unresolvedThreadIds": [2],
  "newComments": [ { "fileName": "${fileName}", "startLine": 20, "endLine": 20, "comment": "New issue" } ]
}`;

  const request = {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: `PRIOR_THREADS_JSON:\n${JSON.stringify(previousThreads, null, 2)}\n\nLATEST_NUMBERED_DIFF (${fileName}):\n${numberedDiff}`
      }
    ],
    max_completion_tokens: 1400
  };

  if (reasoningEffort) {
    request.reasoning_effort = reasoningEffort;
  }

  const response = await client.chat.completions.create(request);
  const content = response.choices?.[0]?.message?.content || '';
  const fallback = {
    acknowledgements: [],
    resolvedThreadIds: [],
    unresolvedThreadIds: previousThreads.map((t) => t.threadId),
    newComments: []
  };

  if (!content.trim()) {
    return fallback;
  }

  try {
    const parsed = JSON.parse(content);
    return {
      acknowledgements: Array.isArray(parsed.acknowledgements) ? parsed.acknowledgements : [],
      resolvedThreadIds: Array.isArray(parsed.resolvedThreadIds) ? parsed.resolvedThreadIds : [],
      unresolvedThreadIds: Array.isArray(parsed.unresolvedThreadIds) ? parsed.unresolvedThreadIds : [],
      newComments: Array.isArray(parsed.newComments) ? parsed.newComments : []
    };
  } catch (e) {
    console.error('\nFailed to parse follow-up JSON. Falling back to unresolved previous issues. Raw model content:\n');
    console.error(content);
    return fallback;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const base = requireFile(args.base, 'base');
  const issue = requireFile(args.issue, 'issue');
  const fix = requireFile(args.fix, 'fix');
  const fileName = args.file || path.basename(issue);

  const model = args.model || process.env.AZURE_OPENAI_DEPLOYMENT || process.env.AZURE_OPENAI_DEPLOYMENT_NAME || 'gpt-5-mini';
  const effortRaw = (args['reasoning-effort'] || process.env.MODEL_REASONING_EFFORT || '').toLowerCase();
  const reasoningEffort = ['low', 'medium', 'high'].includes(effortRaw) ? effortRaw : undefined;

  const issueDiff = generateNumberedDiff(buildUnifiedDiff(base, issue));
  const fixDiff = generateNumberedDiff(buildUnifiedDiff(issue, fix));

  if (!issueDiff.trim()) {
    throw new Error('No diff found between --base and --issue.');
  }
  if (!fixDiff.trim()) {
    throw new Error('No diff found between --issue and --fix.');
  }

  const client = await createClient();

  console.log('\n=== Scenario Inputs ===');
  console.log(`model=${model}`);
  console.log(`reasoning_effort=${reasoningEffort || 'default'}`);
  console.log(`base=${base}`);
  console.log(`issue=${issue}`);
  console.log(`fix=${fix}`);

  console.log('\n=== First Review (base -> issue) ===');
  const comments = await runLineReview(client, model, fileName, issueDiff, reasoningEffort);
  console.log(JSON.stringify({ comments }, null, 2));

  const previousThreads = comments.map((c, idx) => ({
    threadId: idx + 1,
    startLine: c.startLine,
    endLine: c.endLine,
    comments: [c.comment]
  }));

  console.log('\n=== Follow-up (issue -> fix) ===');
  const followUp = await runFollowUp(client, model, fileName, previousThreads, fixDiff, reasoningEffort);
  console.log(JSON.stringify(followUp, null, 2));

  console.log('\n=== Verdict ===');
  console.log(`initial_issues=${comments.length}`);
  console.log(`resolved=${followUp.resolvedThreadIds.length}`);
  console.log(`unresolved=${followUp.unresolvedThreadIds.length}`);
  console.log(`new_issues=${followUp.newComments.length}`);
}

main().catch((err) => {
  console.error('\nScenario run failed:');
  console.error(err?.message || err);
  process.exit(1);
});
