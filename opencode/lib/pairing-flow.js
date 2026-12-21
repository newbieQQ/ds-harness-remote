'use strict';

function extractHttpsOrigin(urls) {
  if (!Array.isArray(urls)) return null;
  for (const url of urls) {
    if (typeof url !== 'string') continue;
    const match = /^https:\/\/([^/?#]+)/i.exec(url);
    if (!match) continue;
    if (match[1].includes('@')) continue;
    return `https://${match[1]}`;
  }
  return null;
}

function toCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function normalizePid(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function normalizePairCode(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.code !== 'string' || !raw.code) return null;
  const expiresSource = typeof raw.expires_in === 'number'
    ? raw.expires_in
    : typeof raw.expiresIn === 'number'
      ? raw.expiresIn
      : typeof raw.expires === 'number'
        ? raw.expires
        : 300;
  const expiresIn = Number.isFinite(expiresSource) && expiresSource > 0 ? Math.floor(expiresSource) : 300;
  return { code: raw.code, expiresIn };
}

function emptyState(overrides = {}) {
  return {
    phase: 'idle',
    runId: 0,
    message: '未开启',
    error: null,
    openedByFlow: false,
    gateOpen: false,
    gateNeedsClose: false,
    baselineBridges: 0,
    registration: null,
    registrationOpen: false,
    serverStatus: null,
    tunnelUrl: null,
    qrPayload: null,
    code: null,
    connectUrl: null,
    expiresAt: null,
    expiresIn: 0,
    loadedAt: null,
    remainingSeconds: 0,
    autoClosed: false,
    connected: false,
    busy: false,
    refreshing: false,
    ...overrides,
  };
}

function createPairingFlow(options = {}) {
  const api = options.api;
  if (!api || typeof api.getOpenTunnelStatus !== 'function' || typeof api.setRegistration !== 'function') {
    throw new TypeError('createPairingFlow requires api.getOpenTunnelStatus and api.setRegistration');
  }
  const getLocalInfo = options.getLocalInfo;
  const getPairCode = options.getPairCode;
  const ensureRemoteEnabled = options.ensureRemoteEnabled;
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const schedule = typeof options.schedule === 'function'
    ? options.schedule
    : (fn, ms) => setTimeout(fn, ms);
  const cancelSchedule = typeof options.cancelSchedule === 'function'
    ? options.cancelSchedule
    : (handle) => {
        if (handle != null) clearTimeout(handle);
      };
  const monitorIntervalMs = typeof options.monitorIntervalMs === 'number' && options.monitorIntervalMs > 0
    ? options.monitorIntervalMs
    : 2000;
  const tunnelPollIntervalMs = typeof options.tunnelPollIntervalMs === 'number' && options.tunnelPollIntervalMs > 0
    ? options.tunnelPollIntervalMs
    : 1000;
  const tunnelWaitRetries = typeof options.tunnelWaitRetries === 'number' && options.tunnelWaitRetries >= 0
    ? options.tunnelWaitRetries
    : 180;
  const staleCodeRetries = typeof options.staleCodeRetries === 'number' && options.staleCodeRetries >= 0
    ? options.staleCodeRetries
    : 3;
  const countdownIntervalMs = typeof options.countdownIntervalMs === 'number' && options.countdownIntervalMs > 0
    ? options.countdownIntervalMs
    : 1000;
  const autoRefreshOnExpiry = options.autoRefreshOnExpiry !== false;

  let state = emptyState();
  let runId = 0;
  let disposed = false;
  let stopPromise = null;
  let monitorTimer = null;
  let countdownTimer = null;
  let monitorInFlight = false;
  let gateGeneration = 0;
  let gateQueue = Promise.resolve();
  let gateNeedsClose = false;
  let flowCancel = null;
  const pendingDelays = new Set();

  class FlowCancelledError extends Error {
    constructor() {
      super('已取消');
      this.name = 'FlowCancelledError';
    }
  }

  function isCurrent(expectedRunId) {
    return !disposed && expectedRunId === runId;
  }

  function ensureRun(expectedRunId) {
    if (!isCurrent(expectedRunId)) throw new FlowCancelledError();
  }

  function currentSnapshot() {
    const remaining = state.expiresAt == null
      ? 0
      : Math.max(0, Math.ceil((state.expiresAt - now()) / 1000));
    state.remainingSeconds = remaining;
    return { ...state, remainingSeconds: remaining };
  }

  function emit() {
    if (disposed || !onChange) return;
    try {
      onChange(currentSnapshot());
    } catch {
      // A listener error must not break the flow.
    }
  }

  function setState(patch) {
    state = { ...state, ...patch };
    const snapshot = currentSnapshot();
    emit();
    return snapshot;
  }

  function safeErrorMessage(error) {
    if (error && error.name === 'FlowCancelledError') return '已取消';
    if (error && error.unauthorized === true) return '登录已过期，请重新登录';
    if (error && typeof error.message === 'string' && error.message.trim()) {
      return error.message.trim().slice(0, 200);
    }
    return '操作失败，请稍后重试';
  }

  function clearMonitor() {
    if (monitorTimer != null) {
      try {
        cancelSchedule(monitorTimer);
      } catch {
        // ignore
      }
    }
    monitorTimer = null;
  }

  function clearCountdown() {
    if (countdownTimer != null) {
      try {
        cancelSchedule(countdownTimer);
      } catch {
        // ignore
      }
    }
    countdownTimer = null;
  }

  function cancelDelays() {
    for (const item of pendingDelays) {
      try {
        cancelSchedule(item.handle);
      } catch {
        // ignore
      }
      item.resolve();
    }
    pendingDelays.clear();
  }

  function clearAllTimers() {
    clearMonitor();
    clearCountdown();
    cancelDelays();
  }

  function waitDelay(ms) {
    return new Promise((resolve) => {
      const item = { handle: null, resolve };
      item.handle = schedule(() => {
        pendingDelays.delete(item);
        resolve();
      }, Math.max(0, ms));
      pendingDelays.add(item);
    });
  }

  function enqueueGateOperation(operation) {
    const result = gateQueue.then(operation, operation);
    gateQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  function createFlowCancelToken() {
    let cancelled = false;
    let resolveCancel;
    const promise = new Promise((resolve) => {
      resolveCancel = resolve;
    });
    return {
      get cancelled() {
        return cancelled;
      },
      promise,
      cancel() {
        if (cancelled) return;
        cancelled = true;
        resolveCancel();
      },
    };
  }

  function setGateNeedsClose(value, shouldEmit = false) {
    const next = value === true;
    const changed = gateNeedsClose !== next || state.gateNeedsClose !== next;
    gateNeedsClose = next;
    if (state.gateNeedsClose !== next) {
      state = { ...state, gateNeedsClose: next };
    }
    if (changed && shouldEmit) emit();
  }

  function requestGateCloseForGeneration(targetGeneration) {
    return enqueueGateOperation(async () => {
      if (gateGeneration !== targetGeneration) {
        return { skipped: true, closed: false, closeError: null };
      }
      try {
        await api.setRegistration({ open: false });
        setGateNeedsClose(false, false);
        return { skipped: false, closed: true, closeError: null };
      } catch (error) {
        setGateNeedsClose(true, false);
        if (error && error.unauthorized === true && typeof options.onUnauthorized === 'function') {
          try {
            options.onUnauthorized(error);
          } catch {
            // ignore
          }
        }
        return { skipped: false, closed: false, closeError: '关闭防蹭窗口失败，请在服务端确认状态' };
      }
    });
  }

  function hasNewerActiveWindowFlow(targetGeneration) {
    return gateGeneration > targetGeneration && state.openedByFlow === true;
  }

  function requestLateGateCloseForGeneration(targetGeneration) {
    return enqueueGateOperation(async () => {
      if (disposed) {
        return { skipped: true, closed: false, closeError: null };
      }
      if (hasNewerActiveWindowFlow(targetGeneration)) {
        return { skipped: true, closed: false, closeError: null };
      }
      try {
        await api.setRegistration({ open: false });
        if (!hasNewerActiveWindowFlow(targetGeneration)) {
          setGateNeedsClose(false, false);
        }
        return { skipped: false, closed: true, closeError: null };
      } catch (error) {
        setGateNeedsClose(true, false);
        if (error && error.unauthorized === true && typeof options.onUnauthorized === 'function') {
          try {
            options.onUnauthorized(error);
          } catch {
            // ignore
          }
        }
        return { skipped: false, closed: false, closeError: '关闭防蹭窗口失败，请在服务端确认状态' };
      }
    });
  }

  async function closeLateOpenedGate(flowGeneration) {
    if (disposed) return null;
    if (hasNewerActiveWindowFlow(flowGeneration)) return null;
    setGateNeedsClose(true, false);
    const outcome = await requestLateGateCloseForGeneration(flowGeneration);
    emit();
    return outcome.closeError || null;
  }

  async function safeGetLocalInfo() {
    if (typeof getLocalInfo !== 'function') return null;
    try {
      const info = await getLocalInfo();
      if (!info || typeof info !== 'object') return null;
      return info;
    } catch {
      return null;
    }
  }

  async function fetchCodeWithStaleCheck(expectedRunId, expectedTunnelUrl) {
    let lastError = null;
    for (let attempt = 0; attempt <= staleCodeRetries; attempt += 1) {
      ensureRun(expectedRunId);
      const before = await safeGetLocalInfo();
      ensureRun(expectedRunId);
      if (!before) throw new Error('无法读取本机 OpenCode 服务信息，请确认本机服务正在运行');
      const pidBefore = normalizePid(before.pid);
      const tunnelBefore = extractHttpsOrigin(before.urls);
      if (!tunnelBefore) throw new Error('本机 OpenCode 尚未提供公网隧道地址');
      if (typeof getPairCode !== 'function') throw new Error('无法获取配对码');
      const rawCode = await getPairCode();
      ensureRun(expectedRunId);
      const normalized = normalizePairCode(rawCode);
      if (!normalized) throw new Error('无法获取配对码，请稍后重试');
      const after = await safeGetLocalInfo();
      ensureRun(expectedRunId);
      if (!after) throw new Error('无法读取本机 OpenCode 服务信息，请确认本机服务正在运行');
      const pidAfter = normalizePid(after.pid);
      const tunnelAfter = extractHttpsOrigin(after.urls);
      const pidChanged = pidBefore !== null && pidAfter !== null && pidBefore !== pidAfter;
      const tunnelChanged = !tunnelAfter
        || tunnelBefore !== tunnelAfter
        || tunnelBefore !== expectedTunnelUrl
        || tunnelAfter !== expectedTunnelUrl;
      if (!pidChanged && !tunnelChanged) {
        const expiresIn = normalized.expiresIn;
        const loadedAt = now();
        const base = expectedTunnelUrl.replace(/\/+$/, '');
        return {
          code: normalized.code,
          expiresIn,
          expiresAt: loadedAt + expiresIn * 1000,
          loadedAt,
          connectUrl: `${base}/auth/connect/${normalized.code}`,
          qrPayload: JSON.stringify({ code: normalized.code, urls: [base] }),
          tunnelUrl: base,
        };
      }
      lastError = new Error('本机服务或隧道地址在取码期间发生变化，请重试');
      if (attempt < staleCodeRetries) {
        await waitDelay(tunnelPollIntervalMs);
        ensureRun(expectedRunId);
      }
    }
    throw lastError || new Error('无法获取配对码，请稍后重试');
  }

  function startCountdown(expectedRunId) {
    clearCountdown();
    if (state.expiresAt == null) return;
    const scheduleNext = () => {
      if (!isCurrent(expectedRunId) || state.expiresAt == null) return;
      countdownTimer = schedule(() => {
        countdownTimer = null;
        if (!isCurrent(expectedRunId) || state.expiresAt == null) return;
        const remaining = Math.max(0, Math.ceil((state.expiresAt - now()) / 1000));
        state.remainingSeconds = remaining;
        emit();
        if (remaining <= 0) {
          if (autoRefreshOnExpiry && state.phase === 'ready' && state.openedByFlow && !state.refreshing && !state.busy) {
            void refreshCode();
          }
          return;
        }
        scheduleNext();
      }, countdownIntervalMs);
    };
    scheduleNext();
  }

  function startMonitor(expectedRunId, flowGeneration) {
    clearMonitor();
    if (!state.openedByFlow) return;
    const scheduleNext = () => {
      if (!isCurrent(expectedRunId) || !state.openedByFlow) return;
      monitorTimer = schedule(() => {
        monitorTimer = null;
        void tick();
      }, monitorIntervalMs);
    };
    const tick = async () => {
      if (!isCurrent(expectedRunId) || !state.openedByFlow) return;
      if (monitorInFlight) {
        scheduleNext();
        return;
      }
      monitorInFlight = true;
      let status = null;
      let requestFailed = false;
      try {
        status = await api.getOpenTunnelStatus();
      } catch (error) {
        requestFailed = true;
        if (isCurrent(expectedRunId) && error && error.unauthorized === true && typeof options.onUnauthorized === 'function') {
          try {
            options.onUnauthorized(error);
          } catch {
            // ignore
          }
        }
      } finally {
        monitorInFlight = false;
      }
      if (!isCurrent(expectedRunId)) return;
      if (requestFailed) {
        if (state.openedByFlow) scheduleNext();
        return;
      }
      const statusObject = status && typeof status === 'object' ? status : {};
      const registration = statusObject.registration && typeof statusObject.registration === 'object'
        ? statusObject.registration
        : null;
      const registrationOpen = registration ? registration.open === true : false;
      const activeBridges = toCount(statusObject.activeBridges);
      if (registration && registration.open === false && state.openedByFlow) {
        setGateNeedsClose(false, false);
        clearCountdown();
        setState({
          serverStatus: statusObject,
          registration,
          registrationOpen: false,
          openedByFlow: false,
          gateOpen: false,
          gateNeedsClose: false,
          autoClosed: true,
          connected: false,
          message: '防蹭已自动关闭',
        });
        clearMonitor();
        return;
      }
      if (state.openedByFlow && activeBridges > state.baselineBridges) {
        const closeOutcome = await requestGateCloseForGeneration(flowGeneration);
        if (!isCurrent(expectedRunId)) return;
        if (!closeOutcome.closeError) {
          setGateNeedsClose(false, false);
          clearCountdown();
          setState({
            serverStatus: statusObject,
            registration,
            registrationOpen: false,
            openedByFlow: false,
            gateOpen: false,
            gateNeedsClose: false,
            autoClosed: false,
            connected: true,
            message: '手机已连接，防蹭已自动关闭',
          });
          clearMonitor();
          return;
        }
        setGateNeedsClose(true, false);
        setState({
          serverStatus: statusObject,
          registration,
          registrationOpen,
          gateNeedsClose: true,
          connected: true,
          message: '手机已连接，但关闭防蹭失败，请点击「立即关闭防蹭」重试',
        });
        scheduleNext();
        return;
      }
      setState({
        serverStatus: statusObject,
        registration,
        registrationOpen,
      });
      scheduleNext();
    };
    monitorTimer = schedule(() => {
      monitorTimer = null;
      void tick();
    }, monitorIntervalMs);
  }

  async function closeGateQuietly(flowGeneration) {
    if (!state.openedByFlow && !gateNeedsClose) return null;
    state = { ...state, openedByFlow: false, gateOpen: false };
    const outcome = await requestGateCloseForGeneration(flowGeneration);
    return outcome.closeError || null;
  }

  async function startPairing() {
    if (disposed) return { ...currentSnapshot(), started: false };
    if (state.busy || (state.phase === 'ready' && state.openedByFlow)) {
      return { ...currentSnapshot(), started: false };
    }
    clearAllTimers();
    runId += 1;
    const expectedRunId = runId;
    monitorInFlight = false;
    if (flowCancel) flowCancel.cancel();
    const flowGeneration = ++gateGeneration;
    const cancelToken = createFlowCancelToken();
    flowCancel = cancelToken;
    state = emptyState({
      runId,
      busy: true,
      phase: 'starting',
      message: '正在检查防蹭状态…',
      gateNeedsClose,
    });
    emit();

    try {
      let baselineStatus = null;
      try {
        baselineStatus = await api.getOpenTunnelStatus();
      } catch (error) {
        throw error;
      }
      ensureRun(expectedRunId);
      const baselineBridges = toCount(baselineStatus && baselineStatus.activeBridges);
      const initialRegistration = baselineStatus && baselineStatus.registration && typeof baselineStatus.registration === 'object'
        ? baselineStatus.registration
        : null;
      setState({
        baselineBridges,
        serverStatus: baselineStatus && typeof baselineStatus === 'object' ? baselineStatus : null,
        registration: initialRegistration,
        registrationOpen: initialRegistration ? initialRegistration.open === true : false,
        phase: 'opening',
        message: '正在开启防蹭窗口…',
      });

      state.openedByFlow = true;
      state.gateOpen = true;
      const queuedOpen = enqueueGateOperation(async () => {
        if (cancelToken.cancelled || gateGeneration !== flowGeneration) {
          return { cancelled: true, skipped: true };
        }
        setGateNeedsClose(true, false);
        const settled = Promise.resolve()
          .then(() => api.setRegistration({
            open: true,
            durationMinutes: 2,
            maxRegistrations: 1,
          }))
          .then(
            (value) => ({ ok: true, value }),
            (error) => ({ ok: false, error }),
          );
        const first = await Promise.race([
          settled,
          cancelToken.promise.then(() => ({ cancelled: true })),
        ]);
        if (first && first.cancelled) {
          void settled.then((outcome) => {
            if (!outcome.ok) return;
            void closeLateOpenedGate(flowGeneration);
          });
          return { cancelled: true, late: true };
        }
        return first;
      });
      const openOutcome = await queuedOpen;
      if (!openOutcome || openOutcome.cancelled) {
        return { ...currentSnapshot(), started: false };
      }
      if (openOutcome.ok !== true) {
        throw openOutcome.error;
      }
      if (!isCurrent(expectedRunId)) {
        await closeLateOpenedGate(flowGeneration);
        return { ...currentSnapshot(), started: false };
      }
      const opened = openOutcome.value;
      const registration = opened && opened.registration && typeof opened.registration === 'object'
        ? opened.registration
        : { open: true };
      setState({
        registration,
        registrationOpen: registration.open !== false,
        message: '防蹭窗口已开启，正在准备隧道与二维码…',
      });

      let info = await safeGetLocalInfo();
      ensureRun(expectedRunId);
      let tunnelUrl = extractHttpsOrigin(info && info.urls);
      if (!tunnelUrl) {
        setState({ phase: 'ensuring-remote', message: '正在开启 OpenCode 远程访问…' });
        ensureRun(expectedRunId);
        if (typeof ensureRemoteEnabled !== 'function') {
          throw new Error('无法开启本机 OpenCode 远程访问');
        }
        await ensureRemoteEnabled();
        ensureRun(expectedRunId);
        setState({ phase: 'waiting-tunnel', message: '正在等待公网隧道地址…' });
        info = await safeGetLocalInfo();
        ensureRun(expectedRunId);
        tunnelUrl = extractHttpsOrigin(info && info.urls);
        let retries = 0;
        while (!tunnelUrl) {
          if (retries >= tunnelWaitRetries) {
            throw new Error('等待公网隧道地址超时，请检查 OpenCode 远程访问配置');
          }
          await waitDelay(tunnelPollIntervalMs);
          ensureRun(expectedRunId);
          info = await safeGetLocalInfo();
          ensureRun(expectedRunId);
          tunnelUrl = extractHttpsOrigin(info && info.urls);
          retries += 1;
        }
      }
      tunnelUrl = tunnelUrl.replace(/\/+$/, '');
      setState({ tunnelUrl, phase: 'fetching-code', message: '正在生成配对码…' });
      const codeResult = await fetchCodeWithStaleCheck(expectedRunId, tunnelUrl);
      ensureRun(expectedRunId);
      setState({
        phase: 'ready',
        busy: false,
        refreshing: false,
        tunnelUrl: codeResult.tunnelUrl,
        code: codeResult.code,
        qrPayload: codeResult.qrPayload,
        connectUrl: codeResult.connectUrl,
        expiresAt: codeResult.expiresAt,
        expiresIn: codeResult.expiresIn,
        loadedAt: codeResult.loadedAt,
        remainingSeconds: codeResult.expiresIn,
        error: null,
        message: state.openedByFlow ? '防蹭窗口已开启，请扫码配对' : '配对码已生成，请扫码配对',
      });
      startMonitor(expectedRunId, flowGeneration);
      startCountdown(expectedRunId);
      return { ...currentSnapshot(), started: true };
    } catch (error) {
      if (!isCurrent(expectedRunId)) {
        return { ...currentSnapshot(), started: false };
      }
      if (error && error.unauthorized === true && typeof options.onUnauthorized === 'function') {
        try {
          options.onUnauthorized(error);
        } catch {
          // ignore
        }
      }
      const closeError = await closeGateQuietly(flowGeneration);
      if (!isCurrent(expectedRunId)) {
        return { ...currentSnapshot(), started: false };
      }
      clearAllTimers();
      const reason = safeErrorMessage(error);
      const errorMessage = closeError ? `${reason}；${closeError}` : reason;
      setState({
        phase: 'error',
        busy: false,
        refreshing: false,
        openedByFlow: false,
        gateOpen: false,
        gateNeedsClose,
        code: null,
        qrPayload: null,
        connectUrl: null,
        expiresAt: null,
        expiresIn: 0,
        loadedAt: null,
        remainingSeconds: 0,
        error: errorMessage,
        message: closeError ? '启动失败，防蹭窗口可能仍开启，请手动确认' : '启动失败，防蹭窗口已关闭',
      });
      return { ...currentSnapshot(), started: false };
    }
  }

  async function refreshCode() {
    if (disposed) return { ...currentSnapshot(), refreshed: false };
    const expectedRunId = runId;
    if (state.busy || state.phase !== 'ready' || !state.tunnelUrl || state.refreshing) {
      return { ...currentSnapshot(), refreshed: false };
    }
    setState({ refreshing: true, error: null, message: '正在刷新二维码…' });
    try {
      const result = await fetchCodeWithStaleCheck(expectedRunId, state.tunnelUrl);
      if (!isCurrent(expectedRunId)) return { ...currentSnapshot(), refreshed: false };
      setState({
        code: result.code,
        qrPayload: result.qrPayload,
        connectUrl: result.connectUrl,
        expiresAt: result.expiresAt,
        expiresIn: result.expiresIn,
        loadedAt: result.loadedAt,
        remainingSeconds: result.expiresIn,
        refreshing: false,
        error: null,
        message: state.openedByFlow ? '二维码已刷新，请扫码配对' : state.message,
      });
      startCountdown(expectedRunId);
      return { ...currentSnapshot(), refreshed: true };
    } catch (error) {
      if (!isCurrent(expectedRunId)) return { ...currentSnapshot(), refreshed: false };
      if (error && error.unauthorized === true && typeof options.onUnauthorized === 'function') {
        try {
          options.onUnauthorized(error);
        } catch {
          // ignore
        }
      }
      setState({
        refreshing: false,
        error: safeErrorMessage(error),
        message: '刷新二维码失败，请稍后重试',
      });
      return { ...currentSnapshot(), refreshed: false };
    }
  }

  async function performStop(closeGate) {
    runId += 1;
    const expectedRunId = runId;
    clearAllTimers();
    monitorInFlight = false;
    if (flowCancel) {
      flowCancel.cancel();
      flowCancel = null;
    }
    const hadOpened = state.openedByFlow === true;
    const shouldClose = closeGate === true && (hadOpened || gateNeedsClose === true);
    const targetGeneration = gateGeneration;
    state = emptyState({
      runId,
      phase: 'idle',
      busy: false,
      message: closeGate === false
        ? '已停止扫码（防蹭窗口未关闭）'
        : shouldClose
          ? '正在关闭防蹭窗口…'
          : '未开启',
      error: null,
      gateNeedsClose,
    });
    emit();
    let closeError = null;
    let closedGate = false;
    if (shouldClose) {
      const outcome = await requestGateCloseForGeneration(targetGeneration);
      closeError = outcome.closeError || null;
      closedGate = outcome.closed === true;
    }
    if (expectedRunId === runId) {
      state = emptyState({
        runId,
        phase: 'idle',
        message: closeError
          ? closeError
          : closeGate === false
            ? '已停止扫码（防蹭窗口未关闭）'
            : gateNeedsClose
              ? '关闭防蹭窗口失败，请在服务端确认状态'
              : '未开启',
        error: closeError,
        gateNeedsClose,
      });
      emit();
    }
    return { closedGate, closeError, state: currentSnapshot() };
  }

  function stopPairing({ closeGate = true } = {}) {
    if (disposed) {
      return Promise.resolve({ closedGate: false, closeError: null, state: currentSnapshot() });
    }
    if (stopPromise) return stopPromise;
    const promise = (async () => {
      try {
        return await performStop(closeGate);
      } finally {
        if (stopPromise === promise) stopPromise = null;
      }
    })();
    stopPromise = promise;
    return promise;
  }

  return {
    startPairing,
    refreshCode,
    stopPairing,
    getState: currentSnapshot,
    hasOpenGate: () => state.openedByFlow === true,
  };
}

module.exports = {
  createPairingFlow,
  extractHttpsOrigin,
};
