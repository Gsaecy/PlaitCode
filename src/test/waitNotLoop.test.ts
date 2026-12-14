/**
 * 「等待不是死循环」（用户 2026-12-12 实贴）。
 *
 * 屏幕上出现：
 *
 *     检测到连续 3 次完全相同的工具调用（run_command），已停止自动重试以避免死循环
 *
 * 而那条命令是 `Start-Sleep 60; Get-Content …dism.log -Tail 20` —— **在等 DISM 跑完**。
 * 输出当然一模一样（进度还没打印下一条）。把它掐掉的结果是任务中断、一个字结论都没有，
 * 用户只能自己接手（他紧接着就说了「而且结论也没有」）。
 *
 * 这里钉两件事：
 *  1. 等待型命令（sleep / timeout / 读日志尾部）有更高的重复上限，不被当成死循环；
 *  2. 真的被迫停下时，运行器会**禁用工具再问一次**，要求模型用已有信息写结论。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isWaitCommand, ToolLoopGuard, WAIT_REPEAT_LIMIT } from '../agent/agentRunner';
import type { ToolCall } from '../core/types';

function runCommand(command: string, id = 'c1'): ToolCall {
  return {
    id,
    type: 'function',
    function: { name: 'run_command', arguments: JSON.stringify({ command }) },
  } as ToolCall;
}

test('识别等待型命令：sleep / timeout / 读日志尾部', () => {
  assert.equal(isWaitCommand(runCommand('Start-Sleep -Seconds 60; Get-Content tmp\\dism.log -Tail 20')), true);
  assert.equal(isWaitCommand(runCommand('sleep 30 && cat build.log')), true);
  assert.equal(isWaitCommand(runCommand('timeout /t 30 /nobreak')), true);
  assert.equal(isWaitCommand(runCommand('Get-Content tmp\\dism.log | tail -20')), true);
  // 普通命令不是等待
  assert.equal(isWaitCommand(runCommand('npm run build')), false);
  assert.equal(isWaitCommand({ id: 'x', type: 'function', function: { name: 'read_file', arguments: '{}' } } as ToolCall), false);
});

test('等待型命令连续重复 3 次不判死循环，普通命令仍然 3 次就拦', () => {
  const guard = new ToolLoopGuard();
  const wait = runCommand('Start-Sleep 60; Get-Content log.txt -Tail 20');
  for (let index = 1; index < WAIT_REPEAT_LIMIT; index += 1) {
    assert.equal(guard.observe(wait).blocked, false, `第 ${index} 次等待不该被拦`);
  }
  assert.equal(guard.observe(wait).blocked, true, `等到上限（${WAIT_REPEAT_LIMIT}）才拦`);

  const normal = new ToolLoopGuard();
  const build = runCommand('npm run build');
  normal.observe(build);
  normal.observe(build);
  assert.equal(normal.observe(build).blocked, true, '普通命令沿用 3 次上限');
});

test('等待型命令输出一直不变时，futile 阈值也放宽', () => {
  const guard = new ToolLoopGuard();
  const wait = runCommand('Start-Sleep 60; Get-Content log.txt -Tail 5');
  for (let index = 0; index < 10; index += 1) {
    guard.record(wait, 'success', '进度 63%');
    assert.equal(guard.futile(wait), false, `第 ${index + 1} 次相同输出不该判空转`);
  }
});

test('被迫停下时必须补一次「禁用工具」的结论请求', () => {
  const source = readFileSync('src/agent/agentRunner.ts', 'utf8');
  const start = source.indexOf("if (stopReason !== 'complete' && !options.signal.aborted) {");
  assert.ok(start > 0, '停止分支要存在');
  const body = source.slice(start, start + 1_800);
  assert.match(body, /tools: \[\]/, '结论那一轮必须禁用工具');
  assert.match(body, /已经完成了什么/, '要求写清已完成什么');
  assert.match(body, /下一步需要用户做什么/, '要求写清下一步要用户做什么');
  assert.ok(
    body.indexOf('tools: []') < body.indexOf('stopNoticeFor('),
    '先补结论，再追加「已停止」说明',
  );
});
