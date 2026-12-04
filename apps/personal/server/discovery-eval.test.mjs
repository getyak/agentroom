import assert from 'node:assert/strict';
import test from 'node:test';
import { directoryMatches, parseDiscoveryInput } from '../src/quick-discovery.ts';

test('Chinese and English image queries surface both candidates with the matching skill first', () => {
  for (const query of ['找一个能生图的 Agent', 'image generation', '生成图片']) {
    const result = directoryMatches(query);
    assert.deepEqual(result.map(item => item.entry.id).sort(), ['glyphcall', 'hubvibe']);
    assert.ok(result.every(item => item.skills[0] === '图像生成'));
  }
});

test('directory search also surfaces declared but unsupported skills', () => {
  const result = directoryMatches('Search flights');
  assert.equal(result[0]?.entry.id, 'vuelo');
  assert.equal(result[0]?.skills[0], '航班查询');
});

test('search ranks matches over publication order and searches beyond the preview limit', () => {
  const skills = Array.from({ length: 22 }, (_, index) => ({ label: 'Skill ' + index, keywords: [] }));
  const entry = {
    id: 'fixture', name: 'Fixture', url: 'https://fixture.example/', skills: [...skills, { label: '图像生成', keywords: ['生图'] }],
  };
  assert.deepEqual(directoryMatches('生图', [entry])[0]?.skills, ['图像生成', 'Skill 0', 'Skill 1']);
  assert.deepEqual(directoryMatches('horizon', [entry]), []);
});

test('normalizes explicit public addresses while keeping plain queries in search', () => {
  assert.deepEqual(parseDiscoveryInput('HubVibe'), { kind: 'search' });
  assert.deepEqual(parseDiscoveryInput('hubvibe-io.com'), { kind: 'url', url: 'https://hubvibe-io.com/' });
  assert.deepEqual(parseDiscoveryInput('http://127.0.0.1:3017/mcp'), { kind: 'url', url: 'http://127.0.0.1:3017/mcp' });
  assert.equal(parseDiscoveryInput('https://user:secret@example.com/').kind, 'invalid');
  assert.equal(parseDiscoveryInput('https://example.com/?token=secret').kind, 'invalid');
  assert.equal(parseDiscoveryInput('file:///etc/passwd').kind, 'invalid');
});

test('parses copied device invitations and rejects incomplete credentials', () => {
  assert.deepEqual(parseDiscoveryInput('{"url":"http://100.72.3.4:18750","token":"synthetic-invite"}'), {
    kind: 'device', url: 'http://100.72.3.4:18750/', token: 'synthetic-invite',
  });
  assert.equal(parseDiscoveryInput('{"url":"https://node.example.ts.net"}').kind, 'invalid');
  assert.equal(parseDiscoveryInput('{"url":"https://user:pass@node.example.ts.net/","token":"synthetic"}').kind, 'invalid');
});
