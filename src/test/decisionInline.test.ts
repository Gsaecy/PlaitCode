import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConversationStorage } from '../core/storage';
import { ChatPanel } from '../views/chatPanel';
import { Uri } from './support/vscodeMock';

/**
 * 用户 2026-12-12（贴图）：「选中的方案，一直显示在最底下，而不是显示在对话那一刻的对话记录里」。
 *
 * 原因不是排序 —— `ask_user_choice` 是在一次工具调用里挂起等用户拍板的，用户回答后
 * agent 继续往**同一条** assistant 消息里追加内容。那条消息在列表里的位置在回答**之前**，
 * 于是回答之后的所有输出都渲染在回答上方，而回答气泡被永久钉在最底下。
 *
 * 修法：回答的那一刻把当前回复收口，后续输出另起一条挂在回答之后的回复气泡。
 * 这里直接驱动面板验证「存储里回答确实排在后续输出之前」。
 */

interface ActiveResponseLike {
  taskId: string;
  userMessageId: string;
  assistantMessageId: string;
  content: string;
  reasoning: string;
  tools: unknown[];
  usedSkills: unknown[];
  toolStartIndex: number;
  activated: boolean;
  completed: boolean;
}

type Internals = {
  runs: Map<string, unknown>;
  splitActiveResponse(run: unknown, answerMessageId: string | undefined): Promise<void>;
  ensureActiveResponse(run: unknown): Promise<ActiveResponseLike | undefined>;
};

async function makePanel(): Promise<{
  panel: ChatPanel;
  internals: Internals;
  storage: ConversationStorage;
  posted: Array<Record<string, unknown>>;
  dir: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'hwchat-decision-inline-'));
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
  panel.resolveWebviewView({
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
  } as never);
  return { panel, internals: panel as unknown as Internals, storage, posted, dir };
}

/** 造一轮运行 + 一条正在写的回复（消息真的写进存储，顺序才可验证）。 */
async function makeRun(storage: ConversationStorage, conversationId: string): Promise<{
  run: Record<string, unknown>;
  nodeId: string;
  response: ActiveResponseLike;
  userMessageId: string;
  assistantMessageId: string;
}> {
  const user = await storage.appendMessage(conversationId, {
    role: 'user',
    content: '把 dongle 配好',
    status: 'complete',
  });
  const assistant = await storage.appendMessage(conversationId, {
    role: 'assistant',
    content: '先看现状，再决定方案。',
    status: 'streaming',
    replyToMessageId: user.id,
  });
  const nodeId = 'task-root';
  const response: ActiveResponseLike = {
    taskId: nodeId,
    userMessageId: user.id,
    assistantMessageId: assistant.id,
    content: '先看现状，再决定方案。',
    reasoning: '',
    tools: [{ name: 'ask_user_choice' }],
    usedSkills: [],
    toolStartIndex: 0,
    activated: true,
    completed: false,
  };
  const run: Record<string, unknown> = {
    conversationId,
    runId: 'run-1',
    settings: { model: 'deepseek-flash' },
    responses: new Map([[nodeId, response]]),
    activeResponseTaskId: nodeId,
    globalTools: [],
    lastCheckpointByMessage: new Map(),
    checkpointTail: Promise.resolve(),
  };
  return { run, nodeId, response, userMessageId: user.id, assistantMessageId: assistant.id };
}

test('回答方案之后：之前的回复收口，后续输出新起一条（挂在回答之后）', async () => {
  const { panel, internals, storage, posted, dir } = await makePanel();
  try {
    const conversationId = (await storage.createConversation('方案切段')).id;
    const { run, nodeId, response, assistantMessageId } = await makeRun(storage, conversationId);

    // 用户点了一个方案 → 先落一条回答气泡，再把这一轮切成两段。
    const answer = await storage.appendMessage(conversationId, {
      role: 'user',
      content: '选择方案：让配置只认插着的这块设备（把 dongle2 排第一）',
      status: 'complete',
      executionStatus: 'done',
    });
    await internals.splitActiveResponse(run, answer.id);

    // 1. 旧回复已经收口（不再是 streaming），内容保留。
    const sealed = (await storage.getMessages(conversationId)).messages
      .find((item) => item.id === assistantMessageId)!;
    assert.equal(sealed.status, 'complete', '回答之后旧回复必须收口，不能再往它里面追加');
    assert.match(sealed.content, /先看现状/, '已经写出来的内容不能丢');
    assert.equal((response as ActiveResponseLike).completed, true);
    assert.equal(run.activeResponseTaskId, undefined, '这一段已经结束了');
    const continuation = run.continuation as { nodeId: string; anchorUserMessageId: string };
    assert.equal(continuation.nodeId, nodeId, '下一段仍是同一个任务节点（任务树不额外多一条）');
    assert.equal(continuation.anchorUserMessageId, answer.id, '新回复要挂在用户回答之后');

    // 2. 后续输出到来时才真的建新气泡（避免空壳）。
    const next = await internals.ensureActiveResponse(run);
    assert.ok(next, '要有新的回复气泡承接后续输出');
    assert.notEqual(next!.assistantMessageId, assistantMessageId, '必须是另一条消息');
    assert.equal(next!.userMessageId, answer.id, '锚点是用户的回答');
    assert.equal(run.activeResponseTaskId, nodeId);
    assert.ok(
      posted.some((item) => item.type === 'messageAdded' && (item.message as { id?: string })?.id === next!.assistantMessageId),
      '界面要收到 messageAdded 才会把它画出来',
    );

    // 3. 关键：存储顺序必须是「旧回复 → 用户的回答 → 后续回复」。
    const ordered = (await storage.getMessages(conversationId)).messages.map((item) => item.id);
    const indexSealed = ordered.indexOf(assistantMessageId);
    const indexAnswer = ordered.indexOf(answer.id);
    const indexNext = ordered.indexOf(next!.assistantMessageId);
    assert.ok(indexSealed >= 0 && indexAnswer >= 0 && indexNext >= 0, '三条都要在');
    assert.ok(indexSealed < indexAnswer, '回答排在旧回复之后');
    assert.ok(indexAnswer < indexNext, '后续输出排在回答之后 —— 这就是「那一刻的位置」');
  } finally {
    panel.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('回答之后 agent 什么都没写：不留空壳气泡', async () => {
  const { panel, internals, storage, dir } = await makePanel();
  try {
    const conversationId = (await storage.createConversation('空壳')).id;
    const { run } = await makeRun(storage, conversationId);
    const answer = await storage.appendMessage(conversationId, {
      role: 'user',
      content: '不用改了',
      status: 'complete',
      executionStatus: 'done',
    });
    await internals.splitActiveResponse(run, answer.id);
    // 没有再产生输出：`ensureActiveResponse` 永远不该被调用，队列里也不该多出消息。
    const before = (await storage.getMessages(conversationId)).messages.length;
    assert.equal(before, 3, '只有：原始用户消息 / 旧回复 / 回答');
  } finally {
    panel.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('没有正在写的回复时切段是空操作（不能凭空造气泡）', async () => {
  const { panel, internals, storage, dir } = await makePanel();
  try {
    const conversationId = (await storage.createConversation('空操作')).id;
    const { run } = await makeRun(storage, conversationId);
    run.activeResponseTaskId = undefined;
    await internals.splitActiveResponse(run, undefined);
    assert.equal(run.continuation, undefined);
    assert.equal(await internals.ensureActiveResponse(run), undefined);
    const messages = (await storage.getMessages(conversationId)).messages.length;
    assert.equal(messages, 2, '不该多出任何消息');
  } finally {
    panel.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
