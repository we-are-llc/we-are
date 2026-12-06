// セルフレジごっこ用 バーコード検索 中継 (Cloudflare Workers)
// 使い方:  https://<your-worker>.workers.dev/?jan=4549131276442
// 返り値:  {found:true, name, price, img, source}
// 任意の環境変数: YAHOO_APPID（Yahoo!ショッピング Client ID）, ALLOW_ORIGIN（例 https://we-re.net）

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const HDR = { 'User-Agent': UA, 'Accept-Language': 'ja,en;q=0.8', 'Accept': 'text/html,application/json;q=0.9,*/*;q=0.8' };

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = {
      'Access-Control-Allow-Origin': env.ALLOW_ORIGIN || '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });

    // 画像の中継（直リンク禁止のサイト対策）
    if (url.pathname === '/img') {
      const u = url.searchParams.get('u') || '';
      if (!/^https?:\/\//.test(u)) return new Response('bad', { status: 400, headers: cors });
      const r = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': new URL(u).origin + '/' }, cf: { cacheTtl: 604800 } });
      const h = new Headers(cors);
      h.set('Content-Type', r.headers.get('Content-Type') || 'image/jpeg');
      h.set('Cache-Control', 'public, max-age=604800');
      return new Response(r.body, { status: r.status, headers: h });
    }

    const jan = (url.searchParams.get('jan') || '').replace(/\D/g, '');
    if (!/^\d{8,14}$/.test(jan)) return json({ found: false, error: 'jan' }, cors, 400);

    const debug = url.searchParams.has('debug');      // ?jan=...&debug で 各ステップの結果を表示（キャッシュ無視）
    const cache = caches.default;
    const key = new Request(url.origin + '/?jan=' + jan);
    if (!debug) {
      const hit = await cache.match(key);
      if (hit) { const h = new Headers(hit.headers); for (const k in cors) h.set(k, cors[k]); return new Response(hit.body, { headers: h }); }
    }

    let r = null;
    const log = [];
    const steps = [
      ['yahoo', () => env.YAHOO_APPID ? yahoo(jan, env.YAHOO_APPID) : null],
      ['daiso', () => daiso(jan, log)],
      ['yahoojp', () => webSearch(jan, yahoojp, log)],
      ['bing', () => webSearch(jan, bing, log)],
      ['ddg', () => webSearch(jan, ddg, log)],
    ];
    for (const [nm, s] of steps) {
      try { r = await s(); } catch (e) { r = null; log.push(nm + ' error ' + e.message); }
      log.push(nm + ': ' + (r && r.name ? 'OK ' + r.name : 'none'));
      if (r && r.name) break;
    }
    if (r && r.img) r.img = url.origin + '/img?u=' + encodeURIComponent(r.img);
    const body = r && r.name ? { found: true, ...r } : { found: false };
    if (debug) body.log = log;
    const resp = json(body, cors, 200, body.found ? 604800 : 0);
    if (body.found) {                                   // 見つかった結果は7日保存（debugでも保存。見つからなかった結果は保存しない）
      const save = json({ ...body, log: undefined }, cors, 200, 604800);
      ctx.waitUntil(cache.put(key, save));
    }
    return resp;
  },
};

function json(o, cors, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(o), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=' + maxAge },
  });
}

/* 1) Yahoo!ショッピング（サーバー側から呼ぶのでCORSの心配なし） */
async function yahoo(jan, appid) {
  const r = await fetch('https://shopping.yahooapis.jp/ShoppingWebService/V3/itemSearch?appid=' + encodeURIComponent(appid) + '&jan_code=' + jan + '&results=10&image_size=300');
  if (!r.ok) return null;
  const j = await r.json();
  let hs = (j.hits || []).filter(h => h.price > 0);
  const single = hs.filter(h => !/セット|ケース|まとめ買い|×\s*\d|\d+\s*個セット/.test(h.name || ''));
  if (single.length) hs = single;
  if (!hs.length) return null;
  const ps = hs.map(h => h.price).sort((a, b) => a - b);
  const h = hs[0];
  return { name: clean(h.name), price: ps[Math.floor((ps.length - 1) / 3)], img: (h.exImage && h.exImage.url) || (h.image && h.image.medium) || '', source: 'yahoo' };
}

/* 2) ダイソーネットストア（Shopify: /products/<JAN>.json） */
async function daiso(jan, log) {
  for (const host of ['jpbulk.daisonet.com', 'jp.daisonet.com']) {
    try {
      let r = await fetch('https://' + host + '/products/' + jan + '.json', { headers: { ...HDR, Accept: 'application/json' }, redirect: 'follow' });
      for (let i = 0; r.status === 429 && i < 3; i++) {   // 混雑で断られたら 1秒→2秒→4秒 待って やりなおす
        log.push(host + ' 429 → ' + (1 << i) + '秒まって再試行');
        await new Promise(ok => setTimeout(ok, 1000 * (1 << i)));
        r = await fetch('https://' + host + '/products/' + jan + '.json?_=' + Date.now(), { headers: { ...HDR, Accept: 'application/json' }, redirect: 'follow' });
      }
      const txt = await r.text();
      log.push(host + ' ' + r.status + ' ' + txt.slice(0, 60).replace(/\s+/g, ' '));
      if (!r.ok) continue;
      const p = JSON.parse(txt).product;          // HTMLが返ってきたら ここで失敗 → 次のホストへ
      if (!p || !p.title) continue;
      const price = Math.round(parseFloat((p.variants && p.variants[0] && p.variants[0].price) || '0'));
      const img = (p.image && p.image.src) || (p.images && p.images[0] && p.images[0].src) || '';
      const title = p.title.normalize('NFKC').replace(/\s*\d+\s*P$/i, '');
      return { name: clean(title), price: price || null, img, source: 'daiso:' + host };
    } catch (e) { log.push(host + ' error ' + e.message); }
  }
  return null;
}

/* 3) ふつうのWeb検索（Google検索に打ち込むのと同じ発想） */
async function bing(jan) {
  const r = await fetch('https://www.bing.com/search?q=' + jan + '&setlang=ja&cc=JP&mkt=ja-JP', { headers: HDR });
  const html = await r.text();
  const out = [];
  const re = /<li class="b_algo"[\s\S]*?<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<p[^>]*>([\s\S]*?)<\/p>|<\/li>)/g;
  let m;
  while ((m = re.exec(html)) && out.length < 8) out.push({ url: bingUrl(decode(m[1])), title: strip(m[2]), snip: strip(m[3] || '') });
  return out;
}
function bingUrl(u) {            // https://www.bing.com/ck/a?...&u=a1<base64url>... → 元のURL
  const m = /[?&]u=a1([^&]+)/.exec(u);
  if (!m) return u;
  try { return atob(m[1].replace(/-/g, '+').replace(/_/g, '/')); } catch (e) { return u; }
}
/* Yahoo! JAPAN 検索（中身はGoogleの検索結果に近い） */
async function yahoojp(jan) {
  const r = await fetch('https://search.yahoo.co.jp/search?p=' + jan + '&ei=UTF-8', { headers: HDR });
  const html = await r.text();
  const out = [];
  const re = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]{0,600}?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) && out.length < 10) {
    const u = decode(m[1]);
    if (/yahoo\.co\.jp|yimg\.jp|yahoo\.com/.test(new URL(u).hostname)) continue;
    if (!/<h3/i.test(m[2])) continue;
    const title = strip(m[2].replace(/[\s\S]*?<h3[^>]*>/i, '').replace(/<\/h3>[\s\S]*/i, ''));
    const snip = strip(html.slice(re.lastIndex, re.lastIndex + 2500)).slice(0, 300);
    out.push({ url: u, title, snip });
  }
  return out;
}
async function ddg(jan) {
  const r = await fetch('https://html.duckduckgo.com/html/?q=' + jan + '&kl=jp-jp', { headers: HDR });
  const html = await r.text();
  const out = [];
  const re = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) && out.length < 8) {
    let u = decode(m[1]);
    const q = /uddg=([^&]+)/.exec(u); if (q) u = decodeURIComponent(q[1]);
    if (u.startsWith('//')) u = 'https:' + u;
    out.push({ url: u, title: strip(m[2]), snip: strip(m[3]) });
  }
  return out;
}

const SKIP = /jancode\.xyz|janken|barcode|gs1|search|wikipedia|youtube|twitter|x\.com|instagram|facebook|pinterest/i;

async function webSearch(jan, engine, log) {
  const all = await engine(jan);
  // バーコード番号が タイトル・説明・URL のどこかに入っている結果だけを使う（無関係なページをひろわない）
  const rs = all.filter(x => x.title && !SKIP.test(x.url) && (x.title + ' ' + x.snip + ' ' + x.url).replace(/[\s-]/g, '').includes(jan));
  log.push(engine.name + ' results ' + all.length + ' / JANを含む ' + rs.length + (all[0] ? ' / 1件目: ' + all[0].title.slice(0, 40) : ''));
  if (!rs.length) return null;
  const top = rs[0];
  // なまえ：「商品名 - ショップ名」「商品名｜ショップ名」の前半
  const name = clean(top.title.split(/\s[-–|｜]\s|｜|\s\|\s/)[0]);
  // ねだん：上位の結果に出てくる「〇〇円」「￥〇〇」のうち いちばん安いもの（まとめ売りより単品をとりやすい）
  const prices = [];
  for (const x of rs.slice(0, 5)) {
    const t = x.title + ' ' + x.snip;
    for (const m of t.matchAll(/(?:￥|¥)\s*([\d,]{2,7})|([\d,]{2,7})\s*円/g)) {
      const v = parseInt((m[1] || m[2]).replace(/,/g, ''), 10);
      if (v >= 10 && v <= 50000 && String(v) !== jan) prices.push(v);
    }
  }
  const price = prices.length ? Math.min(...prices) : null;
  // しゃしん：いちばん上のページの og:image
  let img = '';
  try {
    const r = await fetch(top.url, { headers: HDR, redirect: 'follow', cf: { cacheTtl: 86400 } });
    const html = (await r.text()).slice(0, 300000);
    const m = /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/i.exec(html)
           || /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/i.exec(html);
    if (m) img = new URL(decode(m[1]), top.url).href;
  } catch (e) {}
  return { name, price, img, source: engine.name, url: top.url };
}

function strip(s) { return decode(String(s).replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim(); }
function decode(s) {
  return String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&nbsp;/g, ' ');
}
function clean(s) {
  s = String(s).replace(/【[^】]*】|［[^］]*］|\[[^\]]*\]|＜[^＞]*＞|★|☆|◆|■|送料無料|ポイント\S*倍|あす楽|即納|JANコード[:：]?\s*\d+|\b\d{8,14}\b/g, ' ')
    .replace(/\s*[-–]\s*(ダイソーオンラインショップ|楽天市場|Amazon\.co\.jp|Yahoo!ショッピング|ヨドバシ.*|LOHACO.*)$/, '')
    .replace(/\s+/g, ' ').trim();
  return s.length > 32 ? s.slice(0, 32) + '…' : s;
}
