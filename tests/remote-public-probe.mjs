// Run from an independent GitHub runner against the disposable public fixture.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
const url = new URL(process.env.WECHAT_DOT_PROBE_URL);
assert.equal(url.protocol, 'https:');
assert.match(url.hostname, /^[a-z0-9-]+\.app\.lhr\.life$/);
assert.equal(url.username + url.password + url.search + url.hash, '');
const expected = process.env.WECHAT_DOT_PROBE_TEXT;
assert.match(expected, /^WeChat Dot independent network check: [a-f0-9]{24}$/);
const response = await fetch(url, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'Mozilla/5.0 (iPhone) Mobile MicroMessenger' } });
assert.equal(response.status, 200); assert.equal(await response.text(), expected);
const text = 'independent input ' + randomBytes(12).toString('hex');
const reply = await fetch(new URL('/echo', url), { method: 'POST', body: text, signal: AbortSignal.timeout(30000) });
assert.equal(reply.status, 200); assert.equal(await reply.text(), text);
console.log('PASS: independent network HTTPS page and two-way input through the running desktop fixture. No account data.');
