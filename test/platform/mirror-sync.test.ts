import test from 'node:test'
import assert from 'node:assert/strict'
import { ENDPOINT, UPSTREAM, cacheBust, describeUnknown, main, parseArgs, probeVersion, syncUrl, versionUrl } from '../../scripts/mirror-sync.ts'
import type { MirrorFetch, MirrorFetchResponse } from '../../scripts/mirror-sync.ts'

const NAME = '@wjj865-code/dsh-orchestrator'
const ARGS = ['--package', NAME, '--version', '0.34.0']
interface FetchCall { url: string; init: { method?: string; headers?: Record<string, string> } | undefined }
const statusResponse = (status: number, body = ''): MirrorFetchResponse => ({ ok: status >= 200 && status < 300, status, text: async () => body, json: async () => ({}) })

/** 记录 fetch 调用：镜像与上游各按顺序回状态码（用完重复最后一个），PUT 恒成功。 */
function routedFetch(mirrorSequence: number[], upstreamSequence: number[] = [200]): { impl: MirrorFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  let mirrorHits = 0
  let upstreamHits = 0
  const impl: MirrorFetch = async (url, init) => {
    calls.push({ url, init })
    if (init?.method === 'PUT') return statusResponse(200, '{}')
    const upstream = url.startsWith(UPSTREAM)
    const sequence = upstream ? upstreamSequence : mirrorSequence
    return statusResponse(sequence[Math.min(upstream ? upstreamHits++ : mirrorHits++, sequence.length - 1)])
  }
  return { impl, calls }
}

/** 拦 console.log / console.error 收集 main() 的输出，跑完立刻还原。 */
async function captureConsole<T>(run: () => Promise<T>): Promise<{ result: T; logs: string[]; errors: string[] }> {
  const logs: string[] = []
  const errors: string[] = []
  const [originalLog, originalError] = [console.log, console.error]
  console.log = (...args: unknown[]) => logs.push(args.join(' '))
  console.error = (...args: unknown[]) => errors.push(args.join(' '))
  try { return { result: await run(), logs, errors } } finally { console.log = originalLog; console.error = originalError }
}

/** 跑一次 main：假时钟下 sleep 只推进时间；waiting:false 用「一等待就抛」证明没等。 */
const run = async (mirrorSequence: number[], args: string[], { upstreamSequence, waiting = true }: { upstreamSequence?: number[]; waiting?: boolean } = {}) => {
  let time = 0
  const { impl, calls } = routedFetch(mirrorSequence, upstreamSequence)
  const sleepImpl = waiting ? async (ms: number) => { time += ms } : async () => { throw new Error('不应该等待') }
  const output = await captureConsole(() => main(args, { fetchImpl: impl, sleepImpl, now: () => time }))
  return { ...output, calls, text: output.logs.join('\n'), errText: output.errors.join('\n') }
}
const putCount = (calls: FetchCall[]): number => calls.filter(call => call.init?.method === 'PUT').length

test('镜像 URL：scoped 名称与版本编码正确，支持端点覆盖与已有查询串', () => {
  assert.deepEqual([syncUrl(NAME), syncUrl('plain-pkg'), syncUrl(NAME, 'https://example.test')], ['https://registry.npmmirror.com/-/package/%40wjj865-code%2Fdsh-orchestrator/syncs', 'https://registry.npmmirror.com/-/package/plain-pkg/syncs', 'https://example.test/-/package/%40wjj865-code%2Fdsh-orchestrator/syncs'])
  assert.deepEqual([versionUrl(NAME, '0.34.0'), versionUrl(NAME, '0.34.0', UPSTREAM), versionUrl('plain-pkg', '1.2.3'), versionUrl(NAME, '1.0.0-rc.1+build.2')], ['https://registry.npmmirror.com/@wjj865-code%2Fdsh-orchestrator/0.34.0', 'https://registry.npmjs.org/@wjj865-code%2Fdsh-orchestrator/0.34.0', 'https://registry.npmmirror.com/plain-pkg/1.2.3', 'https://registry.npmmirror.com/@wjj865-code%2Fdsh-orchestrator/1.0.0-rc.1%2Bbuild.2'])
  assert.deepEqual([cacheBust(`${ENDPOINT}/plain-pkg`, 1700000000000), cacheBust(`${ENDPOINT}/plain-pkg?x=1`, 42)], ['https://registry.npmmirror.com/plain-pkg?t=1700000000000', 'https://registry.npmmirror.com/plain-pkg?x=1&t=42'])
})

test('probeVersion：200 → ready 带缓存穿透与 no-cache；404 → absent；503/429/网络错 ∈ unknown', async () => {
  const readyFetch = routedFetch([200])
  const ready = await probeVersion(NAME, '0.34.0', { now: 1700000000000, fetchImpl: readyFetch.impl })
  assert.deepEqual([ready.state, ready.status], ['ready', 200])
  assert.deepEqual(readyFetch.calls.map(call => [call.url, call.init?.headers?.['cache-control'], call.init?.headers?.pragma]), [['https://registry.npmmirror.com/@wjj865-code%2Fdsh-orchestrator/0.34.0?t=1700000000000', 'no-cache', 'no-cache']])
  const probe = (response: number | Error) => probeVersion(NAME, '0.34.0', { fetchImpl: async () => { if (response instanceof Error) throw response; return statusResponse(response) } })
  const [missing, unavailable, throttled, offline] = await Promise.all([probe(404), probe(503), probe(429), probe(new Error('boom'))])
  assert.deepEqual([missing.state, missing.status, missing.reason, unavailable.state, unavailable.status, throttled.state, throttled.status, offline.state, offline.status], ['absent', 404, undefined, 'unknown', 503, 'unknown', 429, 'unknown', undefined])
  assert.match(unavailable.reason ?? '', /HTTP 503/)
  assert.match(unavailable.hint ?? '', /\?t=\d+/)
  assert.deepEqual([describeUnknown(unavailable), describeUnknown(throttled), describeUnknown(offline), offline.reason], ['HTTP 503', 'HTTP 429', '请求失败：boom', '请求失败：boom'])
})

test('parseArgs：默认触发并等待，全部 flag 生效，非法数值与未知参数给出可读错误', () => {
  const defaults = parseArgs([])
  assert.deepEqual([defaults.check, defaults.wait, defaults.timeout, defaults.interval, defaults.retrigger, defaults.version, defaults.packageName], [false, true, 180, 10, 60, undefined, undefined])
  const all = parseArgs(['--check', '--timeout', '600', '--interval', '5', '--retrigger', '30', '--version', '1.2.3', '--package', 'x'])
  assert.deepEqual([all.check, all.wait, all.timeout, all.interval, all.retrigger, all.version, all.packageName, all.help], [true, true, 600, 5, 30, '1.2.3', 'x', false])
  assert.deepEqual([parseArgs(['--no-wait']).wait, parseArgs(['--help']).help], [false, true])
  for (const [bad, message] of [[['--timeout', 'abc'], /--timeout/], [['--timeout', '0'], /--timeout/], [['--interval', '-1'], /--interval/], [['--retrigger', '0'], /--retrigger/], [['--wat'], /未知参数：--wat/]] as const) assert.throws(() => parseArgs([...bad]), message)
})

type CliRun = Awaited<ReturnType<typeof run>>
interface CliRow { label: string; mirror: number[]; args?: string[]; upstream?: number[]; waiting?: boolean; code: number; puts: number; logs?: RegExp[]; errors?: RegExp[]; only?: (out: CliRun) => void }

const cliRows: CliRow[] = [
  { label: '轮询 503 → 503 → 200 继续等到就绪并 exit 0', mirror: [404, 503, 503, 200], args: ['--timeout', '30', '--interval', '10'], code: 0, puts: 1, logs: [/第 1 次轮询：HTTP 503（暂时不可用，继续等）/, /第 2 次轮询：HTTP 503（暂时不可用，继续等）/, /镜像已就绪（第 3 次轮询/], only: out => assert.equal(out.text.match(/暂时不可用，继续等/g)?.length, 2) },
  { label: '上游 npm 未就绪先等，就绪后才 PUT', mirror: [404, 200], upstream: [404, 200], args: ['--timeout', '30', '--interval', '10'], code: 0, puts: 1, logs: [/上游 npm 还没出现（第 1 次探测：版本端点回 404），继续等/, /上游 npm 已有 0\.34\.0（第 2 次探测）/], only: out => { const firstPut = out.calls.findIndex(call => call.init?.method === 'PUT'); assert.ok(out.calls.findIndex((call, index) => index > 0 && index < firstPut && call.url.startsWith(UPSTREAM)) > 0, 'PUT 之前必须已经打到上游版本端点') } },
  { label: '同步空跑按间隔重新触发直到版本出现', mirror: [404, 404, 404, 200], args: ['--timeout', '50', '--interval', '10', '--retrigger', '20'], code: 0, puts: 2, logs: [/仍未出现，已重新触发同步（第 2 次）/] },
  { label: '上游 npm 等到超时仍没有版本：exit 1 且不 PUT', mirror: [404], upstream: [503], args: ['--timeout', '20', '--interval', '10'], code: 1, puts: 0, errors: [/等满 20s 上游 npm 仍没有 0\.34\.0/] },
  { label: '--no-wait 上游已就绪：只 PUT 一次并立即返回，不等待', mirror: [404], upstream: [200], args: ['--no-wait'], waiting: false, code: 0, puts: 1 },
  { label: '--no-wait 上游未就绪：exit 1、不 PUT、不等待', mirror: [404], upstream: [404], args: ['--no-wait'], waiting: false, code: 1, puts: 0, errors: [/上游 npm 还没有 0\.34\.0（版本端点回 404）：--no-wait 不等待/] },
  { label: '--check 镜像缺、上游已有时只报告不触发', mirror: [404], upstream: [200], args: ['--check'], waiting: false, code: 1, puts: 0, errors: [/--check 只查询不触发/] },
  { label: '--check 遇 503 报状态未知，不冒充缺版本也不触发', mirror: [503], args: ['--check'], waiting: false, code: 1, puts: 0, errors: [/镜像状态未知（HTTP 503）：稍后用 --check 复查/], only: out => { assert.doesNotMatch(out.errText, /镜像缺|镜像已有/); assert.equal(out.calls.length, 1, '状态未知时不该再去读上游 packument') } },
  { label: '同步模式首次探测遇 503 如实报状态未知，exit 1 且不 PUT', mirror: [503], code: 1, puts: 0, errors: [/镜像状态未知（HTTP 503）：现在判断不了要不要同步/] },
]

for (const row of cliRows) test(`镜像同步 CLI：${row.label}`, async () => {
  const out = await run(row.mirror, [...(row.args ?? []), ...ARGS], { upstreamSequence: row.upstream, waiting: row.waiting ?? true })
  assert.deepEqual({ code: out.result, puts: putCount(out.calls) }, { code: row.code, puts: row.puts })
  for (const pattern of row.logs ?? []) assert.match(out.text, pattern)
  for (const pattern of row.errors ?? []) assert.match(out.errText, pattern)
  row.only?.(out)
})
