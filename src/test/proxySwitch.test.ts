/**
 * 代理开关（用户 2026-12-12：「hwchat 的代理没法关闭，可以设置成能启动代理和不要代理」）。
 *
 * 以前只有 `hwchat.proxy` 一个字符串：关代理的唯一办法是清空地址，想再开就得重新抄一遍；
 * 而且分不清「没配过」和「配了但要临时直连」。现在多一个布尔开关，判定集中在
 * `resolveProxyAddress()` —— 这里执行的就是它，不依赖网络也不依赖 VS Code。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { resolveProxyAddress } from '../providers/proxyFetch';

test('proxy switch: off means direct even when an address is stored', () => {
  assert.equal(resolveProxyAddress({ proxy: 'http://127.0.0.1:8080', proxyEnabled: false }), '');
});

test('proxy switch: on uses the stored address', () => {
  assert.equal(resolveProxyAddress({ proxy: 'http://127.0.0.1:8080', proxyEnabled: true }), 'http://127.0.0.1:8080');
});

test('proxy switch: an old config without the flag keeps proxying (no silent break on upgrade)', () => {
  assert.equal(resolveProxyAddress({ proxy: 'http://127.0.0.1:8080' }), 'http://127.0.0.1:8080');
});

test('proxy switch: empty or blank address is always direct', () => {
  assert.equal(resolveProxyAddress({ proxy: '', proxyEnabled: true }), '');
  assert.equal(resolveProxyAddress({ proxy: '   ', proxyEnabled: true }), '');
  assert.equal(resolveProxyAddress({}), '');
});

test('proxy switch: address is trimmed', () => {
  assert.equal(resolveProxyAddress({ proxy: '  http://127.0.0.1:8080  ', proxyEnabled: true }), 'http://127.0.0.1:8080');
});

test('proxy switch UI: sliding switch like other booleans, not a bare checkbox + text', () => {
  const panel = readFileSync('src/views/settingsPanel.ts', 'utf8');
  assert.match(panel, /<input id="proxyEnabled" class="switch" type="checkbox"/, '代理开关要复用左右滑动的 .switch');
  assert.doesNotMatch(panel, /inline-control"><input id="proxyEnabled"/, '不要再画成裸复选框 + 文字');
  const css = readFileSync('media/settings.css', 'utf8');
  assert.match(css, /\.switch:checked::after\s*\{[^}]*translateX/, '开启时圆点要滑到右侧');
  assert.match(css, /\.switch:checked\s*\{[^}]*background:\s*var\(--accent\)/, '开启态要有明确底色');
});
