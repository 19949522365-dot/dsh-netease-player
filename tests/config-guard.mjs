// 宿主防线自检（0.6.2）：
//   1) /proxy 只接受站内路径 —— `//host/x` 这种协议相对写法必须 400，不能变成 SSRF；
//   2) /config 会校验并归一 apiBase —— 漏协议头自动补 http://，非法值直接 400；
//   3) 配置里被塞进非法 apiBase 时，/play 不能再抛出「未处理的 rejection」把宿主打挂。
//
// 全程用临时 DSH_HOME，不碰你本机真实的 <DSH_HOME>/netease-player.json。
//
// 用法：node tests/config-guard.mjs [lib/index.js]
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const entry = process.argv[2] || path.join(here, '..', 'lib', 'index.js')

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'np-guard-'))
const SVC = path.join(HOME, 'netease-service')
fs.mkdirSync(path.join(SVC, 'node_modules', 'NeteaseCloudMusicApi'), { recursive: true })
fs.writeFileSync(path.join(SVC, 'server.js'), '// 假的本地服务入口，只为让 findServiceDir 认得\n')
process.env.DSH_HOME = HOME

const unhandled = []
process.on('unhandledRejection', (err) => {
  unhandled.push(String((err && err.message) || err))
})

const STORE = path.join(HOME, 'netease-player.json')
const writeStore = (patch) => {
  const base = {
    cookie: '',
    apiBase: 'http://127.0.0.1:3999',
    serviceDir: SVC,
    level: 'standard',
    nickname: '',
    userId: 0,
    realIP: '',
  }
  fs.writeFileSync(STORE, JSON.stringify({ ...base, ...patch }, null, 2))
}
// 启动时没有 cookie：autoStartService 会直接返回，不留「失败冷却」也不留 in-flight，
// 这样后面 /play 那次拉起才是真的第一次（复现路径要的就是它）。
writeStore({ cookie: '' })

const mod = await import(pathToFileURL(entry).href)
let handler = null
const ctx = { webServer: { register(route) { handler = route.handler; return () => {} } } }
mod.apply(ctx)
if (typeof handler !== 'function') {
  console.error('FAIL: apply() 没有注册路由')
  process.exit(1)
}

const server = http.createServer((req, res) => handler(req, res))
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}/api/netease-player`

let failed = 0
const check = (name, cond, detail) => {
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${detail === undefined ? '' : '  ' + detail}`)
  if (!cond) failed += 1
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function call(method, p, body) {
  const r = await fetch(base + p, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: r.status, json, text: text.slice(0, 200) }
}

try {
  // ---- 1. /proxy 的路径白名单 ----
  const ssrf = await call('GET', '/proxy?path=' + encodeURIComponent('//example.com/'))
  check('/proxy 拒绝 //example.com（SSRF）', ssrf.status === 400, `status=${ssrf.status}`)

  const ssrfLocal = await call('GET', '/proxy?path=' + encodeURIComponent('//127.0.0.1:1/x'))
  check('/proxy 拒绝 //127.0.0.1（内网探测）', ssrfLocal.status === 400, `status=${ssrfLocal.status}`)

  const noSlash = await call('GET', '/proxy?path=' + encodeURIComponent('login/qr/key'))
  check('/proxy 拒绝不带 / 的 path', noSlash.status === 400, `status=${noSlash.status}`)

  // 正常的站内路径还得能用（顺带验证「没有本地服务时扫码链路仍然活着」）
  const qrKey = await call('GET', '/proxy?path=' + encodeURIComponent('/login/qr/key'))
  const unikey = qrKey.json && qrKey.json.data && qrKey.json.data.unikey
  check('/proxy 放行站内路径 /login/qr/key（真去网易云拿 key）', qrKey.status === 200 && typeof unikey === 'string' && unikey !== '', unikey ? 'unikey=' + String(unikey).slice(0, 10) + '…' : qrKey.text)

  if (typeof unikey === 'string' && unikey !== '') {
    const qrImg = await call('GET', '/proxy?path=' + encodeURIComponent('/login/qr/create') + '&key=' + encodeURIComponent(unikey))
    const qrpath = qrImg.json && qrImg.json.data && qrImg.json.data.qrpath
    const qrsize = qrImg.json && qrImg.json.data && qrImg.json.data.qrsize
    check('二维码能生成（内联 SVG path）', qrImg.status === 200 && typeof qrpath === 'string' && qrpath.length > 200, qrpath ? `path=${qrpath.length} 字符 size=${qrsize}` : qrImg.text)
    const qrCheck = await call('GET', '/proxy?path=' + encodeURIComponent('/login/qr/check') + '&key=' + encodeURIComponent(unikey))
    check('轮询扫码状态有回应（等待扫码 = 801）', qrCheck.status === 200 && Number(qrCheck.json && qrCheck.json.code) === 801, qrCheck.json ? `code=${qrCheck.json.code} HTTP=${qrCheck.json.status}` : qrCheck.text)
  }

  // ---- 2. 配置里被塞进非法 apiBase（旧版本写过 / 手改过）时 /play 不能炸 ----
  writeStore({ cookie: 'MUSIC_U=fake-for-test', apiBase: 'abc' })
  await sleep(1600) // 越过 readStore 的 1 秒缓存
  const st1 = await call('GET', '/state')
  check('state 读到了那条非法 apiBase', st1.json && st1.json.apiBase === 'abc', String(st1.json && st1.json.apiBase))

  unhandled.length = 0
  const play = await call('GET', '/play?id=123')
  await sleep(1200)
  check('/play 在这种情况下仍有正常响应', play.status >= 400 && play.status < 600, `status=${play.status}`)
  check('/play 没有留下未处理的 promise rejection', unhandled.length === 0, JSON.stringify(unhandled.slice(0, 2)))
  const st2 = await call('GET', '/state')
  check('进程还活着（/state 仍应答）', st2.status === 200)

  // ---- 3. /config 校验 + 归一 ----
  const fixed = await call('POST', '/config', { apiBase: '127.0.0.1:3020' })
  check('/config 给漏协议头的地址补上 http://', fixed.status === 200 && fixed.json && fixed.json.apiBase === 'http://127.0.0.1:3020', String(fixed.json && fixed.json.apiBase))

  const badScheme = await call('POST', '/config', { apiBase: 'ftp://example.com' })
  check('/config 拒绝非 http(s) 的地址', badScheme.status === 400, `status=${badScheme.status} ${badScheme.text}`)

  const badEmpty = await call('POST', '/config', { apiBase: 'http://' })
  check('/config 拒绝 http:// 这种空主机', badEmpty.status === 400, `status=${badEmpty.status}`)

  const st3 = await call('GET', '/state')
  check('被拒绝的配置没有写进去', st3.json && st3.json.apiBase === 'http://127.0.0.1:3020', String(st3.json && st3.json.apiBase))

  const badLevel = await call('POST', '/config', { level: '随便写的音质' })
  const st4 = await call('GET', '/state')
  check('未知音质档位不会写进配置', st4.json && st4.json.level === 'standard', String(st4.json && st4.json.level))
} finally {
  server.close()
  try {
    fs.rmSync(HOME, { recursive: true, force: true })
  } catch {}
}

console.log(`\n结果：${failed === 0 ? '全部通过' : failed + ' 项失败'}`)
process.exit(failed === 0 ? 0 : 1)
