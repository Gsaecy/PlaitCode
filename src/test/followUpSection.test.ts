/**
 * 「需要你做的」必须收在消息末尾（用户 2026-12-12 两次贴图）。
 *
 * 场景：模型在一轮中间就写出这一节，然后继续调工具、继续写 —— 用户读到的感受是
 * 「任务已经结束了，而且下面还有一大堆内容」。
 *
 * 这里钉住三件事：
 *  1. 纯函数能认出标题、能切出这一节的边界（media/follow-up-section.js）；
 *  2. 真实 DOM：这一节被搬到消息末尾做成卡片，流式时标注「阶段性结论」；
 *  3. 界面生命周期日志真的落到 info 级别（否则白屏时依然没有证据）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { BASE_STATE, mountChatDom } from './support/chatDom';

interface FollowUpSection {
  isFollowUpTitle: (value: string) => boolean;
  findFollowUpLine: (value: string) => number;
  splitFollowUpSection: (value: string) => { before: string; section: string; after: string };
}

function loadModule(): FollowUpSection {
  const sandbox: Record<string, unknown> = {};
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync('media/follow-up-section.js', 'utf8'), sandbox);
  const module = sandbox.HWChatFollowUpSection as FollowUpSection | undefined;
  assert.ok(module, 'media/follow-up-section.js 必须挂载 HWChatFollowUpSection');
  return module;
}

const section = loadModule();

test('标题识别：装饰可省，正文里提到不算', () => {
  for (const title of ['🔔 需要你做的', '需要你做的', '**需要你做的**', '### 需要你做的', '需要你做的（共 3 步）', 'What you need to do']) {
    assert.ok(section.isFollowUpTitle(title), `应识别为标题：${title}`);
  }
  for (const text of ['这一步需要你做的判断由脚本负责', '需要你做的', '小标题']) {
    // 「需要你做的」单独一行算标题（第二项），这里只排除句子中的半句与无关文字。
    if (text === '需要你做的') continue;
    assert.equal(section.isFollowUpTitle(text), false, `不应识别为标题：${text}`);
  }
});

test('切分：结论之后的后续内容要留在 after 里（不能被一起收起）', () => {
  const text = [
    '先把现状说清楚。',
    '',
    '🔔 需要你做的',
    '',
    '1. **跑一次脚本**',
    '  - **位置**：普通 PowerShell 窗口',
    '',
    '### 我的理解',
    '',
    '结论之后模型又接着干活。',
  ].join('\n');
  const split = section.splitFollowUpSection(text);
  assert.match(split.before, /先把现状说清楚/);
  assert.match(split.section, /需要你做的/);
  assert.match(split.section, /跑一次脚本/);
  assert.doesNotMatch(split.section, /我的理解/, '下一个标题之后的内容不属于这一节');
  assert.match(split.after, /我的理解/);
  assert.match(split.after, /接着干活/);
});

test('切分：没有这一节时原样返回', () => {
  const text = '就一段普通说明。\n\n第二段。';
  const split = section.splitFollowUpSection(text);
  assert.equal(split.section, '');
  assert.equal(split.before, text);
});

function assistantMessage(content: string, status: string): Record<string, unknown> {
  const at = new Date('2026-12-12T07:00:00Z').getTime();
  return { id: `m-${Math.random().toString(36).slice(2)}`, role: 'assistant', content, status, at, createdAt: at };
}

const RUNNING_REPLY = [
  '先把现状说清楚。',
  '',
  '🔔 需要你做的',
  '',
  '1. **跑一次修复脚本**',
  '  - **位置**：普通 PowerShell 窗口',
].join('\n');

test('还在执行：这一节被移到末尾并标注「阶段性结论」', async () => {
  const dom = await mountChatDom();
  assert.deepEqual(dom.errors, [], '界面脚本不该抛错');
  dom.push({ ...BASE_STATE, messages: [assistantMessage(RUNNING_REPLY, 'streaming')] }, 'c1');
  const root = dom.document.getElementById('messageList') as any;

  const card = root.querySelector('.message-follow-up.is-provisional');
  assert.ok(card, '进行中的这一节要收进卡片并标注阶段性');
  assert.match(String(card.querySelector('.message-follow-up-label')?.textContent), /阶段性结论/);
  assert.match(String(card.textContent), /跑一次修复脚本/, '内容一个字都不能丢');

  // 关键：卡片必须是这条消息里**最后一个内容块**（用户：结论下面不该还有一大屏）。
  // 流式时后面还会跟一个 `.stream-cursor` 光标，那是允许的。
  const body = card.parentElement as any;
  const content = [...body.children].filter((node: any) => !node.classList?.contains('stream-cursor'));
  assert.equal(content[content.length - 1], card, '卡片必须在消息末尾（光标除外）');
});

test('这一轮结束：卡片换回正常标题，仍然在末尾', async () => {
  const dom = await mountChatDom();
  dom.push({ ...BASE_STATE, messages: [assistantMessage(RUNNING_REPLY, 'complete')] }, null);
  const root = dom.document.getElementById('messageList') as any;
  const card = root.querySelector('.message-follow-up');
  assert.ok(card, '结束后仍是一张独立卡片（不再夹在正文中间）');
  assert.equal(card.classList.contains('is-provisional'), false, '不再是阶段性');
  assert.match(String(card.querySelector('.message-follow-up-label')?.textContent), /需要你做的/);
});

test('流式继续写：新内容不能落进「需要你做的」卡片里', async () => {
  const dom = await mountChatDom();
  const first = [
    '先把现状说清楚。',
    '',
    '🔔 需要你做的',
    '',
    '1. **跑一次修复脚本**',
  ].join('\n');
  dom.push({ ...BASE_STATE, messages: [assistantMessage(first, 'streaming')] }, 'c1');
  const root = dom.document.getElementById('messageList') as any;
  const card = root.querySelector('.message-follow-up');
  assert.ok(card, '先要有卡片');

  // 模型继续写：追加到一个新标题下的新段落。
  const grown = `${first}\n\n### 后续\n\n这一段是在结论之后继续写的内容。`;
  dom.push({ ...BASE_STATE, messages: [assistantMessage(grown, 'streaming')] }, 'c1');
  const cardAfter = root.querySelector('.message-follow-up');
  assert.ok(cardAfter, '重画后卡片仍在');
  assert.doesNotMatch(
    String(cardAfter.textContent),
    /这一段是在结论之后继续写的内容/,
    '新写的内容不能被追加进卡片（必须留在卡片之前的正文里）',
  );
  assert.match(String(root.textContent), /这一段是在结论之后继续写的内容/, '新内容要出现在消息里');
  const body = cardAfter.parentElement as any;
  const content = [...body.children].filter((node: any) => !node.classList?.contains('stream-cursor'));
  assert.equal(content[content.length - 1], cardAfter, '卡片仍然在末尾');
});

test('结论之后还有一大屏内容时，卡片也不在中间', async () => {
  const dom = await mountChatDom();
  const long = [
    '先把现状说清楚。',
    '',
    '🔔 需要你做的',
    '',
    '1. **跑一次修复脚本**',
    '',
    '### 我的理解',
    '',
    '下面还有很长的叙述……',
    '还有第二段。',
    '还有第三段。',
  ].join('\n');
  dom.push({ ...BASE_STATE, messages: [assistantMessage(long, 'complete')] }, null);
  const root = dom.document.getElementById('messageList') as any;
  const card = root.querySelector('.message-follow-up');
  const body = card?.parentElement as any;
  const children = [...body.children];
  const index = children.indexOf(card as any);
  assert.ok(index >= 0);
  assert.equal(index, children.length - 1, `卡片必须在末尾（实际第 ${index + 1}/${children.length} 个）`);
  // 结论之后的叙述仍然完整保留（只是排在卡片之前）
  assert.match(String(body.textContent), /下面还有很长的叙述/);
  assert.doesNotMatch(String(card.textContent), /下面还有很长的叙述/, '后续叙述不该被卷进卡片');
});

test('流式增量（streamDelta）不会把这一节渲染成两份', async () => {
  const dom = await mountChatDom();
  const at = new Date('2026-12-12T08:00:00Z').getTime();
  const id = 'm-dup';
  const first = '先说现状。\n\n🔔 需要你做的\n\n1. **跑一次脚本**';
  dom.push({
    ...BASE_STATE,
    messages: [{ id, role: 'assistant', content: first, status: 'streaming', at, createdAt: at }],
  }, 'c1');
  const root = dom.document.getElementById('messageList') as any;
  assert.equal((String(root.textContent).match(/跑一次脚本/g) || []).length, 1, '一开始只有一份');

  // 走真实的增量路径（不是整表重推）：正文继续增长。
  dom.send({ type: 'streamDelta', conversationId: 'c1', messageId: id, content: '\n\n### 后续\n\n新写的一段。' });
  // 界面把增量渲染合并成一次（`scheduleMessagePatch` 用 70ms 定时器），等它落地。
  await new Promise((resolve) => setTimeout(resolve, 250));

  assert.equal((String(root.textContent).match(/跑一次脚本/g) || []).length, 1, '增量之后也不能变成两份');
  assert.equal((String(root.textContent).match(/新写的一段/g) || []).length, 1, `新内容要出现且只出现一次（实际正文：${String(root.textContent).replace(/\s+/g, ' ').slice(0, 180)}）`);
  const card = root.querySelector('.message-follow-up') as any;
  if (card) {
    assert.doesNotMatch(String(card.textContent), /新写的一段/, '新内容仍不能落进卡片');
  }
});

test('卡片标题只出现一次（不再重复原文里那行标题）', async () => {
  const dom = await mountChatDom();
  dom.push({ ...BASE_STATE, messages: [assistantMessage(RUNNING_REPLY, 'complete')] }, null);
  const root = dom.document.getElementById('messageList') as any;
  const card = root.querySelector('.message-follow-up') as any;
  assert.ok(card);
  const occurrences = (String(card.textContent).match(/需要你做的/g) || []).length;
  assert.equal(occurrences, 1, `标题只该出现一次（实际 ${occurrences} 次；卡片内容：${String(card.textContent).replace(/\s+/g, ' ').slice(0, 120)}）`);
});

test('原标题里的括号说明要保留在卡片标题上', async () => {
  const dom = await mountChatDom();
  const text = '结论如下。\n\n🔔 需要你做的（共 3 步）\n\n1. **跑一次脚本**';
  dom.push({ ...BASE_STATE, messages: [assistantMessage(text, 'complete')] }, null);
  const root = dom.document.getElementById('messageList') as any;
  const label = String(root.querySelector('.message-follow-up-label')?.textContent ?? '');
  assert.match(label, /需要你做的/, '标题要在');
  assert.match(label, /（共 3 步）/, `括号说明不能丢（实际：${label}）`);
});

test('提示词要求只在这一轮结束时写这一节', async () => {
  const { FOLLOW_UP_PROMPT } = await import('../agent/followUpPrompt.js');
  assert.match(FOLLOW_UP_PROMPT, /only in the final message of the turn/i);
  assert.match(FOLLOW_UP_PROMPT, /never write it between steps/i);
});

test('webview 生命周期日志真的走 info（否则等于没记）', async () => {
  const source = readFileSync('src/extension.ts', 'utf8');
  assert.match(source, /logView:\s*\(line\)\s*=>\s*output\.info\(line\)/, 'extension.ts 必须把 logView 接到 output.info');
  // 面板侧必须真的有地方用它（不能只有回调没有调用）。
  const panel = readFileSync('src/views/chatPanel.ts', 'utf8');
  assert.match(panel, /private logView\(line: string\): void/, 'ChatPanel 要有 logView');
  assert.match(panel, /this\.logView\(`\[webview\] 开始解析/, '解析开始要记一行');
});

test('webview 真的加载了这个模块（否则识别逻辑等于没有）', () => {
  const panel = readFileSync('src/views/chatPanel.ts', 'utf8');
  const meta = panel.indexOf("'follow-up-section.js'");
  assert.ok(meta > 0, 'chatPanel 必须注入 follow-up-section.js');
  const chat = readFileSync('media/chat.js', 'utf8');
  assert.match(chat, /globalThis\.HWChatFollowUpSection/, 'chat.js 必须读取该模块');
  assert.match(chat, /function pinFollowUpSection/, '必须真的有「搬到末尾」的逻辑');
});
