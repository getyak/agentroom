import assert from 'node:assert/strict';
import test from 'node:test';
import { matrixAgentRequestLimit, matrixAgentRequestText, readMatrixAgentChecklist } from '../src/matrix-agent-checklist.ts';

test('a picked UTF-8 file becomes visible text without a local path or content omission', async () => {
  const text = '请保留以下代码块\r\n```sh\r\nprintf x\r\n```\r\n';
  const file = new File([text], '清单.MD');
  const checklist = await readMatrixAgentChecklist(file);
  assert.deepEqual(checklist, { name: file.name, text });
  assert.equal(matrixAgentRequestText(' 请整理 ', checklist),
    '参考清单正文\n\n````\n文件 清单.MD\n\n' + text + '````\n\n请整理');
  assert.equal(matrixAgentRequestText(' 请整理 '), '请整理');
});

test('combined request size includes the filename and formatting without truncating the selected text', async () => {
  const overhead = matrixAgentRequestText('', { name: 'check.txt', text: 'a' }).length - 1;
  const text = '清'.repeat(matrixAgentRequestLimit - overhead);
  const checklist = await readMatrixAgentChecklist(new File([text], 'check.txt'));
  assert.equal(matrixAgentRequestText('', checklist).length, matrixAgentRequestLimit);
  assert.equal(matrixAgentRequestText('Q', checklist).length, matrixAgentRequestLimit + 3);
  await assert.rejects(readMatrixAgentChecklist(new File([text + '多'], 'check.txt')), /最多 2000/);
});

test('invalid files and bytes fail before they can be added to a request', async () => {
  await assert.rejects(readMatrixAgentChecklist(new File(['valid'], 'check.pdf')), /请选择/);
  await assert.rejects(readMatrixAgentChecklist(new File(['line\n'], '../check.md')), /请选择/);
  await assert.rejects(readMatrixAgentChecklist(new File([new Uint8Array([0xff, 0xff])], 'check.txt')), /UTF-8/);
  await assert.rejects(readMatrixAgentChecklist(new File(['before\0after'], 'check.txt')), /有效正文/);
  await assert.rejects(readMatrixAgentChecklist(new File(['  \n'], 'check.txt')), /有效正文/);
});
