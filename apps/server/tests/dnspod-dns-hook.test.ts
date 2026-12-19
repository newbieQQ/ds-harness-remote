import { execFile, spawnSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const hook = fileURLToPath(new URL('../opentunnel/dnspod-dns-hook.py', import.meta.url))
const python = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')
const SECRET_ID = 'AKID-test-secret-id-marker'
const SECRET_KEY = 'test-secret-key-marker-should-never-log'
const DOMAIN = 'example.com'

function runHook(args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(python, [hook, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        TENCENTCLOUD_SECRET_ID: SECRET_ID,
        TENCENTCLOUD_SECRET_KEY: SECRET_KEY,
        DNSPOD_DOMAIN: DOMAIN,
        DNSPOD_TTL: '600',
        ...env,
      },
      timeout: 15000,
    }, (error, stdout, stderr) => resolve({
      status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
      stdout: String(stdout),
      stderr: String(stderr),
    }))
  })
}

describe('DNSPod exec hook', () => {
  it('rejects fqdn outside DNSPOD_DOMAIN before any API call', async () => {
    for (const fqdn of ['_acme-challenge.evil.com', '_acme-challenge.notexample.com', 'example.com.evil.com', 'example.com']) {
      const result = await runHook(['create', fqdn, 'token-value'], { DNSPOD_API_ENDPOINT: 'http://127.0.0.1:1' })
      expect(result.status).not.toBe(0)
      expect(result.stderr).not.toContain(SECRET_ID)
      expect(result.stderr).not.toContain(SECRET_KEY)
    }
  })

  it('creates and deletes TXT records idempotently against a mock DNSPod API', async () => {
    const records: Array<{ RecordId: number; Name: string; Type: string; Value: string }> = []
    const calls: Array<{ action: string; body: any; authorization: string }> = []
    let nextId = 1
    let failWithSecret = false
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const action = String(req.headers['x-tc-action'] ?? '')
        calls.push({ action, body, authorization: String(req.headers.authorization ?? '') })
        res.setHeader('content-type', 'application/json')
        if (failWithSecret) {
          res.end(JSON.stringify({ Response: { Error: { Code: 'AuthFailure', Message: `bad ${SECRET_ID} ${SECRET_KEY}` } } }))
          return
        }
        if (action === 'DescribeRecordList') {
          const matches = records.filter(item => item.Name.toLowerCase() === String(body.Subdomain).toLowerCase() && item.Type === 'TXT')
          res.end(JSON.stringify({ Response: { RecordList: matches, RequestId: 'req' } }))
          return
        }
        if (action === 'CreateRecord') {
          records.push({ RecordId: nextId++, Name: body.SubDomain, Type: body.RecordType, Value: body.Value })
          res.end(JSON.stringify({ Response: { RecordId: records.length, RequestId: 'req' } }))
          return
        }
        if (action === 'DeleteRecord') {
          const index = records.findIndex(item => item.RecordId === body.RecordId)
          if (index >= 0) records.splice(index, 1)
          res.end(JSON.stringify({ Response: { RequestId: 'req' } }))
          return
        }
        res.end(JSON.stringify({ Response: { RequestId: 'req' } }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const env = { DNSPOD_API_ENDPOINT: `http://127.0.0.1:${port}` }
    try {
      const fqdn = `_acme-challenge.Tunnel-1.${DOMAIN}.`
      const value = 'challenge-token_123'
      const first = await runHook(['create', fqdn, value], env)
      expect(first.status, first.stderr).toBe(0)
      expect(records).toHaveLength(1)
      const creates = calls.filter(call => call.action === 'CreateRecord').length
      expect(creates).toBe(1)
      expect(calls[0]!.authorization).toMatch(/^TC3-HMAC-SHA256 Credential=.+\/202\d-\d\d-\d\d\/dnspod\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/)
      expect(calls[0]!.authorization).not.toContain(SECRET_KEY)
      expect(first.stdout).not.toContain(SECRET_KEY)
      expect(first.stderr).not.toContain(SECRET_KEY)

      const second = await runHook(['create', fqdn, value], env)
      expect(second.status, second.stderr).toBe(0)
      expect(calls.filter(call => call.action === 'CreateRecord')).toHaveLength(1)
      expect(records).toHaveLength(1)

      const del = await runHook(['delete', fqdn, value], env)
      expect(del.status, del.stderr).toBe(0)
      expect(records).toHaveLength(0)
      const deletes = calls.filter(call => call.action === 'DeleteRecord').length
      expect(deletes).toBe(1)
      const again = await runHook(['delete', fqdn, value], env)
      expect(again.status, again.stderr).toBe(0)
      expect(calls.filter(call => call.action === 'DeleteRecord')).toHaveLength(1)

      failWithSecret = true
      const failed = await runHook(['create', `_acme-challenge.new.${DOMAIN}`, 'another-token'], env)
      expect(failed.status).not.toBe(0)
      expect(failed.stderr).not.toContain(SECRET_ID)
      expect(failed.stderr).not.toContain(SECRET_KEY)
      expect(failed.stderr).toContain('[REDACTED]')
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('treats ResourceNotFound.NoDataOfRecord from DescribeRecordList as an empty record list', async () => {
    const calls: Array<{ action: string; body: any }> = []
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const action = String(req.headers['x-tc-action'] ?? '')
        calls.push({ action, body })
        res.setHeader('content-type', 'application/json')
        if (action === 'DescribeRecordList') {
          res.end(JSON.stringify({
            Response: {
              Error: {
                Code: 'ResourceNotFound.NoDataOfRecord',
                Message: 'no records found',
              },
              RequestId: 'req',
            },
          }))
          return
        }
        if (action === 'CreateRecord') {
          res.end(JSON.stringify({ Response: { RecordId: 1, RequestId: 'req' } }))
          return
        }
        res.end(JSON.stringify({ Response: { RequestId: 'req' } }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const env = { DNSPOD_API_ENDPOINT: `http://127.0.0.1:${port}` }
    try {
      const fqdn = `_acme-challenge.new-sub.${DOMAIN}`
      const value = 'challenge-token_456'
      const created = await runHook(['create', fqdn, value], env)
      expect(created.status, created.stderr).toBe(0)
      expect(created.stdout).not.toContain(SECRET_KEY)
      expect(created.stderr).not.toContain(SECRET_KEY)
      expect(calls.filter(call => call.action === 'DescribeRecordList')).toHaveLength(1)
      expect(calls.filter(call => call.action === 'CreateRecord')).toHaveLength(1)
      expect(calls.find(call => call.action === 'CreateRecord')!.body).toMatchObject({
        Domain: DOMAIN,
        SubDomain: '_acme-challenge.new-sub',
        RecordType: 'TXT',
        Value: value,
      })

      const deleted = await runHook(['delete', fqdn, value], env)
      expect(deleted.status, deleted.stderr).toBe(0)
      expect(calls.filter(call => call.action === 'DescribeRecordList')).toHaveLength(2)
      expect(calls.filter(call => call.action === 'DeleteRecord')).toHaveLength(0)

      const deletedAgain = await runHook(['delete', fqdn, value], env)
      expect(deletedAgain.status, deletedAgain.stderr).toBe(0)
      expect(calls.filter(call => call.action === 'DeleteRecord')).toHaveLength(0)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('uses deterministic TC3-HMAC-SHA256 signing', () => {
    const payload = '{"Domain":"example.com"}'
    const result = spawnSync(python, ['-c', `
import importlib.util, json
spec = importlib.util.spec_from_file_location("hook", ${JSON.stringify(hook)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
payload = json.dumps({"Domain":"example.com"}, ensure_ascii=False, separators=(",", ":")).encode()
print(m.tc3_authorization("AKID", "KEY", "dnspod.tencentcloudapi.com", "DescribeRecordList", payload, 1700000000))
`], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    const date = '2023-11-14'
    const contentType = 'application/json; charset=utf-8'
    const canonicalHeaders = `content-type:${contentType}\nhost:dnspod.tencentcloudapi.com\nx-tc-action:describerecordlist\n`
    const signedHeaders = 'content-type;host;x-tc-action'
    const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${createHash('sha256').update(Buffer.from(payload, 'utf8')).digest('hex')}`
    const scope = `${date}/dnspod/tc3_request`
    const stringToSign = `TC3-HMAC-SHA256\n1700000000\n${scope}\n${createHash('sha256').update(canonicalRequest).digest('hex')}`
    const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest()
    const secretDate = hmac(`TC3KEY`, date)
    const secretService = hmac(secretDate, 'dnspod')
    const secretSigning = hmac(secretService, 'tc3_request')
    const signature = createHmac('sha256', secretSigning).update(stringToSign).digest('hex')
    expect(result.stdout.trim()).toBe(`TC3-HMAC-SHA256 Credential=AKID/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`)
  })
})
