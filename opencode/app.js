'use strict';

const plugin = require('@opencode/plugin');

const SERVICE_CONTRACT_ID = 'dsh-remote-manager.service';

module.exports = plugin.defineApp((ctx) => {
  const Process = ctx.GetService('Process');
  const Contracts = ctx.GetService('Contracts');
  let disposed = false;

  async function runRaw(args, timeout) {
    if (disposed) {
      return { ok: false, timedOut: false, code: undefined, error: '插件已卸载' };
    }
    try {
      const output = await Process.RunAsync({ program: 'opencode', args, timeout });
      if (!output || output.ok !== true) {
        const error = output && output.timedOut === true
          ? 'opencode 命令执行超时'
          : 'opencode 命令执行失败';
        return {
          ok: false,
          timedOut: !!(output && output.timedOut === true),
          code: output && Number.isInteger(output.code) ? output.code : undefined,
          error,
          stdout: output && typeof output.stdout === 'string' ? output.stdout : '',
        };
      }
      return {
        ok: true,
        timedOut: false,
        stdout: typeof output.stdout === 'string' ? output.stdout : '',
      };
    } catch {
      return { ok: false, timedOut: false, code: undefined, error: 'opencode 命令执行失败', stdout: '' };
    }
  }

  async function getRemote() {
    const result = await runRaw(['service', 'get', 'remote'], 20);
    if (!result.ok) {
      return { ok: false, enabled: null, timedOut: result.timedOut, code: result.code, error: result.error };
    }
    return { ok: true, enabled: result.stdout.trim() === 'true' };
  }

  async function setRemote(enabled) {
    if (typeof enabled !== 'boolean') {
      return { ok: false, error: 'setRemote 只接受 boolean 参数' };
    }
    const result = await runRaw(['service', 'set', 'remote', enabled ? 'true' : 'false'], 180);
    return result.ok
      ? { ok: true }
      : { ok: false, timedOut: result.timedOut, code: result.code, error: result.error };
  }

  async function startService() {
    const result = await runRaw(['service', 'start'], 60);
    return result.ok
      ? { ok: true }
      : { ok: false, timedOut: result.timedOut, code: result.code, error: result.error };
  }

  const service = Object.freeze({ getRemote, setRemote, startService });
  const contribution = Contracts.Provide(SERVICE_CONTRACT_ID, service);

  ctx.Disposing.Connect(() => {
    disposed = true;
    try {
      if (contribution && typeof contribution.Withdraw === 'function') {
        contribution.Withdraw();
      }
    } catch {
      // ignore withdraw errors during disposal
    }
  });
});
