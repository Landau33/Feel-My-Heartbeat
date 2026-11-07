// Feel My Heartbeat · 双人爱心同步服务器
// 零依赖，只用 Node.js 内置模块。
// 运行：ROOM_KEY=你们俩的暗号 node server.js
//
// 传输走 HTTP 长轮询。每次取消息都是一个完整的短请求，
// 没有需要保持的流，任何代理（包括 Cloudflare 隧道）都能穿过去。

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// 版本号以 package.json 为准，代码里不再各写一份。
// 升版本只改 package.json（或用 npm version）
let VERSION = '1.3.10';
try { VERSION = require('./package.json').version || VERSION; } catch (e) {}

const PORT = process.env.PORT || 8787;
const HTML_FILE = path.join(__dirname, 'index.html');
const DEBUG_FILE = path.join(__dirname, 'debug.html');
const DATA_FILE = path.join(__dirname, 'hearts.json');
const HISTORY_DIR = path.join(__dirname, 'history');
const MUSIC_DIR = path.join(__dirname, 'music');
const PHOTO_DIR = path.join(__dirname, 'photo');
const ACCESS_DIR = path.join(__dirname, 'access');

const ROOM_KEY = process.env.ROOM_KEY || 'change-me';

// 调试台单独一个口令，跟房间口令分开。它那一页看得见 IP、UA、连接明细和
// 历史纸条，知道房间口令不等于能看这些。没设 DEBUG_KEY 就等于把调试台关掉：
// /state、/history、/who 一律 401，那一页的口令框谁也开不了。
const DEBUG_KEY = process.env.DEBUG_KEY || '';

// 调试台还按 IP 上锁：只有这些地址能打开 /debug、能用调试口令，逗号分隔。
// 本机直接访问（localhost）总是放行；没设就只剩本机能进
const DEBUG_IPS = (process.env.DEBUG_IPS || '').split(',').map(s => s.trim()).filter(Boolean);

// 只放这几个名字进房间，逗号分隔，不分大小写，进来之后一律按这里的写法算。
// 名字是登录时自己填的，不限的话拿到房间口令的人就能用第三个名字进来传照片、占位子。
// 没设就不限
const NAMES = (process.env.NAMES || '').split(',').map(s => s.trim()).filter(Boolean);

const MAX_CLIENTS = 4;
const SYNC_WINDOW = 3000;      // 两人在这个间隔内先后点击，算「同频」
const MAX_NOTE = 60;
const MAX_STASH_NOTES = 100;  // 每个房间攒着的纸条最多这么多条，超了就丢最旧的
const HOLD_MS = 15000;         // 一个 poll 请求最多挂这么久没消息就空手放回
const CLIENT_TIMEOUT = 60000;  // 这么久没来取消息，就当这个人已经离开
const MSG_CAP = 500;           // 每个连接每 10 秒最多发这么多条消息

// ---------- 房间 ----------
// 两个房间，跑的是同一套代码、同一个页面，只差一件事：
//   real —— 真的那个，落盘到 hearts.json，纸条写进 history/
//   test —— 只活在内存里，谁都存不下来，服务端一重启就干净
// `/test` 那一页进的就是 test 房间，在里头怎么点都不会碰到真的数据。
function emptyStore() {
  return {
    total: 0,
    byName: {},
    day: { date: '', n: 0, byName: {} },
    syncs: 0,
    stash: { hearts: {}, notes: [] },
  };
}

function makeRoom(name, persist) {
  return {
    name, persist,
    store: emptyStore(),
    clients: new Set(),      // 这个房间里的连接
    lastTap: null,           // 上一下心跳，判同频用
    // 正在放的那首歌。谁放、从什么时候开始放，由服务端说了算，两边照着它对时间。
    // 只在内存里，重启就重来 —— 音乐不值得落盘
    music: null,             // { name, startedAt, seq, by, dur }
    musicSeq: 0,
    musicBag: [],            // 洗牌抓阄的袋子
    musicTimer: null,
    musicFails: 0,
    musicDead: false,
    // 被顶掉的连接 id 记一小会儿。它要是没收到 evicted（页面正好冻着，手里没挂请求），
    // 醒来一 poll 只拿到 410，就会重新 join —— 同一台设备开两个页面时，
    // 两边会没完没了地互相顶。记下来，下次 poll 直接告诉它「你被顶掉了」。
    evicted: new Map(),      // id -> { t: 顶掉的时刻, why }
    // 只有 test 房间会往这里放：在里头上传的照片不落盘，存在内存里，重启就没了
    photos: new Map(),       // 'owner/file' -> { owner, file, buf, type }
    saveTimer: null,
    bot: null,               // 只有 test 房间会有：一键叫来的那个假 TA
    botTapAt: 0,
  };
}

const real = makeRoom('real', true);
const test = makeRoom('test', false);
const rooms = [real, test];

// 存档只有真房间有
try {
  const disk = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  real.store = Object.assign(real.store, disk);
  real.store.day = Object.assign({ date: '', n: 0, byName: {} }, disk.day);
  real.store.stash = Object.assign({ hearts: {}, notes: [] }, disk.stash);
} catch (e) { /* 首次运行没有存档是正常的 */ }

function save(room) {
  if (!room.persist) return;          // test 房间不留痕迹
  clearTimeout(room.saveTimer);
  room.saveTimer = setTimeout(() => {
    fs.writeFile(DATA_FILE, JSON.stringify(room.store, null, 2), () => {});
  }, 800);
}

function today() {
  const d = new Date();
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}
function rollDay(room) {
  const t = today();
  if (room.store.day.date !== t) room.store.day = { date: t, n: 0, byName: {} };
}

// ---------- 聊天记录 ----------
// 一天一个文件：history/20260727，一行一条 JSON。
// 追加写，不读回内存，历史多了也不占地方。
function stamp(d) {
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
}

// 给人看的时间：260727 14:26:01。落盘的还是毫秒时间戳，这个只在接口里附带
function human(t) {
  const d = new Date(t);
  const p = n => String(n).padStart(2, '0');
  return String(d.getFullYear()).slice(2) + p(d.getMonth() + 1) + p(d.getDate()) +
         ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function logNote(name, text, t) {
  const line = JSON.stringify({ t, name, text }) + '\n';
  fs.mkdir(HISTORY_DIR, { recursive: true }, err => {
    if (err) return;
    fs.appendFile(path.join(HISTORY_DIR, stamp(new Date(t))), line, () => {});
  });
}

// 有哪几天的记录，新的在前
function historyDates() {
  try {
    return fs.readdirSync(HISTORY_DIR).filter(f => /^\d{8}$/.test(f)).sort().reverse();
  } catch (e) { return []; }
}

function historyRead(date) {
  // 只认 8 位数字，挡掉 ../ 之类的路径穿越
  if (!/^\d{8}$/.test(date)) return null;
  let raw;
  try { raw = fs.readFileSync(path.join(HISTORY_DIR, date), 'utf8'); } catch (e) { return null; }
  return raw.split('\n')
    .filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch (e) { return null; } })
    .filter(Boolean)
    .map(x => ({ t: x.t, time: x.t ? human(x.t) : '', name: x.name, text: x.text }));
}

// ---------- 访问记录 ----------
// 跟纸条一样一天一个文件：access/20260917，一行一个请求。只给调试台看。
// 口令在查询串里，所以只记路径，口令只记「对没对、是哪一个」。
const ACCESS_KEEP_DAYS = 30;
// 这几个一刻不停地在调：长轮询、每一下心跳、调试台 5 秒一轮、飘照片、放歌。
// 成功的全记下来会把真正想看的淹掉，只记被拒的
const ACCESS_QUIET = new Set(['/poll', '/send', '/state', '/photo/file', '/music/file']);
const ACCESS_READ_CAP = 500;   // 接口一次最多给这么多条明细，新的在前

function logAccess(req, res, url, t0) {
  const status = res.writableFinished ? res.statusCode : 0;   // 0：还没回完对方就断了
  if (ACCESS_QUIET.has(url.pathname) && status && status < 400) return;
  const h = req.headers;
  const k = url.searchParams.get('key');
  const rec = {
    t: t0,
    ip: clientIp(req),
    // 国家是 Cloudflare 默认就带的；省份、城市要在 Cloudflare 后台打开
    // Managed Transforms 里的「Add visitor location headers」才有
    country: h['cf-ipcountry'] || '',
    region: h['cf-region'] || '',
    city: h['cf-ipcity'] || '',
    m: req.method,
    path: url.pathname.slice(0, 200),
    room: url.searchParams.get('room') === 'test' ? 'test' : '',
    status,
    key: k == null ? '' : keyOk(k) ? 'room' : sameKey(k, DEBUG_KEY) ? 'debug' : 'wrong',
    ms: Date.now() - t0,
    host: String(h.host || '').slice(0, 100),
    ua: String(h['user-agent'] || '').slice(0, 256),
  };
  const day = stamp(new Date(t0));
  if (day !== accessDay) { accessDay = day; pruneAccess(); }
  fs.mkdir(ACCESS_DIR, { recursive: true }, err => {
    if (err) return;
    fs.appendFile(path.join(ACCESS_DIR, day), JSON.stringify(rec) + '\n', () => {});
  });
}

// 换天的时候顺手删掉太旧的
let accessDay = '';
function pruneAccess() {
  const edge = stamp(new Date(Date.now() - ACCESS_KEEP_DAYS * 86400000));
  for (const f of accessDates()) {
    if (f < edge) fs.unlink(path.join(ACCESS_DIR, f), () => {});
  }
}

function accessDates() {
  try {
    return fs.readdirSync(ACCESS_DIR).filter(f => /^\d{8}$/.test(f)).sort().reverse();
  } catch (e) { return []; }
}

// 某一天的：按 IP 汇总一份，明细给最新的那些
function accessRead(date) {
  if (!/^\d{8}$/.test(date)) return null;
  let raw;
  try { raw = fs.readFileSync(path.join(ACCESS_DIR, date), 'utf8'); } catch (e) { return null; }
  const rows = raw.split('\n')
    .filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch (e) { return null; } })
    .filter(Boolean);

  const byIp = new Map();
  for (const r of rows) {
    let g = byIp.get(r.ip);
    if (!g) {
      g = { ip: r.ip, n: 0, refused: 0, country: '', region: '', city: '', first: r.t, last: r.t, ua: '', paths: new Map() };
      byIp.set(r.ip, g);
    }
    g.n++;
    if (!r.status || r.status >= 400) g.refused++;
    g.last = r.t;
    if (r.country) { g.country = r.country; g.region = r.region; g.city = r.city; }
    if (r.ua) g.ua = r.ua;
    g.paths.set(r.path, (g.paths.get(r.path) || 0) + 1);
  }
  const ips = [...byIp.values()]
    .sort((a, b) => b.last - a.last)
    .map(g => ({
      ip: g.ip, n: g.n, refused: g.refused,
      country: g.country, region: g.region, city: g.city,
      first: human(g.first), last: human(g.last), ua: g.ua,
      paths: [...g.paths].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([p, n]) => p + ' ×' + n),
    }));

  const recent = rows.slice(-ACCESS_READ_CAP).reverse()
    .map(r => Object.assign({ time: human(r.t) }, r));
  return { total: rows.length, ips, recent };
}

// ---------- 音乐 ----------
// ./music 里放什么就播什么。曲名不写进代码也不落盘，加一首歌就是往文件夹里丢个文件。
const MUSIC_TYPES = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
  '.wav': 'audio/wav', '.flac': 'audio/flac', '.webm': 'audio/webm',
};

function musicList() {
  try {
    return fs.readdirSync(MUSIC_DIR)
      .filter(f => f[0] !== '.' && MUSIC_TYPES[path.extname(f).toLowerCase()])
      .sort();
  } catch (e) { return []; }        // 文件夹还没建就是还没有歌，不算错
}

// 音频得支持 Range：Safari 一上来就按分段要，整个文件囫囵吐回去它不放声。
// 拖进度条也走这里。
function sendMusic(req, res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end(); }

    const head = {
      'Content-Type': MUSIC_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
    };

    let start = 0, end = st.size - 1;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = parseInt(m[1], 10);
        if (m[2]) end = parseInt(m[2], 10);
      } else {
        start = st.size - parseInt(m[2], 10);   // bytes=-500，要的是最后 500 字节
      }
      start = Math.max(0, start);
      end = Math.min(end, st.size - 1);
      if (start > end) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + st.size });
        return res.end();
      }
      head['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size;
    }
    head['Content-Length'] = end - start + 1;

    res.writeHead(head['Content-Range'] ? 206 : 200, head);
    if (req.method === 'HEAD') return res.end();

    const stream = fs.createReadStream(file, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());   // 换歌、关页面时别让它接着读
    stream.pipe(res);
  });
}

// ---------- 照片 ----------
// ./photo/<名字>/ 里放的是这个人的照片。页面上平时飘对方的，同频那一下两个人的一起飘。
// 跟音乐一样，文件夹就是清单，不写进 hearts.json；手动往对应名字的文件夹里丢文件也算数。
// test 房间照样看得到真的照片（只读），但在里头上传的只放在内存里
const PHOTO_TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.gif': 'image/gif',
};
const PHOTO_MAX_BYTES = 8 * 1024 * 1024;   // 一张最大这么多。页面上传前会先缩到 1280px，一般几百 KB
const PHOTO_MAX_PER_NAME = 300;             // 每个人最多存这么多张，免得把磁盘塞满
const PHOTO_TEST_MAX = 30;                  // test 房间内存里最多留这么多张，超了丢最旧的

// 名字要拿来当文件夹名：挡掉 / \ 和控制字符，以及 . 开头的（顺带挡掉 . 和 ..）
function pathPartOk(s) {
  return typeof s === 'string' && s.length > 0 && s[0] !== '.' && !/[\/\\\x00-\x1f]/.test(s);
}
function photoFileOk(s) {
  return pathPartOk(s) && !!PHOTO_TYPES[path.extname(s).toLowerCase()];
}

function photoList(room) {
  const list = [];
  let owners = [];
  try {
    owners = fs.readdirSync(PHOTO_DIR, { withFileTypes: true })
      .filter(d => d.isDirectory() && pathPartOk(d.name))
      .map(d => d.name)
      .sort();
  } catch (e) {}                    // 文件夹还没建就是还没有照片，不算错
  for (const owner of owners) {
    let files = [];
    try { files = fs.readdirSync(path.join(PHOTO_DIR, owner)).filter(photoFileOk).sort(); } catch (e) {}
    for (const file of files) list.push({ owner, file });
  }
  for (const p of room.photos.values()) list.push({ owner: p.owner, file: p.file });
  return list;
}

// 只认文件头，扩展名和 Content-Type 都不信
function sniffImage(b) {
  if (b.length < 12) return '';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return '.jpg';
  if (b.readUInt32BE(0) === 0x89504e47) return '.png';
  if (b.toString('ascii', 0, 4) === 'GIF8') return '.gif';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return '';
}

// 清单变了就整份发一遍。add 是刚传上来的那张，页面会让它立刻飘一次
function photoAnnounce(room, add) {
  broadcast(room, 'photos', add ? { list: photoList(room), add } : { list: photoList(room) });
}

// photo/ 底下那些文件两个房间都看得见，动了谁的都得两边一起重发
function photoAnnounceAll() {
  for (const room of rooms) photoAnnounce(room);
}

// 调试台要的那份：比 photoList 多给大小和时间，并且按人分组。
// 有几个人就有几组 —— 谁在 photo/ 底下有文件夹，谁就在这儿露面，不只是那两个人
function photoDetail(room) {
  const byOwner = new Map();
  for (const { owner, file } of photoList(room)) {
    if (!byOwner.has(owner)) byOwner.set(owner, { owner, n: 0, bytes: 0, files: [] });
    const g = byOwner.get(owner);
    const mem = room.photos.get(owner + '/' + file);
    let bytes = 0, t = 0;
    if (mem) {
      bytes = mem.buf.length;                  // test 房间传的，只在内存里，没有文件可 stat
    } else {
      try {
        const st = fs.statSync(path.join(PHOTO_DIR, owner, file));
        bytes = st.size;
        t = st.mtimeMs;
      } catch (e) {}                           // 正好这会儿被删了，当 0 处理
    }
    g.files.push({ file, bytes, t: Math.round(t), time: t ? human(t) : '', mem: !!mem });
    g.n += 1;
    g.bytes += bytes;
  }
  const owners = [...byOwner.values()].sort((a, b) => a.owner.localeCompare(b.owner));
  for (const g of owners) g.files.sort((a, b) => b.t - a.t || a.file.localeCompare(b.file));
  return {
    owners,
    n: owners.reduce((sum, g) => sum + g.n, 0),
    bytes: owners.reduce((sum, g) => sum + g.bytes, 0),
  };
}

// ---------- 同一首歌，同一处 ----------
// 以前是两边各自抓阄，各放各的：同一个房间里放着两首不相干的歌。
// 现在「放哪首、什么时候开始放的」只有服务端这一份，页面照着它对时间 ——
// 一个人换歌，另一个人那边跟着换；中途进来的，直接从当前这一处接上。
//
// 时间不用两边对表：服务端给的是「已经放了多少毫秒」，页面收到就以自己的钟为准往下走。
// 差的只是一趟网络的工夫，背景音乐听不出来。
const MUSIC_FALLBACK_MS = 10 * 60 * 1000;   // 没有一台报得出时长时，一首最多占这么久

// 两个不同名字的人都在，才有音乐这回事（假 TA 也算，test 房间里就靠它）
function musicPeers(room) {
  return new Set([...room.clients].map(c => c.name)).size >= 2;
}

function musicState(room) {
  const m = room.music;
  if (!m) return { name: '', seq: room.musicSeq, dead: room.musicDead };
  return { name: m.name, seq: m.seq, pos: Date.now() - m.startedAt, by: m.by, dead: false };
}

function musicClear(room) {
  clearTimeout(room.musicTimer);
  room.musicTimer = null;
  room.music = null;
}

function musicOff(room) {
  if (!room.music) return;
  musicClear(room);
  broadcast(room, 'music', musicState(room));
}

function musicPlay(room, name, by) {
  musicClear(room);
  room.music = { name, startedAt: Date.now(), seq: ++room.musicSeq, by: by || '', dur: 0 };
  // 兜底：谁都没报时长（两边都静音了、或者都没放出来）的话，别在这一首上卡到天荒地老
  room.musicTimer = setTimeout(() => musicNext(room), MUSIC_FALLBACK_MS);
  broadcast(room, 'music', musicState(room));
}

// 洗牌抓阄：一轮里每首都放过一次才重新洗，比每次纯随机少些「刚放完又来」
function musicPick(room) {
  const tracks = musicList();
  if (!tracks.length) return '';
  const now = room.music ? room.music.name : '';
  room.musicBag = room.musicBag.filter(x => tracks.includes(x));   // 文件夹里删掉的，袋子里也去掉
  if (!room.musicBag.length) {
    room.musicBag = tracks.slice();
    for (let i = room.musicBag.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = room.musicBag[i]; room.musicBag[i] = room.musicBag[j]; room.musicBag[j] = t;
    }
    if (room.musicBag.length > 1 && room.musicBag[0] === now) room.musicBag.push(room.musicBag.shift());
  }
  // 手挑的那首不经过袋子，所以袋子里可能还留着它 —— 别接着又放一遍
  let name = room.musicBag.shift();
  if (name === now && room.musicBag.length) {
    room.musicBag.push(name);
    name = room.musicBag.shift();
  }
  return name;
}

function musicNext(room, by) {
  if (!musicPeers(room)) return musicOff(room);
  const name = musicPick(room);
  if (!name) return musicOff(room);            // 文件夹空了
  musicPlay(room, name, by);
}

// 名单一变就问一句：现在该不该有音乐
function musicSync(room) {
  if (!musicPeers(room)) {
    room.musicFails = 0;
    room.musicDead = false;                    // 下次两个人再凑齐，坏文件重新给一轮机会
    return musicOff(room);
  }
  if (!room.music && !room.musicDead) musicNext(room);
}

// 名单变了：音乐跟着调整，然后把新名单发出去
function announce(room) {
  musicSync(room);
  broadcast(room, 'presence', presence(room));
}

// ---------- 在线连接 ----------
// 每个客户端有一个消息队列。它的 /poll 请求要么立刻取走队列里的消息，
// 要么被挂住，等到有新消息时再唤醒。
const bootAt = Date.now();

function send(client, ev, data) {
  if (client.bot) return;             // 假 TA 没有页面，发给它的消息扔掉就是
  client.queue.push({ ev, data });
  if (client.queue.length > 200) client.queue.splice(0, client.queue.length - 200);
  flush(client);
}

function broadcast(room, ev, data) {
  for (const c of [...room.clients]) send(c, ev, data);
}

// 手里有消息、又正好有个请求挂着，就立刻回过去
function flush(client) {
  if (!client.waiting || !client.queue.length) return;
  const res = client.waiting;
  client.waiting = null;
  clearTimeout(client.waitTimer);
  const batch = client.queue;
  client.queue = [];
  try {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(batch));
  } catch (e) {}
}

function drop(client) {
  if (!client) return;
  client.room.clients.delete(client);
  if (client.room.bot === client) client.room.bot = null;
  clearTimeout(client.waitTimer);
  if (client.waiting) { try { client.waiting.writeHead(204); client.waiting.end(); } catch (e) {} }
}

const EVICTED_TTL = 120000;

// 必须当场从名单里摘掉。admit 那边是 while (room.clients.size >= MAX_CLIENTS)，
// 如果等 100 毫秒后才删，size 一直不变，那个循环就转死了。
function evict(client, why) {
  if (!client || !client.room.clients.has(client)) return;
  why = why || 'replaced';
  client.room.clients.delete(client);
  client.room.evicted.set(client.id, { t: Date.now(), why });
  send(client, 'evicted', { why });   // 消息还在队列里，有 poll 挂着就立刻发出去
  setTimeout(() => drop(client), 100);
}

// 每条连接的全貌。/who 和 /state 都从这里取，免得两处各写一遍慢慢长歪
function connInfo(room) {
  const now = Date.now();
  return [...room.clients].map(c => ({
    id: c.id,
    name: c.name,
    dev: c.dev,
    host: c.入口,
    ip: c.ip,
    ua: c.ua,
    ver: c.ver,
    bot: !!c.bot,
    sinceSec: Math.round((now - c.since) / 1000),
    idleSec: Math.round((now - c.seen) / 1000),
    waiting: !!c.waiting,
    queued: c.queue.length,
  }));
}

function stats(room) {
  rollDay(room);
  return {
    total: room.store.total,
    today: room.store.day.n,
    todayByName: room.store.day.byName,
    syncs: room.store.syncs,
  };
}
function presence(room) {
  return {
    online: [...room.clients].map(c => ({ id: c.id, name: c.name })),
    stats: stats(room),
  };
}

// 太久没来取消息的，当作已经离开
setInterval(() => {
  const now = Date.now();
  for (const room of rooms) {
    let changed = false;
    for (const c of [...room.clients]) {
      if (c.bot) continue;              // 假 TA 本来就不来取消息，别把它超时掉
      if (now - c.seen > CLIENT_TIMEOUT) { drop(c); changed = true; }
    }
    for (const [id, e] of room.evicted) if (now - e.t > EVICTED_TTL) room.evicted.delete(id);
    if (changed) announce(room);
  }
}, 10000);

function sameKey(given, want) {
  if (!want) return false;                 // 没配口令，就谁也别放进来
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- 口令尝试次数 ----------
// 同一个 IP 短时间里输错太多次就整个锁住：锁着的时候连对的口令也不认，
// 不然「对的放行、错的 429」本身就等于告诉对方猜中了。
// 每锁一次，下一次锁的时间翻倍；一整天没再犯就从头算。本机访问不受限
const FAIL_MAX = 10;                  // 这么多次错
const FAIL_WINDOW = 10 * 60000;       // 在这段时间里
const LOCK_BASE = 15 * 60000;         // 第一次锁这么久
const LOCK_MAX = 24 * 3600000;        // 最长锁这么久
const GUARD_CAP = 20000;              // 最多记这么多个 IP，超了丢最久没动静的
const guard = new Map();              // ip -> { fails: [时间…], until, strikes, last }

// 还要锁多少毫秒，没锁给 0
function lockedFor(ip) {
  const g = guard.get(ip);
  return g ? Math.max(0, g.until - Date.now()) : 0;
}

// 记一次口令尝试：没带口令、或者带的是房间口令／调试口令，都不算错
function noteKey(ip, given) {
  if (ip === 'local' || given == null) return;
  if (keyOk(given) || sameKey(given, DEBUG_KEY)) return;
  const now = Date.now();
  let g = guard.get(ip);
  if (!g) {
    if (guard.size >= GUARD_CAP) guard.delete(guard.keys().next().value);
    g = { fails: [], until: 0, strikes: 0, last: 0 };
  }
  guard.delete(ip); guard.set(ip, g);          // 挪到最后，Map 的顺序就是最近动静的顺序
  if (g.strikes && now - Math.max(g.until, g.last) > LOCK_MAX) g.strikes = 0;
  g.last = now;
  g.fails = g.fails.filter(t => now - t < FAIL_WINDOW);
  g.fails.push(now);
  if (g.fails.length >= FAIL_MAX) {
    g.strikes++;
    g.until = now + Math.min(LOCK_BASE * 2 ** (g.strikes - 1), LOCK_MAX);
    g.fails = [];
    console.log('  口令错太多次，锁住 ' + ip + ' ' + Math.round((g.until - now) / 60000) + ' 分钟（第 ' + g.strikes + ' 次）');
  }
}

// 锁着就回 429 并返回 true
function refuseIfLocked(res, ip) {
  const wait = lockedFor(ip);
  if (!wait) return false;
  res.writeHead(429, { 'Retry-After': String(Math.ceil(wait / 1000)), 'Cache-Control': 'no-store' });
  res.end();
  return true;
}

// 过了很久没动静的就忘掉
setInterval(() => {
  const now = Date.now();
  for (const [ip, g] of guard) {
    if (g.until < now && now - Math.max(g.until, g.last) > LOCK_MAX) guard.delete(ip);
  }
}, 10 * 60000).unref();

// 房间口令：主页面和一切跟房间有关的接口
function keyOk(given) { return sameKey(given, ROOM_KEY); }

// 调试口令：只有调试台那几个接口认它，房间口令在这儿不作数
function debugKeyOk(given, req) { return debugIpOk(req) && sameKey(given, DEBUG_KEY); }

// 走隧道的请求 socket 上也是 127.0.0.1，只能靠 cf-connecting-ip 分辨；
// 这个头只在走隧道时才信，局域网直连的照 socket 地址算，免得自己填个头就混进来
function debugIpOk(req) {
  const ip = clientIp(req);
  return ip === 'local' || DEBUG_IPS.includes(ip);
}

// 可信的来源地址。本机直接访问给 'local'
function clientIp(req) {
  const sock = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const local = sock === '127.0.0.1' || sock === '::1';
  const cf = req.headers['cf-connecting-ip'];
  if (!local) return sock;
  return cf ? String(cf).trim() : 'local';
}

// 原样收二进制（上传照片用），超过 limit 给 null
function readRaw(req, limit) {
  return new Promise(resolve => {
    const parts = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { resolve(null); req.destroy(); } else parts.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', () => resolve(null));
  });
}

function readBody(req, limit) {
  return new Promise(resolve => {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > limit) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

// 谁连进来的：走隧道时 socket 上只看得到 127.0.0.1，真实地址在头里
function whereFrom(req) {
  const fwd = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '')
    .split(',')[0].trim();
  return fwd || req.socket.remoteAddress || '';
}

// ---------- 新客户端入场 ----------
// 名单里的写法；不在名单里给 null。没设名单就原样放行
function allowedName(given) {
  const n = String(given || '').trim();
  if (!NAMES.length) return n;
  return NAMES.find(x => x.toLowerCase() === n.toLowerCase()) || null;
}

function admit(name, dev, req, ver, room) {
  const client = {
    room,
    bot: false,
    id: crypto.randomBytes(5).toString('hex'),
    dev: String(dev || '').slice(0, 32),
    name: String(name || '匿名').slice(0, 12),
    queue: [], waiting: null, waitTimer: null,
    since: Date.now(), seen: Date.now(),
    capN: 0, capUntil: Date.now() + 10000,
    // 只为排查「怎么又多出一台」用：从哪个网址进来的、什么浏览器、页面是哪版
    入口: String((req && req.headers.host) || ''),
    ip: whereFrom(req || { headers: {}, socket: {} }),
    // 别切太短：浏览器名（Safari/604.1、Chrome/150…）在 UA 最末尾，切掉就认不出是什么浏览器了
    ua: String((req && req.headers['user-agent']) || '').slice(0, 256),
    ver: String(ver || ''),
  };

  // 同一台设备重新进来（手机切后台再回来、页面刷新），旧连接多半已经没人管了，
  // 但要等 60 秒超时才消失，中间就会显示成「你 ×2」。这里当场把它顶掉。
  if (client.dev) {
    for (const c of [...room.clients]) if (c.dev === client.dev) evict(c);
  }

  // 满了就腾位置，挑最久没来取消息的那条。假 TA 不算在里头，它不占位置
  while ([...room.clients].filter(c => !c.bot).length >= MAX_CLIENTS) {
    evict([...room.clients].filter(c => !c.bot).sort((a, b) => a.seen - b.seen)[0]);
  }
  room.clients.add(client);

  send(client, 'welcome', {
    id: client.id, name: client.name, stats: stats(room),
    version: VERSION, room: room.name,
  });

  // 版本对不上的页面（多半是哪台设备上开了很久、一直没刷新的旧标签页）不留在名单里。
  // 它跑的是旧代码，认不出新事件，自己也不会报设备号 —— 顶不掉、超时又摘不掉，
  // 就一直挂在在线名单里冒充一台设备。当场请出去，那边会提示刷新。
  if (client.ver !== VERSION) {
    evict(client, 'stale');
    announce(room);
    return client;
  }

  // 正在放什么、放到哪儿了。中途进来的照着这一份接上，不用等下一首
  send(client, 'music', musicState(room));

  // 两个人传过的照片。进门时现读一遍文件夹，手动丢进去的也在里头
  send(client, 'photos', { list: photoList(room) });

  // 把别人趁你不在时攒下的心跳和纸条交给你
  const stash = room.store.stash;
  const hearts = {};
  for (const [who, n] of Object.entries(stash.hearts)) {
    if (who !== client.name) { hearts[who] = n; delete stash.hearts[who]; }
  }
  const notes = stash.notes.filter(x => x.name !== client.name);
  stash.notes = stash.notes.filter(x => x.name === client.name);
  if (Object.keys(hearts).length || notes.length) {
    send(client, 'stash', { hearts, notes });
    save(room);
  }

  announce(room);
  return client;
}

// ---------- 假的 TA（只有 test 房间有） ----------
// 一键「同频模式」：往 test 房间里塞一个不需要浏览器的连接。
// 有它在，页面就认为两个人都在 —— 背景冒小爱心、音乐放起来、同在开始计时；
// 你点一下，它会在同频窗口内跟着点一下，两边一起爆金色。
const BOT_NAME = '测试的 TA';
const BOT_BACK_MS = 700;       // 隔这么久跟着点一下，必须小于 SYNC_WINDOW
const BOT_COOLDOWN = 2500;     // 按住连发时别每一下都撞同频，攒到这个间隔才回一次

function botOn(room) {
  if (room.bot) return room.bot;
  const bot = {
    room, bot: true,
    id: 'bot-' + crypto.randomBytes(3).toString('hex'),
    dev: '', name: BOT_NAME,
    queue: [], waiting: null, waitTimer: null,
    since: Date.now(), seen: Date.now(),
    capN: 0, capUntil: Date.now() + 10000,
    入口: '（假的）', ip: '（假的）', ua: '（不是浏览器，服务端假装的）', ver: VERSION,
  };
  room.bot = bot;
  room.clients.add(bot);
  announce(room);
  return bot;
}

function botOff(room) {
  if (!room.bot) return;
  const bot = room.bot;
  room.bot = null;
  room.clients.delete(bot);
  announce(room);
}

// 有人点了心跳，假 TA 隔一会儿跟着点一下，好撞出同频
function botAnswer(room, fromName) {
  const bot = room.bot;
  if (!bot || fromName === bot.name) return;
  const now = Date.now();
  if (now - room.botTapAt < BOT_COOLDOWN) return;
  room.botTapAt = now;
  setTimeout(() => {
    if (room.bot !== bot) return;             // 这中间被关掉了
    onMessage(bot, { t: 'tap', burst: 6 });
  }, BOT_BACK_MS);
}

// ---------- 客户端发来的消息 ----------
function onMessage(client, m) {
  const now = Date.now();
  const room = client.room;
  const store = room.store;
  if (now > client.capUntil) { client.capN = 0; client.capUntil = now + 10000; }
  if (++client.capN > MSG_CAP) return;
  client.seen = now;

  if (m.t === 'tap') {
    const burst = Math.min(Math.max(Number(m.burst) || 8, 1), 30);
    const name = client.name;

    rollDay(room);
    store.total += burst;
    store.byName[name] = (store.byName[name] || 0) + burst;
    store.day.n += burst;
    store.day.byName[name] = (store.day.byName[name] || 0) + burst;

    // 对方不在线，把这次心跳攒起来
    if (![...room.clients].some(c => c.name !== name)) {
      store.stash.hearts[name] = (store.stash.hearts[name] || 0) + burst;
    }

    let sync = false;
    if (room.lastTap && room.lastTap.name !== name && now - room.lastTap.t < SYNC_WINDOW) {
      sync = true; store.syncs += 1; room.lastTap = null;
    } else {
      room.lastTap = { name, t: now };
    }

    save(room);
    broadcast(room, 'tap', { from: client.id, name, burst, sync, n: String(m.n || ''), stats: stats(room) });
    if (sync) broadcast(room, 'sync', { stats: stats(room) });
    botAnswer(room, name);
    return;
  }

  if (m.t === 'note') {
    const text = String(m.text || '').trim().slice(0, MAX_NOTE);
    if (!text) return;
    if (room.persist) logNote(client.name, text, now);   // test 房间的话不进 history/
    if (![...room.clients].some(c => c.name !== client.name)) {
      store.stash.notes.push({ name: client.name, text, t: now });
      if (store.stash.notes.length > MAX_STASH_NOTES) store.stash.notes.shift();
      save(room);
    }
    broadcast(room, 'note', { from: client.id, name: client.name, text });
    return;
  }

  // 音乐。页面只提要求，放什么、放到哪儿始终以服务端这一份为准
  if (m.t === 'music') {
    const act = String(m.act || '');
    const seq = Number(m.seq) || 0;

    // 「现在放的是什么？」重连、从后台切回来、刚把音乐打开的时候问一句
    if (act === 'sync') { send(client, 'music', musicState(room)); return; }

    // 一个人的时候本来就没有音乐，点什么都不作数
    if (!musicPeers(room)) return;

    if (act === 'pick') {                       // 挑了一首，两边一起从头听
      const name = String(m.name || '');
      if (!musicList().includes(name)) return;
      room.musicFails = 0; room.musicDead = false;
      return musicPlay(room, name, client.name);
    }
    if (act === 'skip') {                       // 换一首
      room.musicFails = 0; room.musicDead = false;
      return musicNext(room, client.name);
    }

    // 剩下几种说的都是「那一首」，对不上号就是已经翻篇了
    if (!room.music || seq !== room.music.seq) return;

    if (act === 'ended') {                      // 放完了。两边都会报，认先到的那条
      room.musicFails = 0;
      return musicNext(room);
    }
    if (act === 'dur') {                        // 报时长，好知道什么时候该换下一首
      room.musicFails = 0;                      // 有人放得出来，这一轮的失败重新数
      const dur = Number(m.dur) || 0;
      if (dur <= 0 || dur > 3600) return;
      room.music.dur = dur;
      clearTimeout(room.musicTimer);
      const left = room.music.startedAt + dur * 1000 + 1500 - Date.now();
      room.musicTimer = setTimeout(() => musicNext(room), Math.max(1000, left));
      return;
    }
    if (act === 'fail') {                       // 这首放不出来（文件坏了、这个浏览器不认这个格式）
      // 一台放不出来就整个房间跳过：真坏的文件两边都一样坏，
      // 只是格式挑浏览器的话，让两个人听同一首比迁就一边更要紧
      if (++room.musicFails > musicList().length) {
        room.musicDead = true;                  // 整轮都不行，安静下来
        return musicOff(room);
      }
      return musicNext(room);
    }
    return;
  }

  // 删照片。只删得了自己名字底下的：文件夹是按连接的名字定的，不看消息里说是谁
  if (m.t === 'photo') {
    const file = String(m.file || '');
    if (m.act !== 'delete' || !pathPartOk(client.name) || !photoFileOk(file)) return;
    if (!room.persist) {                       // test 房间只删得了内存里的，真照片在这儿是只读的
      if (room.photos.delete(client.name + '/' + file)) photoAnnounce(room);
      return;
    }
    fs.unlink(path.join(PHOTO_DIR, client.name, file), err => { if (!err) photoAnnounce(room); });
    return;
  }

  if (m.t === 'ping') {
    send(client, 'pong', { n: String(m.n || '') });
  }
}

// ---------- HTTP ----------
// 请求要的是哪个房间。带 room=test 的才进 test，别的一律真房间
function roomOf(from) {
  return String(from) === 'test' ? test : real;
}

const server = http.createServer(async (req, res) => {
  // 只用得到路径和查询串，基址写死：Host 头是对方随便填的，填个带空格的就能让 new URL 抛错，
  // 在这个 async 回调里抛出去就是整个进程退出
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); return res.end(); }
  const t0 = Date.now();
  res.on('close', () => logAccess(req, res, url, t0));

  // 网址上带了口令的，先过尝试次数这一关。/send、/leave 的口令在 body 里，到那儿再过
  const ip = clientIp(req);
  if (url.searchParams.has('key')) {
    if (refuseIfLocked(res, ip)) return;
    noteKey(ip, url.searchParams.get('key'));
  }

  // /test 送的是同一个 index.html，一个字都不差 —— 页面自己看地址栏，
  // 发现是 /test 就把所有请求打上 room=test，于是进的是那个内存房间
  if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/test') {
    fs.readFile(HTML_FILE, (err, buf) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('找不到 index.html，请把它和 server.js 放在同一个文件夹里。');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(buf);
    });
    return;
  }

  // 调试台。跟主页面完全分开的一页，只看不动：它不 join、不算在线人数，
  // 也没有任何能改到房间的按钮
  if (url.pathname === '/debug' || url.pathname === '/debug.html') {
    // 不在名单里的，连这一页有没有都不让知道
    if (!debugIpOk(req)) { res.writeHead(404); return res.end(); }
    fs.readFile(DEBUG_FILE, (err, buf) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('找不到 debug.html，请把它和 server.js 放在同一个文件夹里。');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(buf);
    });
    return;
  }

  // 验口令。?for=debug 验的是调试口令，其余（主页面登录）验房间口令
  if (url.pathname === '/check') {
    const forDebug = url.searchParams.get('for') === 'debug';
    const ok = forDebug ? debugKeyOk(url.searchParams.get('key'), req)
                        : keyOk(url.searchParams.get('key'));
    if (!ok) { res.writeHead(401, { 'Cache-Control': 'no-store' }); return res.end(); }
    // 主页面登录时顺带验名字，口令对了才告诉对方名字对不对
    let name;
    if (!forDebug && url.searchParams.has('name')) {
      name = allowedName(url.searchParams.get('name'));
      if (name === null) { res.writeHead(403, { 'Cache-Control': 'no-store' }); return res.end(); }
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, version: VERSION, name }));
  }

  // 调试台的 curl 版，认调试口令
  //   curl "http://localhost:8787/who?key=你的调试口令"
  if (url.pathname === '/who') {
    if (!debugKeyOk(url.searchParams.get('key'), req)) { res.writeHead(401); return res.end(); }
    const room = roomOf(url.searchParams.get('room'));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      服务端版本: VERSION,
      房间: room.name,
      连接数: room.clients.size,
      上限: MAX_CLIENTS,
      连接: connInfo(room).map(c => ({
        名字: c.name,
        id: c.id,
        设备: c.dev || '（没报）',
        入口: c.host,
        来源: c.ip,
        浏览器: c.ua,
        页面版本: c.ver || '（没报，是旧页面）',
        已连接秒数: c.sinceSec,
        静默秒数: c.idleSec,
        挂着请求: c.waiting,
      })),
      攒着的心跳: room.store.stash.hearts,
      攒着的纸条: room.store.stash.notes.length,
      聊天记录天数: historyDates().length,
      曲目数: musicList().length,
      照片数: photoList(room).length,
      正在放: room.music ? room.music.name + '（' + Math.round((Date.now() - room.music.startedAt) / 1000) + ' 秒）' : '（没放）',
    }, null, 2));
  }

  // 服务端此刻的全貌，给 /debug 用，认调试口令。纯读，调它不会改变任何东西
  //   curl "http://localhost:8787/state?key=你的调试口令"
  if (url.pathname === '/state') {
    if (!debugKeyOk(url.searchParams.get('key'), req)) { res.writeHead(401); return res.end(); }
    const room = roomOf(url.searchParams.get('room'));
    const store = room.store;
    const now = Date.now();
    let data = null;
    try {
      if (room.persist) {
        const st = fs.statSync(DATA_FILE);
        data = { bytes: st.size, savedAt: human(st.mtimeMs) };
      }
    } catch (e) { /* 还没落过盘 */ }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      version: VERSION,
      room: room.name,
      persist: room.persist,
      bot: !!room.bot,
      now,
      nowText: human(now),
      uptimeSec: Math.round((now - bootAt) / 1000),
      node: process.version,
      rssBytes: process.memoryUsage().rss,
      port: Number(PORT),
      config: {
        maxClients: MAX_CLIENTS, syncWindow: SYNC_WINDOW, maxNote: MAX_NOTE,
        maxStashNotes: MAX_STASH_NOTES, holdMs: HOLD_MS,
        clientTimeout: CLIENT_TIMEOUT, msgCap: MSG_CAP,
        failMax: FAIL_MAX, failWindow: FAIL_WINDOW, lockBase: LOCK_BASE,
      },
      // 口令错过的 IP：正锁着的，和最近错过但还没到次数的
      keyGuard: [...guard]
        .filter(([, g]) => g.until > now || g.fails.some(t => now - t < FAIL_WINDOW))
        .map(([ip, g]) => ({
          ip,
          lockedSec: Math.max(0, Math.round((g.until - now) / 1000)),
          recentFails: g.fails.filter(t => now - t < FAIL_WINDOW).length,
          strikes: g.strikes,
          lastText: human(g.last),
        }))
        .sort((a, b) => b.lockedSec - a.lockedSec || b.recentFails - a.recentFails),
      clients: connInfo(room),
      // 被顶掉的连接还记着一小会儿，「怎么又多出一台」多半得看这里
      evicted: [...room.evicted].map(([id, e]) => ({ id, why: e.why, agoSec: Math.round((now - e.t) / 1000) })),
      lastTap: room.lastTap ? { name: room.lastTap.name, agoMs: now - room.lastTap.t } : null,
      stats: stats(room),
      byName: store.byName,
      day: store.day,
      stash: {
        hearts: store.stash.hearts,
        notes: store.stash.notes.map(n => ({ t: n.t, time: human(n.t), name: n.name, text: n.text })),
      },
      historyDates: room.persist ? historyDates() : [],
      tracks: musicList(),
      music: musicState(room),
      data,
    }));
  }

  // 曲目清单
  if (url.pathname === '/music/list') {
    if (!keyOk(url.searchParams.get('key'))) { res.writeHead(401); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ tracks: musicList() }));
  }

  // 放一首。<audio> 加不了请求头，口令只能跟在网址上
  if (url.pathname === '/music/file' && (req.method === 'GET' || req.method === 'HEAD')) {
    if (!keyOk(url.searchParams.get('key'))) { res.writeHead(401); return res.end(); }
    const name = url.searchParams.get('name') || '';
    // 拿清单当白名单，../ 之类的路径穿越一并挡掉
    if (!musicList().includes(name)) { res.writeHead(404); return res.end(); }
    return sendMusic(req, res, path.join(MUSIC_DIR, name));
  }

  // 上传一张照片。body 就是图片本身；存到谁名下看的是连接 id 对应的名字，不收自报的名字
  if (url.pathname === '/photo/upload' && req.method === 'POST') {
    if (!keyOk(url.searchParams.get('key'))) { res.writeHead(401); return res.end(); }
    const room = roomOf(url.searchParams.get('room'));
    const upId = url.searchParams.get('id') || '';
    const c = [...room.clients].find(x => x.id === upId && !x.bot);
    if (!c) { res.writeHead(room.evicted.has(upId) ? 409 : 410); return res.end(); }
    if (Number(req.headers['content-length']) > PHOTO_MAX_BYTES) { res.writeHead(413); return res.end(); }

    const buf = await readRaw(req, PHOTO_MAX_BYTES);
    if (!buf) { res.writeHead(413); return res.end(); }
    const ext = sniffImage(buf);
    if (!ext) { res.writeHead(415); return res.end(); }
    if (!pathPartOk(c.name)) { res.writeHead(400); return res.end(); }
    if (photoList(room).filter(p => p.owner === c.name).length >= PHOTO_MAX_PER_NAME) {
      res.writeHead(507); return res.end();
    }
    c.seen = Date.now();

    const owner = c.name;
    const file = Date.now() + '-' + crypto.randomBytes(3).toString('hex') + ext;
    const done = () => {
      photoAnnounce(room, { owner, file });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ owner, file }));
    };

    if (!room.persist) {
      room.photos.set(owner + '/' + file, { owner, file, buf, type: PHOTO_TYPES[ext] });
      if (room.photos.size > PHOTO_TEST_MAX) room.photos.delete(room.photos.keys().next().value);
      return done();
    }
    const dir = path.join(PHOTO_DIR, owner);
    return fs.mkdir(dir, { recursive: true }, err => {
      if (err) { res.writeHead(500); return res.end(); }
      fs.writeFile(path.join(dir, file), buf, err2 => {
        if (err2) { res.writeHead(500); return res.end(); }
        done();
      });
    });
  }

  // 取一张照片。<img> 加不了请求头，口令跟音乐一样跟在网址上。
  // 房间口令和调试口令都认：调试台要拿这个接口画缩略图，它手里只有调试口令
  if (url.pathname === '/photo/file' && (req.method === 'GET' || req.method === 'HEAD')) {
    const picKey = url.searchParams.get('key');
    if (!keyOk(picKey) && !debugKeyOk(picKey, req)) { res.writeHead(401); return res.end(); }
    const room = roomOf(url.searchParams.get('room'));
    const owner = url.searchParams.get('owner') || '';
    const file = url.searchParams.get('file') || '';
    // 两段都过一遍白名单式的检查，../ 之类的路径穿越进不来
    if (!pathPartOk(owner) || !photoFileOk(file)) { res.writeHead(404); return res.end(); }
    const head = {
      'Content-Type': PHOTO_TYPES[path.extname(file).toLowerCase()],
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    };

    const mem = room.photos.get(owner + '/' + file);
    if (mem) {
      head['Content-Length'] = mem.buf.length;
      res.writeHead(200, head);
      return res.end(req.method === 'HEAD' ? undefined : mem.buf);
    }
    const fp = path.join(PHOTO_DIR, owner, file);
    return fs.stat(fp, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404); return res.end(); }
      head['Content-Length'] = st.size;
      res.writeHead(200, head);
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(fp);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    });
  }

  // 所有人的照片，给 /debug 用，认调试口令。按人分组，带大小和时间
  //   curl "http://localhost:8787/photos?key=你的调试口令"
  if (url.pathname === '/photos') {
    if (!debugKeyOk(url.searchParams.get('key'), req)) { res.writeHead(401); return res.end(); }
    const room = roomOf(url.searchParams.get('room'));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(photoDetail(room)));
  }

  // 调试台删照片：不分是谁的都能删，带 all=1 就把那个人的一次清干净。
  // 页面上那个删除只能删自己的（走 ws 的 photo/delete），这儿是另一回事，所以认调试口令
  //   curl -X POST "http://localhost:8787/photo/remove?key=你的调试口令&owner=名字&file=xxx.jpg"
  //   curl -X POST "http://localhost:8787/photo/remove?key=你的调试口令&owner=名字&all=1"
  if (url.pathname === '/photo/remove' && req.method === 'POST') {
    if (!debugKeyOk(url.searchParams.get('key'), req)) { res.writeHead(401); return res.end(); }
    const owner = url.searchParams.get('owner') || '';
    const file = url.searchParams.get('file') || '';
    const all = url.searchParams.get('all') === '1';
    if (!pathPartOk(owner) || (!all && !photoFileOk(file))) { res.writeHead(400); return res.end(); }

    let gone = 0;
    // 先收内存里那份（test 房间传的）
    for (const room of rooms) {
      for (const [key, p] of [...room.photos]) {
        if (p.owner === owner && (all || p.file === file) && room.photos.delete(key)) gone += 1;
      }
    }
    // 再收磁盘上那份。只动认得出的图片，手动放进那个文件夹的别的东西不碰
    const dir = path.join(PHOTO_DIR, owner);
    let files = [file];
    if (all) {
      try { files = fs.readdirSync(dir).filter(photoFileOk); } catch (e) { files = []; }
    }
    for (const f of files) {
      try { fs.unlinkSync(path.join(dir, f)); gone += 1; } catch (e) {}
    }
    if (all) { try { fs.rmdirSync(dir); } catch (e) {} }   // 空了顺手把文件夹也收掉，里头还有别的就留着

    if (gone) photoAnnounceAll();               // 两个房间的页面当场换成新清单
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, gone }));
  }

  // 访问记录，给 /debug 用，认调试口令。不带 date 给日期清单，带 date 给那天的汇总和明细
  //   curl "http://localhost:8787/access?key=你的调试口令"
  //   curl "http://localhost:8787/access?key=你的调试口令&date=20260917"
  if (url.pathname === '/access') {
    if (!debugKeyOk(url.searchParams.get('key'), req)) { res.writeHead(401); return res.end(); }
    const dates = accessDates();
    const date = url.searchParams.get('date');
    let body = { dates };
    if (date) {
      const got = accessRead(date);
      if (got === null) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end(); }
      body = Object.assign({ date, dates }, got);
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(body));
  }

  // 聊天记录，给 /debug 用，认调试口令。不带 date 给日期清单，带 date 给那天的全部纸条
  //   curl "http://localhost:8787/history?key=你的调试口令"
  //   curl "http://localhost:8787/history?key=你的调试口令&date=20260727"
  if (url.pathname === '/history') {
    if (!debugKeyOk(url.searchParams.get('key'), req)) { res.writeHead(401); return res.end(); }
    const dates = historyDates();
    const date = url.searchParams.get('date');
    let body;
    if (!date) {
      body = { dates };
    } else {
      const notes = historyRead(date);
      if (notes === null) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end(); }
      body = { date, dates, notes };
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(body));
  }

  //   curl -X POST "http://localhost:8787/reset?key=你的口令"
  if (url.pathname === '/reset' && req.method === 'POST') {
    if (!keyOk(url.searchParams.get('key'))) { res.writeHead(401); return res.end(); }
    const room = roomOf(url.searchParams.get('room'));
    room.store = emptyStore();
    save(room);
    broadcast(room, 'presence', presence(room));
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end((room.persist ? '' : 'test 房间的') + '统计已清零');
  }

  // 一键同频模式：往 test 房间叫来／送走那个假 TA。真房间不给动
  //   curl -X POST "http://localhost:8787/bot?key=你的口令&room=test&on=1"
  if (url.pathname === '/bot' && req.method === 'POST') {
    if (!keyOk(url.searchParams.get('key'))) { res.writeHead(401); return res.end(); }
    const room = roomOf(url.searchParams.get('room'));
    if (room.persist) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('假 TA 只能在 test 房间里叫');
    }
    const on = url.searchParams.get('on') !== '0';
    if (on) botOn(room); else botOff(room);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ bot: !!room.bot, name: BOT_NAME }));
  }

  // 进房间，拿一个连接 id
  if (url.pathname === '/join' && req.method === 'POST') {
    if (!keyOk(url.searchParams.get('key'))) { res.writeHead(401); return res.end(); }
    const room = roomOf(url.searchParams.get('room'));
    const name = allowedName(url.searchParams.get('name'));
    if (name === null) { res.writeHead(403); return res.end(); }
    const client = admit(name, url.searchParams.get('dev'),
                         req, url.searchParams.get('ver'), room);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ id: client.id, version: VERSION, room: room.name }));
  }

  // 取消息。队列有货就立刻回，没有就把请求挂住，等到有消息或超时
  if (url.pathname === '/poll') {
    if (!keyOk(url.searchParams.get('key'))) { res.writeHead(401); return res.end(); }
    const room = roomOf(url.searchParams.get('room'));
    const pollId = url.searchParams.get('id');
    const c = [...room.clients].find(x => x.id === pollId);
    if (!c) {
      // 被顶掉的，明说一声，别让它闷头重连。
      // 队列里那条 evicted 多半已经随着连接一起丢了，所以这里要把原因一并带上
      if (room.evicted.has(pollId)) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify([{ ev: 'evicted', data: { why: room.evicted.get(pollId).why } }]));
      }
      res.writeHead(410); return res.end();             // 服务端不认识你了，重新 join
    }

    c.seen = Date.now();
    // 同一个客户端如果有旧的挂起请求，先放掉
    if (c.waiting) { try { c.waiting.writeHead(204); c.waiting.end(); } catch (e) {} }
    clearTimeout(c.waitTimer);

    c.waiting = res;
    c.waitTimer = setTimeout(() => {
      if (c.waiting !== res) return;
      c.waiting = null;
      try {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('[]');
      } catch (e) {}
    }, HOLD_MS);

    req.on('close', () => { if (c.waiting === res) { c.waiting = null; clearTimeout(c.waitTimer); } });
    flush(c);
    return;
  }

  // 发消息
  if (url.pathname === '/send' && req.method === 'POST') {
    const data = await readBody(req, 4000);
    if (refuseIfLocked(res, ip)) return;
    noteKey(ip, data.key);
    if (!keyOk(data.key)) { res.writeHead(401); return res.end(); }
    const room = roomOf(data.room);
    const sendId = String(data.id || '');
    const c = [...room.clients].find(x => x.id === sendId);
    // 被顶掉的连接不给 410，不然它会重新 join，把顶掉它的那个又顶回去
    if (!c) { res.writeHead(room.evicted.has(sendId) ? 409 : 410); return res.end(); }
    onMessage(c, data);
    res.writeHead(204);
    return res.end();
  }

  // 主动离开（关页面时用 sendBeacon 打一枪）
  if (url.pathname === '/leave' && req.method === 'POST') {
    const data = await readBody(req, 500);
    if (refuseIfLocked(res, ip)) return;
    noteKey(ip, data.key);
    if (keyOk(data.key)) {
      const room = roomOf(data.room);
      const c = [...room.clients].find(x => x.id === String(data.id || ''));
      if (c) { drop(c); announce(room); }
    }
    res.writeHead(204);
    return res.end();
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('没有这个地址');
});

// 启动时检查一下 index.html 的版本对不对得上，
// 省得跑起来之后才在浏览器里发现前后端不是一套
function checkFrontendVersion() {
  try {
    const html = fs.readFileSync(HTML_FILE, 'utf8');
    const m = /const VERSION = '([^']+)'/.exec(html);
    if (!m) return '  ⚠ index.html 里找不到版本号';
    if (m[1] !== VERSION) {
      return '  ⚠ index.html 是 ' + m[1] + '，server.js 是 ' + VERSION + '，请一起更新';
    }
    return null;
  } catch (e) {
    return '  ⚠ 读不到 index.html';
  }
}

server.listen(PORT, '0.0.0.0', () => {
  const lan = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) lan.push(n.address);
    }
  }
  console.log('');
  console.log('  Feel My Heartbeat  Version ' + VERSION);
  console.log('  ─────────────────────────────');
  console.log('  本机打开：  http://localhost:' + PORT);
  lan.forEach(ip => console.log('  同一网络：  http://' + ip + ':' + PORT));
  console.log('  ─────────────────────────────');
  console.log('  累计心跳：' + real.store.total + ' 次    同频：' + real.store.syncs + ' 次');
  const tracks = musicList().length;
  console.log('  同在时的音乐：' + (tracks ? tracks + ' 首' : '还没有，往 music/ 里放几个音频文件'));
  console.log('  照片：' + photoList(real).length + ' 张');
  const vwarn = checkFrontendVersion();
  if (vwarn) { console.log(''); console.log(vwarn); }
  if (ROOM_KEY === 'change-me') {
    console.log('');
    console.log('  ⚠ 还在用默认口令：ROOM_KEY=你们俩的暗号 node server.js');
  }
  if (!DEBUG_KEY) {
    console.log('');
    console.log('  ⚠ 没设 DEBUG_KEY，/debug 调试台进不去（.env 里加一行 DEBUG_KEY=…）');
  } else if (DEBUG_KEY === ROOM_KEY) {
    console.log('');
    console.log('  ⚠ DEBUG_KEY 和 ROOM_KEY 一样，调试台等于没单独上锁');
  }
  console.log('  允许的名字：' + (NAMES.length ? NAMES.join(', ') : '不限（.env 里加一行 NAMES=… 可以限定）'));
  if (DEBUG_KEY) console.log('  调试台放行的 IP：' + (DEBUG_IPS.length ? DEBUG_IPS.join(', ') + '，以及本机' : '只有本机'));
  console.log('');
});
