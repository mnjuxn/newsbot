// 본인 전용 실시간 주가 중계 서버 (Cloudflare Workers)
// 비밀값: KIS_APP_KEY, KIS_APP_SECRET, LIVE_PASSWORD
import { DurableObject } from "cloudflare:workers";

const CODES = ["005930"]; // 삼성전자
const REST = "https://openapi.koreainvestment.com:9443";
const SOCKET = "http://ops.koreainvestment.com:21000/tryitout"; // Workers는 ws 연결을 http로 시작
const TRADE = "H0UNCNT0"; // 실시간 체결가 (KRX+NXT 통합)

export default {
  async fetch(request, env) {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("ok");
    return env.LIVE.get(env.LIVE.idFromName("one")).fetch(request);
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kst = () => new Date(Date.now() + 9 * 3600e3).toISOString().replace(/[-:T]/g, "");
const send = (ws, data) => { try { ws.send(JSON.stringify(data)); } catch {} };

async function same(a, b) {
  const hash = async (t) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));
  const [x, y] = await Promise.all([hash(a), hash(b)]);
  return x.reduce((d, v, i) => d | (v ^ y[i]), 0) === 0;
}

export class Live extends DurableObject {
  clients = new Set();
  fails = [];
  upstream = null;
  connecting = false;
  cache = new Map();

  async fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    let authed = false;
    const timer = setTimeout(() => { if (!authed) server.close(4001, "timeout"); }, 10000);
    server.addEventListener("message", async (event) => {
      if (authed) return;
      let msg = {};
      try { msg = JSON.parse(event.data); } catch {}
      this.fails = this.fails.filter((t) => Date.now() - t < 600000);
      if (this.fails.length >= 10) return server.close(4002, "locked");
      const password = this.env.LIVE_PASSWORD || "";
      if (password.length < 8 || !CODES.includes(msg.code) || !(await same(String(msg.password), password))) {
        this.fails.push(Date.now());
        return server.close(4001, "denied");
      }
      authed = true;
      clearTimeout(timer);
      this.clients.add(server);
      try {
        send(server, { type: "history", ...(await this.history(msg.code)) });
        await this.connect();
      } catch (err) {
        send(server, { type: "error", text: String(err.message || err) });
      }
    });
    const bye = () => {
      this.clients.delete(server);
      if (!this.clients.size && this.upstream) { this.upstream.close(); this.upstream = null; }
    };
    server.addEventListener("close", bye);
    server.addEventListener("error", bye);
    return new Response(null, { status: 101, webSocket: client });
  }

  async post(path, body) {
    const res = await fetch((this.env.KIS_REST || REST) + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error("한투 인증 실패: " + (data.error_description || data.msg1 || res.status));
    return data;
  }

  async token() {
    const saved = await this.ctx.storage.get("token"); // 발급은 1분에 1번 제한이라 저장해 둠
    if (saved && saved.until > Date.now()) return saved.value;
    const data = await this.post("/oauth2/tokenP", {
      grant_type: "client_credentials", appkey: this.env.KIS_APP_KEY, appsecret: this.env.KIS_APP_SECRET,
    });
    const value = data.access_token;
    await this.ctx.storage.put("token", { value, until: Date.now() + (data.expires_in - 600) * 1000 });
    return value;
  }

  async get(path, tr, params) {
    const res = await fetch((this.env.KIS_REST || REST) + path + "?" + new URLSearchParams(params), {
      headers: {
        authorization: "Bearer " + (await this.token()), appkey: this.env.KIS_APP_KEY,
        appsecret: this.env.KIS_APP_SECRET, tr_id: tr, custtype: "P",
      },
    });
    const data = await res.json().catch(() => ({}));
    if (data.rt_cd !== "0") throw new Error("시세 조회 실패: " + (data.msg1 || res.status));
    return data;
  }

  history(code) {
    const hit = this.cache.get(code);
    if (hit && Date.now() - hit.at < 30000) return hit.data;
    const data = this.load(code);
    this.cache.set(code, { at: Date.now(), data });
    data.catch(() => this.cache.delete(code));
    return data;
  }

  async load(code) {
    const base = "/uapi/domestic-stock/v1/quotations/";
    const who = { FID_COND_MRKT_DIV_CODE: "UN", FID_INPUT_ISCD: code };
    const now = kst();
    const from = new Date(Date.now() - 200 * 86400e3).toISOString().slice(0, 10).replace(/-/g, "");
    const daily = await this.get(base + "inquire-daily-itemchartprice", "FHKST03010100", {
      ...who, FID_INPUT_DATE_1: from, FID_INPUT_DATE_2: now.slice(0, 8), FID_PERIOD_DIV_CODE: "D", FID_ORG_ADJ_PRC: "0",
    });
    const candle = (r, close) => [+r.stck_oprc, +r.stck_hgpr, +r.stck_lwpr, +r[close]];
    const day = daily.output2.filter((r) => r.stck_bsop_date)
      .map((r) => [r.stck_bsop_date, ...candle(r, "stck_clpr"), +r.acml_vol]).reverse();

    const minute = new Map(); // 분봉은 한 번에 30개씩이라 거슬러 올라감
    let hour = now.slice(8, 14) > "200000" ? "200000" : now.slice(8, 14);
    let date = "";
    for (let i = 0; i < 26; i++) {
      await sleep(80);
      const data = await this.get(base + "inquire-time-itemchartprice", "FHKST03010200", {
        ...who, FID_INPUT_HOUR_1: hour, FID_PW_DATA_INCU_YN: "N", FID_ETC_CLS_CODE: "",
      });
      const rows = data.output2.filter((r) => r.stck_cntg_hour);
      if (!rows.length) break;
      date = date || rows[0].stck_bsop_date;
      for (const r of rows) {
        if (r.stck_bsop_date === date) minute.set(r.stck_cntg_hour.slice(0, 4), [...candle(r, "stck_prpr"), +r.cntg_vol]);
      }
      const last = rows[rows.length - 1].stck_cntg_hour;
      const total = +last.slice(0, 2) * 60 + +last.slice(2, 4) - 1;
      const next = String(Math.floor(total / 60)).padStart(2, "0") + String(total % 60).padStart(2, "0") + "00";
      if (rows.length < 30 || next < "080000" || next >= hour) break;
      hour = next;
    }
    return { date, day, minute: [...minute].sort().map(([t, v]) => [t, ...v]) };
  }

  async connect() {
    if (this.upstream || this.connecting || !this.clients.size) return;
    this.connecting = true;
    try {
      const { approval_key } = await this.post("/oauth2/Approval", {
        grant_type: "client_credentials", appkey: this.env.KIS_APP_KEY, secretkey: this.env.KIS_APP_SECRET,
      });
      const res = await fetch(this.env.KIS_SOCKET || SOCKET, { headers: { Upgrade: "websocket" } });
      const ws = res.webSocket;
      if (!ws) throw new Error("실시간 서버 연결 실패: " + res.status);
      ws.accept();
      this.upstream = ws;
      ws.addEventListener("message", (event) => this.receive(ws, event.data));
      const lost = () => {
        if (this.upstream !== ws) return;
        this.upstream = null;
        this.broadcast({ type: "wait" });
        setTimeout(() => this.connect().catch((e) => this.broadcast({ type: "error", text: e.message })), 3000);
      };
      ws.addEventListener("close", lost);
      ws.addEventListener("error", lost);
      for (const code of CODES) {
        ws.send(JSON.stringify({
          header: { approval_key, custtype: "P", tr_type: "1", "content-type": "utf-8" },
          body: { input: { tr_id: TRADE, tr_key: code } },
        }));
      }
    } finally {
      this.connecting = false;
    }
  }

  receive(ws, raw) {
    if (raw[0] !== "0") {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg.header?.tr_id === "PINGPONG") ws.send(raw);
      else if (msg.body && msg.body.rt_cd !== "0") this.broadcast({ type: "error", text: msg.body.msg1 });
      return;
    }
    const [, tr, count, body] = raw.split("|");
    if (tr !== TRADE) return;
    const f = body.split("^");
    const size = f.length / +count; // 여러 체결이 한 번에 올 수 있음
    for (let i = 0; i < f.length; i += size) {
      // 2 현재가, 3 부호(4·5=하락), 4 전일대비, 5 등락률, 7~9 시·고·저, 12 체결량, 13 누적량, 33 영업일
      const down = f[i + 3] === "4" || f[i + 3] === "5";
      this.broadcast({
        type: "tick", code: f[i], time: f[i + 1], price: +f[i + 2],
        diff: (down ? -1 : 1) * Math.abs(+f[i + 4]), rate: (down ? -1 : 1) * Math.abs(+f[i + 5]),
        open: +f[i + 7], high: +f[i + 8], low: +f[i + 9], volume: +f[i + 12], total: +f[i + 13], date: f[i + 33],
      });
    }
  }

  broadcast(data) {
    for (const c of this.clients) send(c, data);
  }
}
