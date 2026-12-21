'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ApiClientError, createApiClient, normalizeServerOrigin } = require('../lib/api');

const OPEN_TUNNEL_BASE = '/api/v1/host/manage/opentunnel';

function makeFetch(responses = []) {
  const calls = [];
  const fetchAsync = async (request) => {
    calls.push(request);
    if (responses.length === 0) {
      return { ok: true, status: 200, headers: {}, text: '', json: {} };
    }
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchAsync, calls };
}

test('normalizeServerOrigin accepts http/https origins and strips trailing slash', () => {
  assert.equal(normalizeServerOrigin('https://dsh.example.com'), 'https://dsh.example.com');
  assert.equal(normalizeServerOrigin('https://dsh.example.com/'), 'https://dsh.example.com');
  assert.equal(normalizeServerOrigin(' HTTP://Example.COM:8080/ '), 'http://example.com:8080');
  assert.equal(normalizeServerOrigin('http://127.0.0.1:4096'), 'http://127.0.0.1:4096');
  assert.equal(normalizeServerOrigin('https://[::1]:8443/'), 'https://[::1]:8443');
});

test('normalizeServerOrigin rejects invalid origins, credentials, paths, queries and fragments', () => {
  const invalid = [
    '',
    'not a url',
    'ftp://example.com',
    'https://user:pass@example.com',
    'https://user@example.com',
    'https://example.com/path',
    'https://example.com/a/b',
    'https://example.com?x=1',
    'https://example.com#frag',
    'https://example.com//',
    'https://example.com:99999',
    'https://example.com:abc',
    'https://example.com:0',
    'https://example.com /',
    'https://.example.com',
    'https://example..com',
  ];
  for (const value of invalid) {
    assert.throws(
      () => normalizeServerOrigin(value),
      (error) => error instanceof ApiClientError && error.code === 'INVALID_SERVER_URL',
      `expected invalid: ${JSON.stringify(value)}`,
    );
  }
});

test('createApiClient requires a fetchAsync function', () => {
  assert.throws(() => createApiClient(), TypeError);
  assert.throws(() => createApiClient('fetch'), TypeError);
});

test('login posts email/password/rememberDevice and returns payload without echoing secrets on errors', async () => {
  const { fetchAsync, calls } = makeFetch([
    { ok: true, status: 200, headers: {}, text: '', json: { token: 'tok-1', expiresAt: 123, profile: { displayName: 'User' } } },
  ]);
  const client = createApiClient(fetchAsync);
  const result = await client.login('https://srv.example/', {
    account: '  user@example.com ',
    password: 'pw-secret',
    rememberDevice: true,
  });
  assert.equal(result.token, 'tok-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://srv.example/api/v1/auth/login');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.Authorization, undefined);
  assert.deepEqual(calls[0].json, {
    email: 'user@example.com',
    password: 'pw-secret',
    rememberDevice: true,
  });
  assert.equal(calls[0].timeout, 25);
});

test('login defaults rememberDevice to true and validates inputs locally', async () => {
  const { fetchAsync, calls } = makeFetch([
    { ok: true, status: 200, headers: {}, text: '', json: { token: 'tok-2' } },
  ]);
  const client = createApiClient(fetchAsync);
  await client.login('https://srv.example', { account: 'a@b.c', password: 'secret' });
  assert.equal(calls[0].json.rememberDevice, true);

  await assert.rejects(
    () => client.login('https://srv.example', { account: '', password: 'secret' }),
    (error) => error instanceof ApiClientError && error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    () => client.login('https://srv.example', { account: 'a@b.c', password: '' }),
    (error) => error instanceof ApiClientError && error.code === 'INVALID_INPUT',
  );
  assert.equal(calls.length, 1);
});

test('login sanitizes server error messages so password/token are never included', async () => {
  const { fetchAsync } = makeFetch([
    {
      ok: false,
      status: 401,
      headers: {},
      text: '',
      json: { error: { code: 'AUTH_INVALID', message: 'bad pw-secret' } },
    },
  ]);
  const client = createApiClient(fetchAsync);
  await assert.rejects(
    () => client.login('https://srv.example', { account: 'a@b.c', password: 'pw-secret' }),
    (error) => {
      assert.ok(error instanceof ApiClientError);
      assert.equal(error.status, 401);
      assert.equal(error.code, 'AUTH_INVALID');
      assert.equal(error.unauthorized, true);
      assert.ok(!error.message.includes('pw-secret'));
      return true;
    },
  );
});

test('management endpoints hit exact paths, methods, headers and JSON bodies', async () => {
  const { fetchAsync, calls } = makeFetch([
    { ok: true, status: 200, headers: {}, text: '', json: { status: 'ok' } },
    { ok: true, status: 200, headers: {}, text: '', json: { items: [] } },
    { ok: true, status: 200, headers: {}, text: '', json: { name: 'New' } },
    { ok: true, status: 200, headers: {}, text: '', json: { status: 'revoked' } },
    { ok: true, status: 200, headers: {}, text: '', json: { enabled: true, tunnels: [] } },
    { ok: true, status: 200, headers: {}, text: '', json: { registration: { open: true } } },
    { ok: true, status: 200, headers: {}, text: '', json: { registration: { open: false } } },
    { ok: true, status: 200, headers: {}, text: '', json: { id: 't/1', disabled: true } },
    { ok: true, status: 200, headers: {}, text: '', json: { id: 't/1', disabled: false } },
    { ok: true, status: 200, headers: {}, text: '', json: { id: 't/1', name: 'Desk' } },
    { ok: true, status: 200, headers: {}, text: '', json: { status: 'revoked', id: 't/1' } },
  ]);
  const client = createApiClient(fetchAsync);
  const token = 'tok-123';

  await client.logout('https://srv.example', token);
  await client.getDevices('https://srv.example', token);
  await client.renameDevice('https://srv.example', token, 'dev/1', '  Laptop  ');
  await client.deleteDevice('https://srv.example', token, 'dev/1');
  await client.getOpenTunnelStatus('https://srv.example', token);
  await client.setRegistration('https://srv.example', token, { open: true, durationMinutes: 2, maxRegistrations: 1 });
  await client.setRegistration('https://srv.example', token, { open: false, durationMinutes: 9, maxRegistrations: 9 });
  await client.setTunnelDisabled('https://srv.example', token, 't/1', true);
  await client.setTunnelDisabled('https://srv.example', token, 't/1', false);
  await client.renameTunnel('https://srv.example', token, 't/1', ' Desk ');
  await client.deleteTunnel('https://srv.example', token, 't/1');

  assert.deepEqual(calls.map((c) => [c.method, new URL(c.url).pathname]), [
    ['POST', '/api/v1/auth/logout'],
    ['GET', '/api/v1/host/manage/devices'],
    ['PATCH', '/api/v1/host/manage/devices/dev%2F1'],
    ['DELETE', '/api/v1/host/manage/devices/dev%2F1'],
    ['GET', OPEN_TUNNEL_BASE],
    ['POST', `${OPEN_TUNNEL_BASE}/registration`],
    ['POST', `${OPEN_TUNNEL_BASE}/registration`],
    ['POST', `${OPEN_TUNNEL_BASE}/tunnels/t%2F1/disable`],
    ['POST', `${OPEN_TUNNEL_BASE}/tunnels/t%2F1/enable`],
    ['POST', `${OPEN_TUNNEL_BASE}/tunnels/t%2F1/name`],
    ['DELETE', `${OPEN_TUNNEL_BASE}/tunnels/t%2F1`],
  ]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, `Bearer ${token}`);
  }
  assert.equal(calls[2].json.name, 'Laptop');
  assert.equal(calls[3].json, undefined);
  assert.deepEqual(calls[5].json, { open: true, durationMinutes: 2, maxRegistrations: 1 });
  assert.deepEqual(calls[6].json, { open: false });
  assert.equal(calls[7].json, undefined);
  assert.equal(calls[8].json, undefined);
  assert.deepEqual(calls[9].json, { name: 'Desk' });
  assert.equal(calls[10].json, undefined);
});

test('401 errors mark unauthorized and sanitize token from messages', async () => {
  const { fetchAsync } = makeFetch([
    {
      ok: false,
      status: 401,
      headers: {},
      text: '',
      json: { error: { code: 'UNAUTHORIZED', message: 'token tok-secret rejected' } },
    },
  ]);
  const client = createApiClient(fetchAsync);
  await assert.rejects(
    () => client.getDevices('https://srv.example', 'tok-secret'),
    (error) => {
      assert.ok(error instanceof ApiClientError);
      assert.equal(error.status, 401);
      assert.equal(error.code, 'UNAUTHORIZED');
      assert.equal(error.unauthorized, true);
      assert.ok(!error.message.includes('tok-secret'));
      assert.ok(error.message.includes('[redacted]'));
      return true;
    },
  );
});

test('non-401 errors keep code/status and do not mark unauthorized', async () => {
  const { fetchAsync } = makeFetch([
    {
      ok: false,
      status: 403,
      headers: {},
      text: '',
      json: { error: { code: 'WEB_ACCESS_DENIED', message: 'AUTH_INVALID' } },
    },
  ]);
  const client = createApiClient(fetchAsync);
  await assert.rejects(
    () => client.getOpenTunnelStatus('https://srv.example', 'tok'),
    (error) => {
      assert.ok(error instanceof ApiClientError);
      assert.equal(error.status, 403);
      assert.equal(error.code, 'WEB_ACCESS_DENIED');
      assert.equal(error.unauthorized, false);
      return true;
    },
  );
});

test('network failures and malformed success payloads are normalized safely', async () => {
  const { fetchAsync } = makeFetch([new Error('socket error for https://srv.example?token=tok-secret')]);
  const client = createApiClient(fetchAsync);
  await assert.rejects(
    () => client.getDevices('https://srv.example', 'tok-secret'),
    (error) => {
      assert.ok(error instanceof ApiClientError);
      assert.equal(error.status, 0);
      assert.equal(error.code, 'NETWORK_ERROR');
      assert.ok(!error.message.includes('tok-secret'));
      return true;
    },
  );

  const missingToken = makeFetch([{ ok: true, status: 200, headers: {}, text: '', json: { expiresAt: 1 } }]);
  const client2 = createApiClient(missingToken.fetchAsync);
  await assert.rejects(
    () => client2.login('https://srv.example', { account: 'a@b.c', password: 'pw' }),
    (error) => error instanceof ApiClientError && error.code === 'INVALID_RESPONSE',
  );
});

test('missing token rejects management calls locally with unauthorized=true', async () => {
  const { fetchAsync, calls } = makeFetch([]);
  const client = createApiClient(fetchAsync);
  await assert.rejects(
    () => client.getDevices('https://srv.example', ''),
    (error) => {
      assert.ok(error instanceof ApiClientError);
      assert.equal(error.status, 401);
      assert.equal(error.unauthorized, true);
      return true;
    },
  );
  assert.equal(calls.length, 0);
});

test('JSON response text fallback is parsed and setRegistration rejects non-boolean open', async () => {
  const { fetchAsync } = makeFetch([
    { ok: true, status: 200, headers: {}, text: JSON.stringify({ items: [{ deviceId: 'd1' }] }) },
  ]);
  const client = createApiClient(fetchAsync);
  const result = await client.getDevices('https://srv.example', 'tok');
  assert.equal(result.items[0].deviceId, 'd1');
  await assert.rejects(
    () => client.setRegistration('https://srv.example', 'tok', { open: 'yes' }),
    (error) => error instanceof ApiClientError && error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    () => client.renameDevice('https://srv.example', 'tok', 'd1', '   '),
    (error) => error instanceof ApiClientError && error.code === 'INVALID_INPUT',
  );
});
