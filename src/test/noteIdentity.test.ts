/**
 * 协作消息 id 的取值。
 *
 * 现场（2026-12-12，从一次偶发失败的用例查出来的）：`makeNote` 以前用
 * `from.id + 时间戳` 生成 id，而收端按 id 幂等去重 —— 于是同一台设备在**同一毫秒**
 * 里发出的两条不同消息会**静默丢掉第二条**。主机把一批消息转发给第三台设备时，
 * 相同 from + 相同时间戳很常见，所以这不是只有测试才会遇到的形态。
 *
 * 修法：id 也把正文算进去。正文相同的重投仍然得到同一个 id，幂等去重不受影响。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeNote, type SyncPeer } from '../sync/lanProtocol';

const mac: SyncPeer = { id: 'p-mac', name: 'Mac mini', platform: 'darwin', project: 'app', version: 'test' };

test('note id: 同一毫秒的两条不同消息不能撞 id', () => {
  const at = 1_700_000_000_000;
  const first = makeNote(mac, { body: '第一条：文件上限多少？' }, at);
  const second = makeNote(mac, { body: '第二条：继续吧' }, at);
  assert.ok(first && second);
  assert.notEqual(second.id, first.id, '正文不同就是不同的消息，不能因为同一个毫秒被去重丢掉');
});

test('note id: 同一条消息重复构造仍然是同一个 id（重投要幂等）', () => {
  const at = 1_700_000_000_000;
  const first = makeNote(mac, { body: '同一条', topic: 't1' }, at);
  const again = makeNote(mac, { body: '同一条', topic: 't1' }, at);
  assert.ok(first && again);
  assert.equal(again.id, first.id);
});

test('note id: 显式 seed 仍然可以覆盖默认算法', () => {
  const at = 1_700_000_000_000;
  const note = makeNote(mac, { body: '任意' }, at, 'fixed-seed');
  assert.ok(note);
  assert.equal(note.id, makeNote(mac, { body: '另一个人发的' }, at, 'fixed-seed')?.id, '相同 seed 得到相同 id（测试/迁移用）');
});
