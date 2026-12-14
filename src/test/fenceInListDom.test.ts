import assert from 'node:assert/strict';
import test from 'node:test';
import { BASE_STATE, mountChatDom } from './support/chatDom';

/**
 * 用户 2026-12-12（贴图）：「为啥要我执行的命令块显示的是正常文案，而判断结果的内容显示在块里面？」
 *
 * 现场（同一条回复里的原文）：
 *
 * ```
 *   - **位置**：普通 PowerShell 窗口
 *   - ```powershell loc=local tool=powershell
 *     Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile',…
 *     ```
 *   - **预期**：弹 UAC → 新窗口打印 0~9 节，最后出现 `RESULT: …`
 * ```
 *
 * 渲染结果是：围栏那一行当普通文字显示、命令也当正文，
 * 而后面的「预期 / 第 2 步」整段被吞进一个标着 `code` 的块里 ——
 * 因为围着列表标记的围栏没被认出来，**结束围栏**反而被当成了开头。
 *
 * 这里把 `media/` 下的真实脚本全部挂上（`chatDom` 现在会按真实页面的顺序加载），
 * 再喂同一条 markdown，直接读 DOM 验证。
 */

const BROKEN_REPLY = [
  '🔔 需要你做的',
  '',
  '1. 提权跑一次修复脚本',
  '  - **位置**：普通 PowerShell 窗口',
  '  - ```powershell loc=local tool=powershell',
  "    Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','D:\\AI projects\\www.bio-zhiyan.com\\tmp\\dongle\\fix-ccid.ps1'",
  '    ```',
  '  - **预期**：弹 UAC → 新窗口打印 0~9 节，最后出现 `RESULT: …`',
  '',
  '2. **如果 `RESULT` 不是 `CARD_VISIBLE_IN_GPG`，按脚本第 9 节手动选驱动**',
  '  - **位置**：`Win+X` → 设备管理器',
].join('\n');

function assistantMessage(content: string): Record<string, unknown> {
  const at = new Date('2026-12-12T06:00:00Z').getTime();
  return {
    id: `m-${Math.random().toString(36).slice(2)}`,
    role: 'assistant',
    content,
    status: 'complete',
    at,
    createdAt: at,
  };
}

test('围栏写在列表项里：命令进代码块，「预期」不再被吞进去', async () => {
  const dom = await mountChatDom();
  assert.deepEqual(dom.errors, [], '界面脚本不该抛错');
  dom.push({ ...BASE_STATE, messages: [assistantMessage(BROKEN_REPLY)] });

  const root = dom.document.getElementById('messageList') as any;
  assert.ok(root, '要渲染出消息列表');

  const blocks = [...root.querySelectorAll('.code-block')] as any[];
  assert.equal(blocks.length, 1, `只应有一个代码块（实际 ${blocks.length} 个）`);
  const code = blocks[0].querySelector('pre code').textContent as string;
  assert.match(code, /^Start-Process powershell -Verb RunAs/, '代码块里必须是命令本身');
  assert.doesNotMatch(code, /预期/, '「预期」不能被吞进代码块');
  assert.doesNotMatch(code, /设备管理器/, '第 2 步也不能被吞进代码块');
  assert.doesNotMatch(code, /```/, '代码块里不该残留围栏标记');

  // 位置/工具标注要认出来：这才是「需要我在本机跑」的那张卡
  assert.ok(blocks[0].classList.contains('terminal-command'), '要按终端命令渲染（带位置与工具标签）');

  // 反引号那一行不能再作为文字露出来
  const text = root.textContent as string;
  assert.doesNotMatch(text, /```/, `正文里不能出现围栏标记（实际：${text.slice(0, 200)}）`);
  // 「预期」与第 2 步必须是正文，且在列表里
  assert.match(text, /预期/, '「预期」要作为正文出现在列表里');
  assert.match(text, /设备管理器/, '第 2 步要作为正文出现');
});

test('列表项里写的围栏：位置与工具标签照常显示（用户要知道在哪跑）', async () => {
  const dom = await mountChatDom();
  dom.push({ ...BASE_STATE, messages: [assistantMessage(BROKEN_REPLY)] });
  const root = dom.document.getElementById('messageList') as any;
  const chips = [...root.querySelectorAll('.code-chip')].map((node: any) => node.textContent);
  assert.ok(chips.some((item) => /本地|本机/.test(String(item))), `要显示「本地终端」（实际：${chips.join('|')}）`);
  assert.ok(chips.some((item) => /powershell/i.test(String(item))), `要显示工具 powershell（实际：${chips.join('|')}）`);
});

test('流式输出到一半（结束围栏还没来）也不闪成正文', async () => {
  const dom = await mountChatDom();
  const partial = BROKEN_REPLY.split('\n').slice(0, 6).join('\n');
  dom.push({ ...BASE_STATE, messages: [assistantMessage(partial)] }, 'c1');
  const root = dom.document.getElementById('messageList') as any;
  const blocks = [...root.querySelectorAll('.code-block')] as any[];
  assert.equal(blocks.length, 1, '已经出现的围栏要立刻按代码块渲染');
  assert.match(blocks[0].querySelector('pre code').textContent as string, /Start-Process/);
});
