/**
 * 不依赖 NeteaseCloudMusicApi 的那一半：自己跟网易云 Web 接口说话。
 *
 * 为什么要自己写：
 *   插件的扫码登录原来整套代理给本地 NeteaseCloudMusicApi（/login/qr/*），
 *   别人下载插件后没这个服务，二维码就永远是「本地 API 服务没起来」。
 *   扫码登录本身只需要两个 weapi 接口（unikey / client/login）+ 一次
 *   music.163.com 的公开账号接口，用 node:crypto 就能算签名，不必带一个 Node 服务。
 *
 * weapi 签名：明文本 → AES-128-CBC(presetKey) → AES-128-CBC(随机 16 位 secretKey)，
 * 再把 secretKey 倒序用 RSA 公钥（NO_PADDING，前面补 0 到 128 字节）算出 encSecKey。
 *
 * 这里只管「读」：扫码拿 Cookie、账号信息、自己的歌单、歌单里的曲目。
 * 会员曲目 / 更高音质仍然建议装本地服务（宿主里那条 /song/url/v1 的路径）。
 */

import crypto from 'node:crypto'

const IV = Buffer.from('0102030405060708')
const PRESET_KEY = Buffer.from('0CoJUm6Qyw8W8jud')
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ37BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvaklV8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44oncaTWz7OBGLbCiK45wIDAQAB
-----END PUBLIC KEY-----`

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const REFERER = 'https://music.163.com/'
const TIMEOUT_MS = 12000

function aesEncrypt(text, key) {
  const cipher = crypto.createCipheriv('aes-128-cbc', key, IV)
  return Buffer.concat([cipher.update(text), cipher.final()]).toString('base64')
}

/** 明文对象 → { params, encSecKey } */
export function weapi(data) {
  const text = JSON.stringify(data)
  const secretKey = crypto.randomBytes(8).toString('hex') // 16 个字符
  const params = aesEncrypt(aesEncrypt(text, PRESET_KEY), Buffer.from(secretKey))
  const padded = Buffer.concat([Buffer.alloc(128 - 16, 0), Buffer.from(secretKey.split('').reverse().join(''))])
  const encSecKey = crypto
    .publicEncrypt({ key: PUBLIC_KEY, padding: crypto.constants.RSA_NO_PADDING }, padded)
    .toString('hex')
  return { params, encSecKey }
}

function cookiePairs(setCookie) {
  const out = []
  for (const raw of setCookie ?? []) {
    if (typeof raw !== 'string') continue
    const head = raw.split(';')[0]
    if (head === '') continue
    const eq = head.indexOf('=')
    if (eq <= 0) continue
    out.push(head)
  }
  return out
}

// ---- 客户端指纹 -------------------------------------------------------------
// 网易云的 /api、/weapi 接口不只看 MUSIC_U，还看「你是个什么客户端」：
// 只带 MUSIC_U 时它们照样回 `code: 200`，但 `account` / `profile` 是 null，
// `/song/enhance/player/url` 也回 `url: null` —— 表现出来就是「Cookie 明明有效却提示无效」
// 「登录了还是拿不到音源」。NeteaseCloudMusicApi 也是在发请求前把这些字段补进 Cookie 的。
const CLIENT_STUB = {
  __remember_me: 'true',
  ntes_kaola_ad: '1',
  WEVNSM: '1.0.0',
  os: 'pc',
  appver: '3.1.17.204416',
  osver: 'Microsoft-Windows-10-Professional-build-19045-64bit',
  channel: 'netease',
}

const randHex = (bytes) => crypto.randomBytes(bytes).toString('hex')

// 设备标识同类进程内保持不变（每次请求都换会显得可疑），NMTID 按请求新生成。
let deviceStub = null
function deviceFields() {
  if (deviceStub !== null) return deviceStub
  const nuid = randHex(16)
  deviceStub = {
    ...CLIENT_STUB,
    _ntes_nuid: nuid,
    _ntes_nnid: `${nuid},${Date.now()}`,
    WNMCID: `${randHex(3)}.${Date.now()}.01.0`,
    deviceId: randHex(16).toUpperCase(),
  }
  return deviceStub
}

/** 把 Cookie 解析成 Map（同名后者覆盖前者）。 */
function parseCookie(cookie) {
  const jar = new Map()
  for (const part of String(cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const k = part.slice(0, i).trim()
    if (k === '') continue
    jar.set(k, part.slice(i + 1).trim())
  }
  return jar
}

/**
 * 给 Cookie 补上客户端指纹（缺哪补哪，调用方原来的字段一律不动）。
 * 扫码登录那两个接口不要用它 —— 那条链路靠的就是“干净”的 Cookie 罐。
 */
export function clientCookie(cookie) {
  if (!cookie) return ''
  const jar = parseCookie(cookie)
  for (const [k, v] of Object.entries(deviceFields())) if (!jar.has(k)) jar.set(k, v)
  jar.set('NMTID', randHex(16))
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}

/**
 * 把响应的 Set-Cookie 取成数组。
 *
 * 正常路径是 `headers.getSetCookie()`（Node 19.7+ 的 undici 才有）。有些机器
 * 跑的是更老的 Node，只有合并后的 `headers.get('set-cookie')` —— 以前这里直接当
 * 空数组处理，结果扫码成功（803）却拿不到 MUSIC_U，看起来就是「扫了登录不上」。
 */
export function splitSetCookie(raw) {
  // 合并后的 set-cookie 以逗号分隔；`Expires=Wed, 21 Oct 2026 ...` 里的逗号后面
  // 跟着的是日期不是 `名字=`，所以只在这些逗号处切。
  return String(raw)
    .split(/,(?=\s*[A-Za-z0-9_!#$%&'*+\-.^`|~]+=)/g)
    .map((s) => s.trim())
    .filter((s) => s !== '')
}

function readSetCookie(headers) {
  if (headers && typeof headers.getSetCookie === 'function') {
    const list = headers.getSetCookie()
    if (Array.isArray(list) && list.length > 0) return list
  }
  const raw = headers && typeof headers.get === 'function' ? headers.get('set-cookie') : null
  return typeof raw === 'string' && raw.trim() !== '' ? splitSetCookie(raw) : []
}

/** 把两次响应里的 Cookie 合起来：同名以新的为准 */
export function mergeCookies(...lists) {
  const map = new Map()
  for (const list of lists) {
    for (const item of list) {
      for (const pair of String(item).split(';')) {
        const p = pair.trim()
        if (p === '') continue
        const eq = p.indexOf('=')
        if (eq <= 0) continue
        map.set(p.slice(0, eq), p.slice(eq + 1))
      }
    }
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}

async function request(url, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'user-agent': UA, referer: REFERER, ...headers },
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  let json = null
  try {
    json = text === '' ? null : JSON.parse(text)
  } catch {
    json = null
  }
  const setCookie = readSetCookie(res.headers)
  return { status: res.status, json, text, cookies: cookiePairs(setCookie) }
}

async function weapiPost(path, data, cookie = '') {
  const form = new URLSearchParams(weapi(data)).toString()
  return request(`https://music.163.com/weapi${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://music.163.com',
      ...(cookie ? { cookie } : {}),
    },
    body: form,
  })
}

async function publicGet(path, params, cookie = '') {
  const url = new URL(path, 'https://music.163.com')
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  }
  return request(url.toString(), { headers: cookie ? { cookie } : {} })
}

// 扫码过程中要带着 unikey 那次响应给的 Cookie（主要是 NMTID）。
// 数量很少，超过 20 个就把最早的丢掉。
const qrJars = new Map()

function rememberJar(key, cookie) {
  qrJars.set(key, cookie)
  while (qrJars.size > 20) {
    const oldest = qrJars.keys().next().value
    qrJars.delete(oldest)
  }
}

// 扫码登录的通道号。1 是老 web 流程，现在的 NeteaseCloudMusicApi（Binaryify v4.34 /
// api-enhanced）key 和 check 都用 3；用 1 建出来的码手机扫了也可能一直停在「等待扫码」，
// 这里对齐线上还在用的那个值。
const QR_TYPE = 3

/** 拿一个登录二维码的 unikey。 */
export async function qrKey() {
  const res = await weapiPost('/login/qrcode/unikey', { type: QR_TYPE })
  const key = res.json && typeof res.json.unikey === 'string' ? res.json.unikey : ''
  if (key === '') {
    return { ok: false, error: `拿不到二维码 key（HTTP ${res.status}）`, status: res.status }
  }
  const cookie = mergeCookies(res.cookies)
  rememberJar(key, cookie)
  return {
    ok: true,
    key,
    qrurl: `https://music.163.com/login?codekey=${encodeURIComponent(key)}`,
    cookie,
    status: res.status,
    cookieCount: cookie === '' ? 0 : cookie.split(';').length,
  }
}

/**
 * 轮询扫码状态。
 * 801 等待扫码 / 802 已扫码待确认 / 803 成功（带 Cookie）/ 800 过期。
 *
 * 除了 code 还回 status / hasJar / error：扫码卡住时（风控、被网关拦、Cookie 没带上）
 * 界面上能直接说出是哪一环，而不是一直挂着一个不动的二维码。
 */
export async function qrCheck(key) {
  const jar = qrJars.get(key) ?? ''
  // 扫码确认后网易云偶尔会抖一下（502 / 回一段 HTML）。同一个 key 隔 750ms 再问一次
  // 往往就正常了 —— 这时候如果把「暂时失败」当结论抛给用户，人家只会看到二维码不动。
  let res = null
  let lastErr = null
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const once = await weapiPost('/login/qrcode/client/login', { key, type: QR_TYPE }, jar)
      res = once
      if (once.json && Number.isFinite(Number(once.json.code))) break
      lastErr = new Error(`网易云回了非 JSON（HTTP ${once.status}）`)
    } catch (err) {
      lastErr = err
      res = null
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 750))
  }
  if (res === null) {
    return {
      code: 0,
      message: '',
      cookie: '',
      status: 0,
      hasJar: jar !== '',
      error: `扫码状态请求失败：${lastErr?.message ?? lastErr}`,
      attempts: 2,
    }
  }
  const json = res.json ?? {}
  const code = Number(json.code)
  const merged = mergeCookies([jar], res.cookies)
  if (merged !== '') rememberJar(key, merged)
  const hasAuth = /(^|;\s*)MUSIC_U=[^;\s]+/.test(merged)
  const out = {
    code: Number.isFinite(code) ? code : 0,
    message: typeof json.message === 'string' ? json.message : '',
    // 只有真正拿到 MUSIC_U 才算登录成功，别把 NMTID 当登录态
    cookie: code === 803 && hasAuth ? merged : '',
    status: res.status,
    hasJar: jar !== '',
  }
  if (!Number.isFinite(code)) {
    const brief = String(res.text ?? '').replace(/\s+/g, ' ').slice(0, 80)
    out.error = `网易云没回 JSON（HTTP ${res.status}${brief ? '：' + brief : ''}）`
  }
  return out
}

/** 用 Cookie 问一次账号信息；没登录 / Cookie 失效返回 null。 */
export async function accountOf(cookie) {
  if (!cookie) return null
  // 必须带客户端指纹：只带 MUSIC_U 时接口回 200 但 account/profile 全 null，
  // 会被误判成「Cookie 无效」（扫码成功也保存不了登录态）。
  const jar = clientCookie(cookie)
  let body = null
  try {
    // 和 NeteaseCloudMusicApi 的 /user/account 同一条路
    const res = await weapiPost('/nuser/account/get', {}, jar)
    body = res.json
  } catch {}
  if (!body || (!body.account && !body.profile)) {
    try {
      const res = await publicGet('/api/nuser/account/get', null, jar)
      body = res.json
    } catch {}
  }
  const profile = body && body.profile
  const account = body && body.account
  const userId = Number((profile && profile.userId) || (account && account.id) || 0)
  if (!userId) return null
  return {
    userId,
    nickname: String((profile && profile.nickname) || (account && account.nickname) || ''),
  }
}

/** 登录用户自己的歌单（含「我喜欢的音乐」）。 */
export async function userPlaylists(uid, { limit = 100, offset = 0 } = {}, cookie = '') {
  const res = await publicGet('/api/user/playlist', { uid, limit, offset }, clientCookie(cookie))
  const body = res.json ?? {}
  if (Number(body.code) !== 200) {
    return { ok: false, error: body.message || `歌单列表读取失败（HTTP ${res.status}）` }
  }
  return { ok: true, more: Boolean(body.more), playlist: Array.isArray(body.playlist) ? body.playlist : [] }
}

/** 歌单详情：曲目用 trackIds 表示（客户端按 id 再取详情）。 */
export async function playlistDetail(id, cookie = '') {
  const res = await publicGet('/api/v6/playlist/detail', { id, n: 1000, s: 0 }, clientCookie(cookie))
  const body = res.json ?? {}
  if (Number(body.code) !== 200 || !body.playlist) {
    return { ok: false, error: body.message || `歌单详情读取失败（HTTP ${res.status}）` }
  }
  return { ok: true, playlist: body.playlist }
}

/** 一批歌曲详情（公开接口，ids 用 JSON 数组写法）。 */
export async function songsByIds(ids, cookie = '') {
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isFinite(n) && n > 0)
  if (list.length === 0) return []
  const res = await publicGet('/api/song/detail', { ids: JSON.stringify(list) }, clientCookie(cookie))
  const body = res.json ?? {}
  return Array.isArray(body.songs) ? body.songs : []
}
