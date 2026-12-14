/**
 * 「重载窗口后仍然一直提示 Agent 正在收尾」的根因（用户 2026-12-12）。
 *
 * 这条提示的判据是 `taskQueue.isAccepting() === false`，而**运行登记 `runs` 要等到
 * 任务记忆落库、项目文档写入之后才删** —— 那两步是真实文件 IO（本机日志里
 * `[cleanup]` 单次扫描就要 11 秒）。一旦变慢或卡住，界面就一直显示「收尾中」，
 * 用户一句话都发不出去，只能重载窗口。
 *
 * 修法：先删登记（界面立刻恢复「没在跑」），再写盘；写盘也有上限。
 * 这里钉住顺序与上限，避免以后又把慢操作塞回删除之前。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const PANEL = readFileSync('src/views/chatPanel.ts', 'utf8');

function bodyOf(marker: string, length: number): string {
  const start = PANEL.indexOf(marker);
  assert.ok(start > 0, `找不到 ${marker}`);
  return PANEL.slice(start, start + length);
}

test('运行收尾：先删运行登记，再写盘（否则界面永远显示「收尾中」）', () => {
  const tail = bodyOf('const finishingOwnRun = this.runs.get(conversationId) === run;', 700);
  const deleteIndex = tail.indexOf('this.runs.delete(conversationId)');
  const memoryIndex = tail.indexOf('this.flushTaskMemory(conversationId)');
  assert.ok(deleteIndex > 0, '必须删登记');
  assert.ok(memoryIndex > 0, '仍然要写任务记忆');
  assert.ok(deleteIndex < memoryIndex, '删登记必须在写盘之前：写盘慢的时候不能再占着「正在跑」的状态');
});

test('运行收尾：任务记忆落库有上限，超时也要放行发送', () => {
  const tail = bodyOf('const finishingOwnRun = this.runs.get(conversationId) === run;', 1_200);
  assert.match(tail, /withDeadline\(\s*this\.flushTaskMemory\(conversationId\)/, '落库要包在 withDeadline 里');
  assert.match(tail, /RUN_BOOKKEEPING_TIMEOUT_MS/, '上限要用具名常量');
  assert.match(PANEL, /const RUN_BOOKKEEPING_TIMEOUT_MS = \d+_000;/, '上限必须是有限值');
});

test('运行收尾：项目文档写入不阻塞发送（它只是附加收益）', () => {
  const tail = bodyOf('const finishingOwnRun = this.runs.get(conversationId) === run;', 1_600);
  assert.match(tail, /void this\.recordRunToProjectDoc\(run\)\.catch\(/, '项目文档写盘应放后台，不 await');
});

test('收尾期间排队消息可等可弃：按停止立刻补发', () => {
  const stop = bodyOf('stop(): void {', 1_200);
  assert.match(stop, /flushDeferredSends/, '按下停止要把排队的消息发出去（用户已经不想等了）');
});
