'use strict';
// AP-60: 역할 배지가 Claude 역할의 모델과 추론 강도를 보이고, Codex·Gemini 표시는 그대로인지 확인한다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const code = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const server = code('server.js'), html = code('index.html');
const configuredRoles = Function(server.slice(server.indexOf('function claudeDefaults('), server.indexOf('const roleDefaults =')) +
  ';return configuredRoles')();
// AP-74: 배지는 /api/resources 세션(lastRes)의 모델 ID로 버전을 붙인다. 시험마다 세션 값을 넣어 만든다.
const badges = (lastRes = null) => Function('sv', 'lastRes', 'lastState', html.slice(html.indexOf('const roleNames ='), html.indexOf('function drawRoleDefaults(')) +
  ';return { roleBadge, modelLabel }')((tag, attrs) => ({ tag, attrs, append() {} }), lastRes, null);
const { roleBadge, modelLabel } = badges();
const tip = (d, role) => roleBadge(d, role).icon.attrs['data-tip'];

test('Claude 역할은 Claude Code 사용자 설정의 model과 effortLevel을 기본값으로 보인다', () => {
  const d = configuredRoles({ agents: { orchestrator: 'claude', pm: 'claude', worker: 'claude' } },
    { model: 'opus', effortLevel: 'medium', env: { SECRET: 'x' } });
  for (const role of ['orchestrator', 'pm', 'worker']) {
    assert.deepStrictEqual(d[role], { service: 'claude', model: 'opus', effort: 'medium', source: 'claude-settings' });
    assert.match(tip(d, role), /Claude\n모델 opus · 추론 강도 medium\n\(Claude Code 사용자 설정의 기본값/);
  }
  assert.strictEqual(configuredRoles({ agents: { pm: 'claude' } }, { model: 'claude-opus-5-5[1m]', effortLevel: 'max' }).pm.model, 'claude-opus-5-5[1m]');
});

test('Claude 설정이 없거나 값이 이상하면 미확인으로 보인다', () => {
  for (const s of [null, {}, { model: 'opus; rm', effortLevel: 'turbo' }, { model: 42 }]) {
    const d = configuredRoles({ agents: { pm: 'claude' } }, s);
    assert.deepStrictEqual(d.pm, { service: 'claude', source: 'claude-settings' });
    assert.match(tip(d, 'pm'), /모델 미확인 · 추론 강도 미확인/);
  }
});

test('Codex와 Gemini 표시는 바뀌지 않는다', () => {
  const cfg = { agents: { orchestrator: 'antigravity', pm: 'codex', worker: 'codex' },
    antigravity: { orchestrator: { model: 'gemini-4-neon', effort: 'xhigh' } },
    codex: { pm: { model: 'gpt-6.3-astra', effort: 'high' }, worker: { model: 'unknown', effort: 'max' } } };
  const d = configuredRoles(cfg, { model: 'opus', effortLevel: 'medium' });
  assert.deepStrictEqual(d, { orchestrator: { service: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' },
    pm: { service: 'codex', model: 'gpt-6.3-astra', effort: 'high' }, worker: { service: 'codex' } });
  assert.strictEqual(tip(d, 'orchestrator'), 'CoS 기본 설정 · Gemini\n모델 gemini-4-neon · 추론 강도 xhigh');
  assert.strictEqual(tip(d, 'pm'), 'PM 기본 설정 · Codex\n모델 gpt-6.3-astra · 추론 강도 high');
  assert.strictEqual(tip(d, 'worker'), '워커 기본 설정 · Codex\n모델 미확인 · 추론 강도 미확인');
});

test('AP-74: 모델 ID를 버전이 붙은 이름으로 바꾸고, 형식이 다르면 null이다', () => {
  assert.strictEqual(modelLabel('claude-opus-5-5'), 'Opus 5.5');
  assert.strictEqual(modelLabel('claude-sonnet-5'), 'Sonnet 5');
  assert.strictEqual(modelLabel('claude-fable-5-2'), 'Fable 5.2');
  assert.strictEqual(modelLabel('claude-haiku-4-5-20251001'), 'Haiku 4.5');
  for (const bad of [null, undefined, '', 'opus', '<synthetic>', 'claude-opus-5-5[1m]', 'gpt-6.3-astra']) assert.strictEqual(modelLabel(bad), null);
});

test('AP-74: 역할의 실행 중 세션이 모두 같은 모델이고 별칭과 맞을 때만 배지에 버전을 붙인다', () => {
  const d = configuredRoles({ agents: { orchestrator: 'claude', pm: 'claude', worker: 'claude' } }, { model: 'opus', effortLevel: 'medium' });
  const res = { sessions: [
    { role: 'pm', model: 'claude-opus-5-5' }, { role: 'pm', model: 'claude-opus-5-5' }, { role: 'pm', model: null },
    { role: 'worker', model: 'claude-opus-5-5' }, { role: 'worker', model: 'claude-opus-5' },
    { role: 'orchestrator', model: 'claude-sonnet-5-5' }] };
  const b = badges(res).roleBadge;
  assert.strictEqual(b(d, 'pm').name, 'Claude Opus 5.5');
  assert.match(b(d, 'pm').icon.attrs['data-tip'], /모델 Opus 5\.5 \(claude-opus-5-5\) · 추론 강도 medium/);
  assert.strictEqual(b(d, 'worker').name, 'Claude'); // 서로 다른 모델이 섞였다.
  assert.match(b(d, 'worker').icon.attrs['data-tip'], /모델 opus · /);
  assert.strictEqual(b(d, 'orchestrator').name, 'Claude'); // 별칭 opus와 다른 계열이다.
  assert.strictEqual(roleBadge(d, 'pm').name, 'Claude'); // 세션 값이 없으면 이름만 보인다.
});
