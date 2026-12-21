'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPairingFlow, extractHttpsOrigin } = require('../lib/pairing-flow');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await sleep(3);
  }
  throw new Error('waitFor timed out');
}

function makeHarness(options = {}) {
  const statusCalls = [];
  const registrationCalls = [];
  const counts = { ensure: 0, info: 0, code: 0, changes: 0 };
  let statusAttempts = 0;
  const api = {
    async getOpenTunnelStatus() {
      const attempt = statusAttempts;
      statusAttempts += 1;
      const result = options.getStatus
        ? await options.getStatus(attempt)
        : { activeBridges: 0, registration: { open: false } };
      statusCalls.push(result);
      return result;
    },
    async setRegistration(payload) {
      registrationCalls.push(payload);
      if (options.setRegistration) {
        return options.setRegistration(payload, registrationCalls.length);
      }
      return { registration: { open: payload.open, expiresAt: 123 } };
    },
  };
  const flow = createPairingFlow({
    api,
    getLocalInfo: async () => {
      counts.info += 1;
      if (options.getLocalInfo) return options.getLocalInfo(counts.info);
      return { pid: 1, urls: ['https://tunnel.example'] };
    },
    getPairCode: async () => {
      counts.code += 1;
      if (options.getPairCode) return options.getPairCode(counts.code);
      return { code: `CODE-${counts.code}`, expires_in: 60 };
    },
    ensureRemoteEnabled: async () => {
      counts.ensure += 1;
      if (options.ensureRemoteEnabled) return options.ensureRemoteEnabled(counts.ensure);
      return undefined;
    },
    onChange: () => {
      counts.changes += 1;
    },
    now: options.now || (() => Date.now()),
    monitorIntervalMs: options.monitorIntervalMs ?? 15,
    tunnelPollIntervalMs: options.tunnelPollIntervalMs ?? 5,
    tunnelWaitRetries: options.tunnelWaitRetries ?? 10,
    staleCodeRetries: options.staleCodeRetries ?? 3,
    countdownIntervalMs: options.countdownIntervalMs ?? 10,
    autoRefreshOnExpiry: options.autoRefreshOnExpiry ?? true,
    schedule: options.schedule,
    cancelSchedule: options.cancelSchedule,
  });
  return { flow, statusCalls, registrationCalls, counts };
}

test('extractHttpsOrigin extracts only the first public https origin', () => {
  assert.equal(extractHttpsOrigin(null), null);
  assert.equal(extractHttpsOrigin(['http://127.0.0.1:4096']), null);
  assert.equal(extractHttpsOrigin(['https://user:pass@evil.example']), null);
  assert.equal(
    extractHttpsOrigin(['http://localhost:4096', 'https://tunnel.example/path?x=1']),
    'https://tunnel.example',
  );
});

test('opens gate, enables remote when no tunnel, shows QR, then auto-closes after server auto close', async () => {
  const { flow, registrationCalls, counts, statusCalls } = makeHarness({
    getStatus: (attempt) => {
      if (attempt === 0) return { activeBridges: 0, registration: { open: false } };
      if (attempt === 1) return { activeBridges: 0, registration: { open: true, expiresAt: 123 } };
      return { activeBridges: 0, registration: { open: false } };
    },
    getLocalInfo: (call) => ({
      pid: 1,
      urls: [call < 3 ? 'http://127.0.0.1:4096' : 'https://tunnel.example'],
    }),
    getPairCode: () => ({ code: 'PAIR-1', expires_in: 120 }),
  });

  const result = await flow.startPairing();
  assert.equal(result.started, true);
  assert.equal(result.phase, 'ready');
  assert.equal(result.openedByFlow, true);
  assert.equal(counts.ensure, 1);
  assert.deepEqual(registrationCalls[0], { open: true, durationMinutes: 2, maxRegistrations: 1 });
  assert.deepEqual(JSON.parse(result.qrPayload), {
    code: 'PAIR-1',
    urls: ['https://tunnel.example'],
  });
  assert.equal(result.connectUrl, 'https://tunnel.example/auth/connect/PAIR-1');
  assert.equal(result.tunnelUrl, 'https://tunnel.example');
  assert.equal(result.expiresIn, 120);

  await waitFor(() => flow.getState().autoClosed === true && flow.getState().openedByFlow === false);
  const finalState = flow.getState();
  assert.equal(finalState.phase, 'ready');
  assert.equal(finalState.message, '防蹭已自动关闭');
  assert.equal(finalState.connected, false);
  assert.equal(finalState.openedByFlow, false);
  assert.equal(registrationCalls.length, 1, 'server auto close must not trigger another close request');
  assert.ok(statusCalls.length >= 3);

  await flow.stopPairing({ closeGate: true });
  assert.equal(registrationCalls.length, 1);
});

test('existing tunnel detects a new active bridge and immediately closes the gate', async () => {
  const { flow, registrationCalls, counts } = makeHarness({
    getStatus: (attempt) => {
      if (attempt === 0) return { activeBridges: 1, registration: { open: false } };
      if (attempt === 1) return { activeBridges: 1, registration: { open: true } };
      return { activeBridges: 2, registration: { open: true } };
    },
    getLocalInfo: () => ({ pid: 7, urls: ['https://existing.example'] }),
  });

  const result = await flow.startPairing();
  assert.equal(result.phase, 'ready');
  assert.equal(counts.ensure, 0, 'existing tunnel must not trigger remote enable');
  assert.equal(result.baselineBridges, 1);

  await waitFor(() => flow.getState().connected === true && flow.getState().openedByFlow === false);
  const finalState = flow.getState();
  assert.equal(finalState.message, '手机已连接，防蹭已自动关闭');
  assert.equal(finalState.autoClosed, false);
  assert.equal(finalState.connected, true);
  assert.deepEqual(registrationCalls, [
    { open: true, durationMinutes: 2, maxRegistrations: 1 },
    { open: false },
  ]);

  await flow.stopPairing({ closeGate: true });
  assert.equal(registrationCalls.length, 2);
});

test('failure after opening the gate closes the gate in the catch path', async () => {
  const { flow, registrationCalls } = makeHarness({
    getLocalInfo: () => ({ pid: 1, urls: ['http://127.0.0.1:4096'] }),
    ensureRemoteEnabled: () => {
      throw new Error('开启 OpenCode 远程访问失败');
    },
  });

  const result = await flow.startPairing();
  assert.equal(result.started, false);
  assert.equal(result.phase, 'error');
  assert.equal(result.openedByFlow, false);
  assert.equal(result.code, null);
  assert.ok(result.error.includes('开启 OpenCode 远程访问失败'));
  assert.deepEqual(registrationCalls, [
    { open: true, durationMinutes: 2, maxRegistrations: 1 },
    { open: false },
  ]);
});

test('tunnel wait timeout closes the gate and reports a safe error', async () => {
  const { flow, registrationCalls } = makeHarness({
    getLocalInfo: () => ({ pid: 1, urls: ['http://127.0.0.1:4096'] }),
    ensureRemoteEnabled: () => undefined,
    tunnelWaitRetries: 1,
    tunnelPollIntervalMs: 2,
  });

  const result = await flow.startPairing();
  assert.equal(result.phase, 'error');
  assert.match(result.error, /超时/);
  assert.equal(result.openedByFlow, false);
  assert.deepEqual(registrationCalls, [
    { open: true, durationMinutes: 2, maxRegistrations: 1 },
    { open: false },
  ]);
});

test('pair code failure closes the gate and clears sensitive pairing fields', async () => {
  const { flow, registrationCalls } = makeHarness({
    getPairCode: () => {
      throw new Error('无法获取配对码，请稍后重试');
    },
  });

  const result = await flow.startPairing();
  assert.equal(result.phase, 'error');
  assert.equal(result.error, '无法获取配对码，请稍后重试');
  assert.equal(result.code, null);
  assert.equal(result.qrPayload, null);
  assert.equal(result.connectUrl, null);
  assert.equal(result.remainingSeconds, 0);
  assert.equal(registrationCalls.length, 2);
  assert.equal(registrationCalls[1].open, false);
});

test('stale pid or tunnel address retries up to success', async () => {
  const infos = [
    { pid: 1, urls: ['https://tunnel.example'] },
    { pid: 1, urls: ['https://tunnel.example'] },
    { pid: 2, urls: ['https://tunnel.example'] },
    { pid: 2, urls: ['https://tunnel.example'] },
    { pid: 2, urls: ['https://other.example'] },
    { pid: 2, urls: ['https://tunnel.example'] },
    { pid: 2, urls: ['https://tunnel.example'] },
  ];
  const { flow, counts, registrationCalls } = makeHarness({
    getLocalInfo: (call) => infos[call - 1] || infos[infos.length - 1],
    getPairCode: (call) => ({ code: `STALE-${call}`, expires_in: 45 }),
    tunnelPollIntervalMs: 2,
  });

  const result = await flow.startPairing();
  assert.equal(result.phase, 'ready');
  assert.equal(result.code, 'STALE-3');
  assert.equal(counts.code, 3);
  assert.equal(registrationCalls.length, 1);
  assert.equal(result.connectUrl, 'https://tunnel.example/auth/connect/STALE-3');

  await flow.stopPairing({ closeGate: true });
});

test('stale retries are bounded and close the gate after exhausting retries', async () => {
  const { flow, counts, registrationCalls } = makeHarness({
    getLocalInfo: (call) => ({ pid: call, urls: ['https://tunnel.example'] }),
    staleCodeRetries: 3,
    tunnelPollIntervalMs: 2,
  });

  const result = await flow.startPairing();
  assert.equal(result.phase, 'error');
  assert.match(result.error, /发生变化/);
  assert.equal(counts.code, 4, 'initial try plus three retries');
  assert.equal(registrationCalls.length, 2);
  assert.equal(registrationCalls[1].open, false);
  assert.equal(result.openedByFlow, false);
});

test('stopPairing closes an open gate even when close request fails, then clears timers', async () => {
  let closeAttempted = false;
  const { flow, statusCalls, registrationCalls } = makeHarness({
    getStatus: (attempt) => ({ activeBridges: 1, registration: { open: attempt > 0 } }),
    setRegistration: (payload) => {
      if (payload.open === false) {
        closeAttempted = true;
        throw new Error('network down');
      }
      return { registration: { open: true, expiresAt: 123 } };
    },
  });

  const started = await flow.startPairing();
  assert.equal(started.phase, 'ready');
  const beforeStopStatusCalls = statusCalls.length;
  const stopped = await flow.stopPairing({ closeGate: true });
  assert.equal(closeAttempted, true);
  assert.equal(stopped.closedGate, false);
  assert.ok(stopped.closeError);
  assert.equal(stopped.state.phase, 'idle');
  assert.equal(stopped.state.openedByFlow, false);
  assert.equal(registrationCalls.length, 2);
  await sleep(40);
  assert.equal(statusCalls.length, beforeStopStatusCalls, 'monitor timer must be cleared on stop');
});

test('stopPairing with closeGate false does not close the remote gate', async () => {
  const { flow, registrationCalls } = makeHarness({
    getStatus: (attempt) => ({ activeBridges: 0, registration: { open: attempt > 0 } }),
  });
  const started = await flow.startPairing();
  assert.equal(started.phase, 'ready');
  const stopped = await flow.stopPairing({ closeGate: false });
  assert.equal(stopped.closedGate, false);
  assert.equal(stopped.closeError, null);
  assert.equal(registrationCalls.length, 1);
  assert.equal(stopped.state.phase, 'idle');
  assert.match(stopped.state.message, /未关闭/);
});

test('concurrent startPairing calls are ignored while a run is in flight', async () => {
  let releaseBaseline;
  const baselineGate = new Promise((resolve) => {
    releaseBaseline = resolve;
  });
  const { flow, counts, registrationCalls } = makeHarness({
    getStatus: (attempt) => {
      if (attempt === 0) return baselineGate.then(() => ({ activeBridges: 0, registration: { open: false } }));
      return { activeBridges: 0, registration: { open: true } };
    },
  });

  const first = flow.startPairing();
  await sleep(5);
  const second = await flow.startPairing();
  assert.equal(second.started, false);
  assert.equal(second.busy, true);
  releaseBaseline();
  const firstResult = await first;
  assert.equal(firstResult.started, true);
  assert.equal(firstResult.phase, 'ready');
  assert.equal(firstResult.runId, 1);
  assert.equal(flow.getState().runId, 1);
  assert.equal(registrationCalls.length, 1);
  assert.equal(counts.code, 1);
  await flow.stopPairing({ closeGate: true });
});

test('stopPairing during an in-flight start cancels the run without showing a stale QR', async () => {
  let releaseOpen;
  const openGate = new Promise((resolve) => {
    releaseOpen = resolve;
  });
  const harness = makeHarness({
    setRegistration: async (payload, call) => {
      if (payload.open === false) return { registration: { open: false } };
      await openGate;
      return { registration: { open: true, expiresAt: 1 } };
    },
  });
  const startPromise = harness.flow.startPairing();
  await waitFor(() => harness.registrationCalls.length === 1);
  const stopResult = await harness.flow.stopPairing({ closeGate: true });
  assert.equal(stopResult.state.phase, 'idle');
  releaseOpen();
  const startResult = await startPromise;
  assert.equal(startResult.started, false);
  assert.equal(startResult.phase, 'idle');
  assert.equal(startResult.code, null);
  assert.ok(harness.registrationCalls.some((payload) => payload.open === false));
  assert.equal(harness.counts.code, 0);
});

test('manual refresh and countdown expiry refresh replace the QR payload', async () => {
  let nowMs = 1000000;
  const { flow, counts } = makeHarness({
    now: () => nowMs,
    getStatus: (attempt) => ({ activeBridges: 0, registration: { open: attempt > 0 } }),
    getPairCode: (call) => ({ code: `AUTO-${call}`, expires_in: 1 }),
    countdownIntervalMs: 5,
    autoRefreshOnExpiry: true,
  });

  const started = await flow.startPairing();
  assert.equal(started.code, 'AUTO-1');
  assert.equal(started.remainingSeconds, 1);

  const refreshed = await flow.refreshCode();
  assert.equal(refreshed.refreshed, true);
  assert.equal(refreshed.code, 'AUTO-2');
  assert.deepEqual(JSON.parse(refreshed.qrPayload), {
    code: 'AUTO-2',
    urls: ['https://tunnel.example'],
  });
  assert.equal(refreshed.connectUrl, 'https://tunnel.example/auth/connect/AUTO-2');

  nowMs += 2500;
  await waitFor(() => flow.getState().code === 'AUTO-3', 1500);
  assert.equal(counts.code, 3);
  assert.equal(flow.getState().remainingSeconds, 1);

  await flow.stopPairing({ closeGate: true });
  const callsAfterStop = counts.code;
  await sleep(30);
  assert.equal(counts.code, callsAfterStop);
});

test('late open from an old stopped flow never closes a newer flow window', async () => {
  const server = { open: false };
  let releaseOldOpen;
  const oldOpenGate = new Promise((resolve) => {
    releaseOldOpen = resolve;
  });
  let openCalls = 0;
  const { flow, registrationCalls, statusCalls } = makeHarness({
    getStatus: () => ({ activeBridges: 0, registration: { open: server.open } }),
    setRegistration: async (payload) => {
      if (payload.open === true) {
        openCalls += 1;
        if (openCalls === 1) {
          await oldOpenGate;
          server.open = true;
          return { registration: { open: true, expiresAt: 123 } };
        }
        server.open = true;
        return { registration: { open: true, expiresAt: 123 } };
      }
      server.open = false;
      return { registration: { open: false } };
    },
  });

  const oldStart = flow.startPairing();
  await waitFor(() => openCalls === 1);
  const oldStop = flow.stopPairing({ closeGate: true });
  const newStart = flow.startPairing();
  const newResult = await newStart;
  assert.equal(newResult.started, true);
  assert.equal(newResult.phase, 'ready');
  assert.equal(newResult.openedByFlow, true);
  assert.equal(server.open, true);
  const callsWhenNewFlowReady = registrationCalls.length;
  const openTrueCalls = registrationCalls.filter((payload) => payload.open === true).length;
  assert.equal(openTrueCalls, 2);

  releaseOldOpen();
  await oldStop;
  await oldStart;
  await sleep(30);
  assert.equal(server.open, true, 'late old open cleanup must not close the new flow window');
  assert.equal(
    registrationCalls.some((payload, index) => index >= callsWhenNewFlowReady && payload.open === false),
    false,
    'no close request may be issued after the new flow window opened',
  );
  assert.ok(statusCalls.length >= 2);
  await flow.stopPairing({ closeGate: true });
});

test('late open from an old flow is compensated after the newer flow has already finished and closed', async () => {
  const server = { open: false };
  let releaseOldOpen;
  const oldOpenGate = new Promise((resolve) => {
    releaseOldOpen = resolve;
  });
  let openCalls = 0;
  const { flow, registrationCalls } = makeHarness({
    getStatus: () => ({ activeBridges: 0, registration: { open: server.open } }),
    setRegistration: async (payload) => {
      if (payload.open === true) {
        openCalls += 1;
        if (openCalls === 1) {
          await oldOpenGate;
          server.open = true;
          return { registration: { open: true, expiresAt: 123 } };
        }
        server.open = true;
        return { registration: { open: true, expiresAt: 123 } };
      }
      server.open = false;
      return { registration: { open: false } };
    },
  });

  const oldStart = flow.startPairing();
  await waitFor(() => openCalls === 1);
  const oldStop = await flow.stopPairing({ closeGate: true });
  assert.equal(oldStop.closedGate, true);

  const newStart = await flow.startPairing();
  assert.equal(newStart.started, true);
  assert.equal(newStart.phase, 'ready');
  assert.equal(server.open, true);
  const newStop = await flow.stopPairing({ closeGate: true });
  assert.equal(newStop.closedGate, true);
  assert.equal(server.open, false);
  assert.equal(flow.getState().openedByFlow, false);
  const callsBeforeLateOpen = registrationCalls.length;

  releaseOldOpen();
  const oldResult = await oldStart;
  assert.equal(oldResult.started, false);
  await waitFor(
    () => server.open === false
      && registrationCalls.length > callsBeforeLateOpen
      && flow.getState().gateNeedsClose === false,
  );
  assert.equal(registrationCalls[registrationCalls.length - 1].open, false);
  assert.equal(
    registrationCalls.slice(callsBeforeLateOpen).filter((payload) => payload.open === false).length >= 1,
    true,
    'late old open must trigger a compensating close once no newer active flow holds the window',
  );
  assert.equal(server.open, false);
  assert.equal(flow.getState().gateNeedsClose, false);
});

test('gateNeedsClose survives close failures and retries until the gate is really closed', async () => {
  let closeAttempts = 0;
  let failClose = true;
  const server = { open: false };
  const { flow, registrationCalls } = makeHarness({
    getStatus: (attempt) => ({ activeBridges: 0, registration: { open: attempt > 0 } }),
    setRegistration: (payload) => {
      if (payload.open === false) {
        closeAttempts += 1;
        if (failClose) throw new Error('network down');
        server.open = false;
        return { registration: { open: false } };
      }
      server.open = true;
      return { registration: { open: true, expiresAt: 123 } };
    },
  });

  const started = await flow.startPairing();
  assert.equal(started.phase, 'ready');
  assert.equal(started.gateNeedsClose, true);
  assert.equal(closeAttempts, 0);

  const firstStop = await flow.stopPairing({ closeGate: true });
  assert.equal(firstStop.closedGate, false);
  assert.ok(firstStop.closeError);
  assert.equal(firstStop.state.gateNeedsClose, true);
  assert.equal(flow.getState().gateNeedsClose, true);
  assert.equal(closeAttempts, 1);
  assert.equal(registrationCalls.length, 2);

  const secondStop = await flow.stopPairing({ closeGate: true });
  assert.equal(secondStop.closedGate, false);
  assert.ok(secondStop.closeError);
  assert.equal(secondStop.state.gateNeedsClose, true);
  assert.equal(closeAttempts, 2);

  failClose = false;
  const thirdStop = await flow.stopPairing({ closeGate: true });
  assert.equal(thirdStop.closedGate, true);
  assert.equal(thirdStop.closeError, null);
  assert.equal(thirdStop.state.gateNeedsClose, false);
  assert.equal(flow.getState().gateNeedsClose, false);
  assert.equal(closeAttempts, 3);

  const fourthStop = await flow.stopPairing({ closeGate: true });
  assert.equal(fourthStop.closedGate, false);
  assert.equal(fourthStop.closeError, null);
  assert.equal(closeAttempts, 3, 'a confirmed closed gate must not be closed again');
  assert.equal(registrationCalls.length, 4);
});

test('auto close after server close or connection stops QR refresh and never reopens the gate', async () => {
  let nowMs = 1000000;
  let mode = 'open';
  const autoHarness = makeHarness({
    now: () => nowMs,
    getStatus: (attempt) => {
      if (attempt === 0) return { activeBridges: 0, registration: { open: false } };
      if (mode === 'auto-closed') return { activeBridges: 0, registration: { open: false } };
      return { activeBridges: 0, registration: { open: true } };
    },
    getPairCode: (call) => ({ code: `AUTO-${call}`, expires_in: 1 }),
    countdownIntervalMs: 5,
    autoRefreshOnExpiry: true,
  });
  const autoStarted = await autoHarness.flow.startPairing();
  assert.equal(autoStarted.code, 'AUTO-1');
  mode = 'auto-closed';
  await waitFor(() => autoHarness.flow.getState().autoClosed === true);
  const autoCloseCalls = autoHarness.registrationCalls.length;
  const autoCodeCalls = autoHarness.counts.code;
  nowMs += 15000;
  await sleep(60);
  assert.equal(autoHarness.flow.getState().openedByFlow, false);
  assert.equal(autoHarness.flow.getState().code, 'AUTO-1');
  assert.equal(autoHarness.counts.code, autoCodeCalls, 'auto-closed flow must not auto refresh the QR');
  assert.equal(autoHarness.registrationCalls.length, autoCloseCalls, 'auto-closed flow must not reopen the gate');
  assert.equal(autoHarness.registrationCalls.some((payload) => payload.open === false), false);

  let nowMs2 = 2000000;
  let bridges = 0;
  const connectedHarness = makeHarness({
    now: () => nowMs2,
    getStatus: (attempt) => {
      if (attempt === 0) return { activeBridges: 0, registration: { open: false } };
      if (bridges > 0) return { activeBridges: bridges, registration: { open: true } };
      return { activeBridges: 0, registration: { open: true } };
    },
    getPairCode: (call) => ({ code: `CONN-${call}`, expires_in: 1 }),
    countdownIntervalMs: 5,
    autoRefreshOnExpiry: true,
  });
  const connectedStarted = await connectedHarness.flow.startPairing();
  assert.equal(connectedStarted.code, 'CONN-1');
  bridges = 2;
  await waitFor(() => connectedHarness.flow.getState().connected === true);
  const connectedCodeCalls = connectedHarness.counts.code;
  const connectedOpenCalls = connectedHarness.registrationCalls.filter((payload) => payload.open === true).length;
  nowMs2 += 15000;
  await sleep(60);
  const connectedState = connectedHarness.flow.getState();
  assert.equal(connectedState.openedByFlow, false);
  assert.equal(connectedState.connected, true);
  assert.equal(connectedState.gateNeedsClose, false);
  assert.equal(connectedState.code, 'CONN-1');
  assert.equal(connectedHarness.counts.code, connectedCodeCalls, 'connected flow must not auto refresh the QR');
  assert.equal(
    connectedHarness.registrationCalls.filter((payload) => payload.open === true).length,
    connectedOpenCalls,
    'connected flow must not reopen the gate',
  );
  assert.deepEqual(connectedHarness.registrationCalls, [
    { open: true, durationMinutes: 2, maxRegistrations: 1 },
    { open: false },
  ]);
});

test('concurrent stopPairing calls reuse the same stop promise and wait for its real result', async () => {
  let releaseFailure;
  const failureGate = new Promise((resolve) => {
    releaseFailure = resolve;
  });
  let closeAttempts = 0;
  const failing = makeHarness({
    getStatus: (attempt) => ({ activeBridges: 0, registration: { open: attempt > 0 } }),
    setRegistration: async (payload) => {
      if (payload.open === false) {
        closeAttempts += 1;
        await failureGate;
        throw new Error('network down');
      }
      return { registration: { open: true, expiresAt: 123 } };
    },
  });
  await failing.flow.startPairing();
  const firstStop = failing.flow.stopPairing({ closeGate: true });
  const secondStop = failing.flow.stopPairing({ closeGate: true });
  assert.equal(firstStop, secondStop);
  let secondSettled = false;
  secondStop.then(() => {
    secondSettled = true;
  });
  await sleep(15);
  assert.equal(secondSettled, false, 'second stop must wait for the in-flight stop');
  releaseFailure();
  const [failureFirst, failureSecond] = await Promise.all([firstStop, secondStop]);
  assert.equal(failureFirst, failureSecond);
  assert.equal(failureFirst.closedGate, false);
  assert.ok(failureFirst.closeError);
  assert.equal(failureSecond.closedGate, false);
  assert.ok(failureSecond.closeError);
  assert.equal(closeAttempts, 1);

  let releaseSuccess;
  const successGate = new Promise((resolve) => {
    releaseSuccess = resolve;
  });
  const succeeding = makeHarness({
    getStatus: (attempt) => ({ activeBridges: 0, registration: { open: attempt > 0 } }),
    setRegistration: async (payload) => {
      if (payload.open === false) {
        await successGate;
        return { registration: { open: false } };
      }
      return { registration: { open: true, expiresAt: 123 } };
    },
  });
  await succeeding.flow.startPairing();
  const successFirst = succeeding.flow.stopPairing({ closeGate: true });
  const successSecond = succeeding.flow.stopPairing({ closeGate: true });
  assert.equal(successFirst, successSecond);
  let successSettled = false;
  successSecond.then(() => {
    successSettled = true;
  });
  await sleep(15);
  assert.equal(successSettled, false);
  releaseSuccess();
  const [okFirst, okSecond] = await Promise.all([successFirst, successSecond]);
  assert.equal(okFirst, okSecond);
  assert.equal(okFirst.closedGate, true);
  assert.equal(okSecond.closedGate, true);
  assert.equal(okFirst.closeError, null);
});
