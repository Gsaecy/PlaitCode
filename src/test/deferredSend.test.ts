import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConversationStorage } from '../core/storage';
import { ChatPanel } from '../views/chatPanel';
import { Uri } from './support/vscodeMock';

/**
 * 用户 2026-12-12：「对话中发消息进去，结果输入的内容没法发送到对话，提示 agent 正在收尾」。
 *
 * 现场是这样的：界面在发送那一刻已经把输入框清空（`media/chat.js` 的 `submit()`：
 * `promptInput.value = ''`），宿主再一看这一轮已经进了收尾（`taskQueue.isAccepting()`
 * 为 false），只弹一句「Agent 正在收尾，请稍后再次发送」就返回 —— 用户打的那句话
 * **彻底丢了**，还得自己重打一遍。
 *
 * 而「收尾」恰恰是最长的阶段之一：落盘、任务记忆、项目文档、语义索引、群回执…
 *
 * 修法：收尾期间发来的消息记进 `deferredSends`，那一轮真正结束后自动发出。
 * 下面直接驱动面板验证，不看源码文本。
 */

type Internals = {
  activeConversationId?: string;
  runs: Map<string, unknown>;
  deferredSends: Map<string, Array<{ content: string; at: number }>>;
  pendingSends: Set<string>;
  queueRunningMessage(text: string): Promise<void>;
  flushDeferredSends(conversationId: string): Promise<void>;
  pendingAttachments: unknown[];
  pendingContext: unknown;
  send(text: string): Promise<void>;
};

async function makePanel(): Promise<{
  panel: ChatPanel;
  internals: Internals;
  posted: Array<Record<string, unknown>>;
  dir: string;
  /** 真的存进存储里的对话 id（面板会核对「当前对话是否存在」，假的 id 会被它清掉）。 */
  conversation: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'hwchat-defer-'));
  const storage = new ConversationStorage(dir);
  await storage.initialize();
  const skills = new Proxy({
    sharedActiveIds: () => [],
    list: () => [],
    hasScanned: true,
    onDidChangeSharedState: { event: () => ({ dispose() { /* noop */ } }) },
    onDidChangeSkills: { event: () => ({ dispose() { /* noop */ } }) },
  } as Record<string, unknown>, {
    get(target, key: string) {
      if (key in target) return target[key];
      return () => [];
    },
  });
  const toolExecutor = new Proxy({
    definitions: () => [],
    dispose: () => undefined,
    isWorkspaceTrusted: () => true,
  } as Record<string, unknown>, {
    get(target, key: string) {
      if (key in target) return target[key];
      return () => undefined;
    },
  }) as never;
  const secrets = {
    async get() { return undefined; },
    async store() { return undefined; },
    async delete() { return undefined; },
    onDidChange: () => ({ dispose() { /* noop */ } }),
  };
  const panel = new ChatPanel(
    Uri.file(join(process.cwd(), 'extension-root')) as never,
    Uri.file(join(dir, 'attachments')) as never,
    storage as never,
    {} as never,
    secrets as never,
    skills as never,
    toolExecutor as never,
    {} as never,
  );
  const posted: Array<Record<string, unknown>> = [];
  const fakeView = {
    visible: true,
    onDidDispose: () => ({ dispose() { /* noop */ } }),
    onDidChangeVisibility: () => ({ dispose() { /* noop */ } }),
    webview: {
      options: {} as never,
      cspSource: 'vscode-resource:',
      asWebviewUri: (uri: { toString(): string }) => uri,
      onDidReceiveMessage: () => ({ dispose() { /* noop */ } }),
      html: '',
      async postMessage(message: Record<string, unknown>) {
        posted.push(message);
        return true;
      },
    },
  };
  panel.resolveWebviewView(fakeView as never);
  /*
   * 必须有一条**真的**对话：`runSendState()` 发现「当前对话不在列表里」会把
   * `activeConversationId` 清成 undefined（面板对账的一部分），异步跑起来会把
   * 测试里手动设的假 id 抹掉。
   */
  const conversation = (await storage.createConversation('收尾队列测试')).id;
  return { panel, internals: panel as unknown as Internals, posted, dir, conversation };
}

/** 造一轮「正在收尾」的运行：队列已关闭，但运行登记还在。 */
function stubFinishingRun(internals: Internals, conversationId: string): void {
  internals.activeConversationId = conversationId;
  internals.runs.set(conversationId, {
    conversationId,
    runId: 'run-1',
    controller: { abort: () => undefined, signal: AbortSignal.abort() },
    taskQueue: { isAccepting: () => false, state: () => ({ active: false, nodes: [] }) },
  });
}

test('收尾期间发的消息不许丢：记进延迟队列，并说清「会自动发出」', async () => {
  const { panel, internals, posted, dir, conversation } = await makePanel();
  try {
    stubFinishingRun(internals, conversation);
    await internals.queueRunningMessage('帮我把端口改成 8080');

    const queued = internals.deferredSends.get(conversation) ?? [];
    assert.equal(queued.length, 1, '消息必须留下来');
    assert.equal(queued[0]!.content, '帮我把端口改成 8080');

    const toasts = posted.filter((item) => item.type === 'toast');
    assert.ok(toasts.length >= 1, '要给用户一条回执（不能静默）');
    const text = String(toasts.at(-1)!.text);
    assert.match(text, /不用再发一次|立刻发出/, `回执要说清消息没丢（实际：${text}）`);
    assert.doesNotMatch(text, /正在收尾，请稍后再次发送/, '不能再让用户自己重打一遍');
  } finally {
    panel.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('收尾结束后自动补发：用户不用再输入一次', async () => {
  const { panel, internals, dir, conversation } = await makePanel();
  try {
    stubFinishingRun(internals, conversation);
    await internals.queueRunningMessage('第二条：顺便把日志加上');
    assert.equal((internals.deferredSends.get(conversation) ?? []).length, 1, '先确认真的排上了');

    const sent: string[] = [];
    internals.send = async (text: string) => { sent.push(text); };
    // 那一轮真的结束了：登记被删掉。
    internals.runs.delete(conversation);
    await internals.flushDeferredSends(conversation);
    assert.deepEqual(sent, ['第二条：顺便把日志加上'], '必须把排队的消息真的发出去');
    assert.equal((internals.deferredSends.get(conversation) ?? []).length, 0, '发出去之后要出队，不能重复发');
  } finally {
    panel.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('用户已经切到别的对话：消息留着，等切回来再发（不能发错对话）', async () => {
  const { panel, internals, dir, conversation } = await makePanel();
  try {
    stubFinishingRun(internals, conversation);
    await internals.queueRunningMessage('这条属于 c-3');

    const sent: string[] = [];
    internals.send = async (text: string) => { sent.push(text); };
    internals.runs.delete(conversation);
    internals.activeConversationId = 'c-other';
    await internals.flushDeferredSends(conversation);
    assert.deepEqual(sent, [], '看的是别的对话时不能发（会发进错的那条）');
    assert.equal((internals.deferredSends.get(conversation) ?? []).length, 1, '要原样留着');

    // 切回 c-3：补发。
    internals.activeConversationId = conversation;
    await internals.flushDeferredSends(conversation);
    assert.deepEqual(sent, ['这条属于 c-3']);
  } finally {
    panel.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('锁还在手上时不发（否则会被判「面板正忙」再退回一次）', async () => {
  const { panel, internals, dir, conversation } = await makePanel();
  try {
    stubFinishingRun(internals, conversation);
    await internals.queueRunningMessage('等锁放开再发');
    internals.runs.delete(conversation);
    const busy = internals.pendingSends as Set<string>;
    busy.add(conversation);

    const sent: string[] = [];
    internals.send = async (text: string) => { sent.push(text); };
    await internals.flushDeferredSends(conversation);
    assert.deepEqual(sent, [], '锁没放开就先别发');
    assert.equal((internals.deferredSends.get(conversation) ?? []).length, 1, '消息要留着，等锁放开再补发');

    // 锁放开后（`send()` 的 finally 会再调一次）真的发出去。
    busy.delete(conversation);
    await internals.flushDeferredSends(conversation);
    assert.deepEqual(sent, ['等锁放开再发']);
  } finally {
    panel.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('收尾链断了也不会把消息困住：排队时起兜底定时器', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync('src/views/chatPanel.ts', 'utf8');

  // 排队时必须起看门狗。
  const queue = source.slice(source.indexOf('private async queueRunningMessage('), source.indexOf('private async send('));
  assert.match(queue, /this\.armDeferredSendWatch\(run\.conversationId\)/, '排队要起兜底定时器');

  // 补发有两条入口：`send()` 的 finally（放锁之后）与看门狗。
  const sendFinally = source.slice(source.indexOf('this.pendingSends.delete(sendKey);'), source.indexOf('private currentActiveResponse('));
  assert.match(sendFinally, /flushDeferredSends\(sendKey\)/, '锁释放后要补发');

  const watch = source.slice(source.indexOf('private armDeferredSendWatch('), source.indexOf('private clearDeferredSendWatch('));
  assert.match(watch, /flushDeferredSends\(conversationId\)/, '看门狗到点也要补发');
  assert.match(watch, /this\.armDeferredSendWatch\(conversationId\)/, '那一轮还在收尾就继续等，别放弃');

  // 定时器必须能在 dispose 里收掉（否则扩展停用后还在跑）。
  assert.match(source, /for \(const conversationId of \[\.\.\.this\.deferredWatch\.keys\(\)\]\) this\.clearDeferredSendWatch\(conversationId\);/);
});

test('运行线程已经不在了：按普通发送处理，不进延迟队列', async () => {
  const { panel, internals, dir, conversation } = await makePanel();
  try {
    internals.activeConversationId = conversation;
    const sent: string[] = [];
    internals.send = async (text: string) => { sent.push(text); };
    await internals.queueRunningMessage('直接发');
    assert.deepEqual(sent, ['直接发'], '没有正在跑的轮次就该照常发送');
    assert.equal(internals.deferredSends.size, 0);
  } finally {
    panel.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
