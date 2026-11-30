/**
 * Value: protects=an interactive /autoplan plan review keeps outside coverage when Codex hits its usage limit, on the
 * model the user configured, and the record names that model; fails_when=a --role plan-review pass no longer reruns on a
 * quota stop, the host-driven --gate autoplan or the spec gate falls back, the fallback sends to the native family, an
 * unpriced model, after consent was withdrawn, or through a symlink at its output path;
 * why_new=plan reviews were excluded from the quota fallback until the user opted them in;
 * seam=a fake codex on PATH and a local generateContent server.
 *
 * Plan reviews never swap models, except this one opt-in substitution (docs/model-policy.md). No paid calls, no real keys.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRunner, quotaFallbackModel, quotaFallbackRefusal, receiptMatches } from '../lib/outside-voice-runner';
import { usageCostUsd } from '../lib/pricing';
import { RESULT_FORMAT_HEADER } from '../lib/autoplan-reconcile';
import { ROOT, SMALL_PLAN, env as runEnv } from './helpers/autoplan-run-fixture';

const OUTSIDE = path.join(ROOT, 'bin', 'gstack-outside-voice');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autoplan-quota-')));
const FAKE_BIN = path.join(TMP, 'bin');
const FAKE = path.join(TMP, 'fake-codex.ts');
fs.mkdirSync(FAKE_BIN, { recursive: true });
fs.writeFileSync(FAKE, `
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'sandbox') process.exit(0);
if (args[0] === '--version') { console.log('codex-cli 0.170.0'); process.exit(0); }
await Bun.stdin.text();
if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(args) + '\\n');
// disable-reviews: the owner turns outside reviews off while this Codex call runs.
if (process.env.FAKE_CODEX_MODE === 'disable-reviews') writeFileSync(process.env.GSTACK_STATE_ROOT + '/config.yaml', 'codex_reviews: disabled\\n');
console.error("ERROR: You've hit your usage limit. Try again at 11:52 AM.");
process.exit(1);
`);
fs.writeFileSync(path.join(FAKE_BIN, 'codex'), `#!/usr/bin/env bash\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });

// A local generateContent stand-in for the fallback model: records each prompt and answers with a clean review.
const googleBodies: string[] = [];
let googleFails = false;
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    const body = await req.json() as any;
    googleBodies.push(String(body.contents[0].parts[0].text));
    if (googleFails) return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'cut off' }] }, finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200 } });
    const text = 'No findings.\nRecommendation: Ship the plan because nothing fails\nVERDICT: CLEAN\n';
    return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200 }, modelVersion: '' });
  } });
});
afterAll(() => { server.stop(true); fs.rmSync(TMP, { recursive: true, force: true }); });

let counter = 0;
function home(extra: Record<string, string> = {}) {
  const dir = path.join(TMP, `h${++counter}`);
  for (const sub of ['.codex', 'state']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(runEnv())) if (!/^(OPENAI|CODEX|GSTACK_OUTSIDE|CLAUDE|GEMINI|ANTHROPIC|GOOGLE|GIT)_|^CLAUDECODE$/.test(k)) env[k] = v;
  const base = `http://127.0.0.1:${server.port}`;
  Object.assign(env, {
    PATH: [FAKE_BIN, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    HOME: dir, CODEX_HOME: path.join(dir, '.codex'), GSTACK_STATE_ROOT: path.join(dir, 'state'), CODEX_API_KEY: 'test-key', _TEL: 'off',
    GEMINI_API_KEY: 'g-test', GEMINI_BASE_URL: base,
    GSTACK_OUTSIDE_QUOTA_FALLBACK_MODEL: 'gemini-4-neon', FAKE_CODEX_LOG: path.join(dir, 'codex.jsonl'), ...extra,
  });
  return { dir, env };
}
async function spawn(argv: string[], env: Record<string, string>, cwd = ROOT) {
  const proc = Bun.spawn(argv, { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => proc.kill('SIGKILL'), 120_000);
  const [status, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  clearTimeout(timer);
  return { status, stdout, stderr };
}
async function voice(h: ReturnType<typeof home>, prompt: string, args: string[]) {
  const promptFile = path.join(h.dir, 'prompt.md');
  fs.writeFileSync(promptFile, prompt);
  const out = path.join(h.dir, 'review.md');
  // The native reviewer is named, as Claude Code's CLAUDECODE would; a case about an unknown native family passes 'none'.
  const named = args.indexOf('--native-model');
  const native = named < 0 ? ['--native-model', 'claude-opus-5-5'] : [];
  const passed = named >= 0 && args[named + 1] === 'none' ? args.filter((_, i) => i !== named && i !== named + 1) : args;
  const r = await spawn([OUTSIDE, 'run', '--runner', 'codex-cli', '--prompt', promptFile, '--out', out, '--cwd', h.dir, '--timeout-ms', '60000', ...native, ...passed], h.env);
  const meta = fs.existsSync(`${out}.meta.json`) ? JSON.parse(fs.readFileSync(`${out}.meta.json`, 'utf8')) : null;
  return { ...r, out, meta };
}
const SHA = 'a'.repeat(64);
/** What the fake generateContent reply (1000 input, 200 output tokens) costs at gemini-4-neon's lib/pricing.ts row. */
const FAKE_REPLY_USD = usageCostUsd('gemini-4-neon', { input_tokens: 1000, output_tokens: 200 })!;
const AUTOPLAN_PROMPT = `Review this plan.\n\n${SMALL_PLAN}\n${RESULT_FORMAT_HEADER}\nStart with INPUT: eng ${SHA}, then a gstack-findings fence.\n`;

describe('gstack-outside-voice: plan-review quota fallback', () => {
  test('an interactive /autoplan pass (--role plan-review) reruns on the fallback model with its own prompt, no diff, and says so', async () => {
    googleBodies.length = 0;
    const h = home();
    const r = await voice(h, `Challenge this plan.\n\n${SMALL_PLAN}\nEnd with VERDICT: CLEAN or VERDICT: FINDINGS.\n`, ['--pass', 'ceo', '--gate', 'review', '--role', 'plan-review', '--show']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.meta).toMatchObject({ status: 'completed', runner: 'api', model: 'gemini-4-neon', family: 'google', capabilities: { label: 'supplied-input review' }, fallback_from: { runner: 'codex-cli', reason: 'quota_exhausted' } });
    expect(r.meta.usage.usd).toBeGreaterThan(0);
    // The plan went as is: the api model needs no branch diff for a plan review.
    expect(googleBodies).toHaveLength(1);
    expect(googleBodies[0]).toContain('Retry backoff for the webhook worker');
    expect(googleBodies[0]).not.toContain('REPOSITORY CONTEXT');
    // Codex itself was sent the plan as given, without the api-only note.
    const sent = fs.readFileSync(h.env.FAKE_CODEX_LOG!, 'utf8');
    expect(sent).toContain('exec');
    const lines = r.stdout.trim().split('\n');
    expect(lines.at(-1)).toMatch(/^OUTSIDE_STATUS: completed provider=api model=gemini-4-neon family=google label=supplied-input-review fallback_from=codex-cli:quota_exhausted usd=[0-9.]+ pass=ceo/);
    // The record is the trusted last line: the reviewer's text cannot forge it.
    expect(lines.at(-1)).toContain(`fallback_from=codex-cli:quota_exhausted usd=${FAKE_REPLY_USD}`);
    expect(r.stdout).not.toContain('OUTSIDE_FALLBACK');
    // role-ready reported the limit (exit 4); the api model got the plan exactly as given.
    expect(r.meta.fallback_from.detail).toContain("You've hit your usage limit");
    expect(googleBodies[0]).toStartWith('Challenge this plan.');
  }, 150_000);

  test('the host-driven autoplan gate never falls back: this helper cannot reserve against the run\'s spend cap', async () => {
    googleBodies.length = 0;
    const r = await voice(home(), AUTOPLAN_PROMPT, ['--pass', 'eng']);
    expect(r.meta).toMatchObject({ runner: 'codex-cli', reason: 'quota_exhausted' });
    expect(r.meta.fallback_from).toBeUndefined();
    expect(googleBodies).toHaveLength(0);
    // Outside reviews disabled while Codex ran: an interactive plan review does not send the plan either.
    const h = home({ FAKE_CODEX_MODE: 'disable-reviews' });
    const off = await voice(h, `Challenge this plan.\n\n${SMALL_PLAN}\n`, ['--role', 'plan-review']);
    expect(off.stderr).toContain('outside reviews were disabled (codex_reviews) during the Codex call');
    expect(googleBodies).toHaveLength(0);
    // A plan review carries the plan: --append-diff would send repository code too.
    const appended = await voice(home(), 'plan', ['--role', 'plan-review', '--append-diff', 'HEAD']);
    expect(appended.status).toBe(2);
  }, 150_000);

  test('a rerun that was sent but cut off keeps the Codex record and names its cost on the status line', async () => {
    googleBodies.length = 0;
    googleFails = true;
    try {
      const r = await voice(home(), `Challenge this plan.\n\n${SMALL_PLAN}\n`, ['--role', 'plan-review', '--pass', 'eng']);
      expect(r.meta).toMatchObject({ runner: 'codex-cli', reason: 'quota_exhausted', fallback_failed: { runner: 'api', status: 'unavailable', reason: 'truncated', usage: { usd: FAKE_REPLY_USD } } });
      expect(r.stdout + r.stderr).toContain(`fallback_failed=api:gemini-4-neon:unavailable usd=${FAKE_REPLY_USD}`);
    } finally { googleFails = false; }
  }, 150_000);

  test('the spec gate never falls back; the native family and a missing key are refused', async () => {
    googleBodies.length = 0;
    const spec = await voice(home(), 'Score this spec. SCORE: N and AMBIGUITIES: ...\n', ['--gate', 'spec']);
    expect(spec.meta).toMatchObject({ runner: 'codex-cli', reason: 'quota_exhausted' });
    expect(googleBodies).toHaveLength(0);
    const plan = `Challenge this plan.\n\n${SMALL_PLAN}\n`;
    const native = await voice(home(), plan, ['--role', 'plan-review', '--native-model', 'gemini-4-argon']);
    expect(native.meta).toMatchObject({ runner: 'codex-cli', reason: 'quota_exhausted' });
    expect(native.stderr).toContain('quota fallback to gemini-4-neon not run');
    const nokey = await voice(home({ GEMINI_API_KEY: '' }), plan, ['--role', 'plan-review']);
    expect(nokey.meta).toMatchObject({ runner: 'codex-cli', reason: 'quota_exhausted' });
    expect(nokey.stderr).toContain('GEMINI_API_KEY is not set');
    expect(googleBodies).toHaveLength(0);
    const role = await voice(home(), plan, ['--role', 'ceo']);
    expect(role.status).toBe(2);
    const structured = await voice(home(), plan, ['--role', 'plan-review', '--gate', 'structured']);
    expect(structured.status).toBe(2);
    expect(structured.stderr).toContain('--role takes plan-review, with --gate review only');
    // A plan review's cost must be recordable: a model with no price row is refused before any call.
    const unpriced = await voice(home({ GSTACK_OUTSIDE_QUOTA_FALLBACK_MODEL: 'gemini-4-unpriced' }), plan, ['--role', 'plan-review']);
    expect(unpriced.stderr).toContain('gemini-4-unpriced has no price in lib/pricing.ts');
    // Off Claude Code with no --native-model, a plan review cannot rule out a same-family fallback (a Gemini host).
    const unknown = await voice(home(), plan, ['--role', 'plan-review', '--native-model', 'none']);
    expect(unknown.meta).toMatchObject({ runner: 'codex-cli', reason: 'quota_exhausted' });
    expect(unknown.stderr).toContain("the native reviewer's family is unknown on this host");
    expect(googleBodies).toHaveLength(0);
  }, 150_000);

  test('the shared helpers: model resolution order, refusals, and the receipt check', () => {
    expect(quotaFallbackModel(' ', { GSTACK_OUTSIDE_QUOTA_FALLBACK_MODEL: '' }, 'gemini-4-neon')).toBe('gemini-4-neon');
    expect(quotaFallbackModel('a', { GSTACK_OUTSIDE_QUOTA_FALLBACK_MODEL: 'b' }, 'c')).toBe('a');
    expect(quotaFallbackModel(undefined, {}, null)).toBeUndefined();
    expect(quotaFallbackRefusal('claude-opus-5-5', undefined, { CLAUDECODE: '1', ANTHROPIC_API_KEY: 'k' })).toContain('anthropic');
    expect(quotaFallbackRefusal('gemini-4-neon', 'claude-opus-5-5', { GEMINI_API_KEY: 'k' })).toBeUndefined();
    expect(quotaFallbackRefusal('gemini-4-neon', undefined, { GEMINI_API_KEY: 'k' })).toBeUndefined();
    expect(quotaFallbackRefusal('gemini-4-neon', undefined, { GEMINI_API_KEY: 'k' }, { requireNative: true })).toContain('unknown on this host');
    expect(quotaFallbackRefusal('gemini-4-neon', undefined, { GEMINI_API_KEY: 'k', CLAUDECODE: '1' }, { requireNative: true })).toBeUndefined();
    // An inherited CLAUDECODE under another host names no native family.
    expect(quotaFallbackRefusal('gemini-4-neon', undefined, { GEMINI_API_KEY: 'k', CLAUDECODE: '1', GSTACK_ACTIVE_HOST: 'gemini' }, { requireNative: true })).toContain('unknown on this host');
    expect(receiptMatches(AUTOPLAN_PROMPT, `INPUT: eng ${SHA}\n`)).toBe(true);
    expect(receiptMatches(AUTOPLAN_PROMPT, `INPUT: ceo ${SHA}\n`)).toBe(false);
    expect(receiptMatches('no receipt here', 'anything')).toBe(true);
  });
});

test('the api runner replaces a symlink at its output path instead of writing through it', async () => {
  const dir = path.join(TMP, 'symlink');
  fs.mkdirSync(dir, { recursive: true });
  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, 'keep me');
  const out = path.join(dir, 'review.md');
  fs.symlinkSync(victim, out);
  const prompt = path.join(dir, 'prompt.md');
  fs.writeFileSync(prompt, 'Review. End with VERDICT: CLEAN or VERDICT: FINDINGS.\n');
  const env = { GEMINI_API_KEY: 'g-test', GEMINI_BASE_URL: `http://127.0.0.1:${server.port}`, GSTACK_STATE_ROOT: path.join(dir, 'state') };
  const res = await createRunner('api').run({ promptFile: prompt, outFile: out, model: 'gemini-4-neon', timeoutMs: 10_000, cwd: dir, gate: 'review', env });
  expect(res.status).toBe('completed');
  expect(fs.readFileSync(victim, 'utf8')).toBe('keep me');
  expect(fs.lstatSync(out).isSymbolicLink()).toBe(false);
});
