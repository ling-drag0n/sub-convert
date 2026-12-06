// 来源指纹见 ../reference/provenance.json；此模块是独立维护的产品源码。
//! otpauth 9.5.1 | (c) Héctor Molinero Fernández | MIT | https://github.com/hectorm/otpauth
//! noble-hashes 2.2.0 | (c) Paul Miller | MIT | https://github.com/paulmillr/noble-hashes
const el = e => {
  const t = new ArrayBuffer(8),
    n = new Uint8Array(t);
  let o = e;
  for (let i = 7; i >= 0 && o !== 0; i--) n[i] = o & 255, o -= n[i], o /= 256;
  return n;
};
function tl(e) {
  return e instanceof Uint8Array || ArrayBuffer.isView(e) && e.constructor.name === "Uint8Array" && "BYTES_PER_ELEMENT" in e && e.BYTES_PER_ELEMENT === 1;
}
function Rt(e, t = "") {
  if (typeof e != "number") {
    const n = t && `"${t}" `;
    throw new TypeError(`${n}expected number, got ${typeof e}`);
  }
  if (!Number.isSafeInteger(e) || e < 0) {
    const n = t && `"${t}" `;
    throw new RangeError(`${n}expected integer >= 0, got ${e}`);
  }
}
function $t(e, t, n = "") {
  const o = tl(e),
    i = e?.length;
  if (!o || t !== void 0) {
    const s = n && `"${n}" `,
      c = "",
      u = o ? `length=${i}` : `type=${typeof e}`,
      d = s + "expected Uint8Array" + c + ", got " + u;
    throw o ? new RangeError(d) : new TypeError(d);
  }
  return e;
}
function nl(e) {
  if (typeof e != "function" || typeof e.create != "function") throw new TypeError("Hash must wrapped by utils.createHasher");
  if (Rt(e.outputLen), Rt(e.blockLen), e.outputLen < 1) throw new Error('"outputLen" must be >= 1');
  if (e.blockLen < 1) throw new Error('"blockLen" must be >= 1');
}
function lt(e, t = !0) {
  if (e.destroyed) throw new Error("Hash instance has been destroyed");
  if (t && e.finished) throw new Error("Hash#digest() has already been called");
}
function mo(e, t) {
  $t(e, void 0, "digestInto() output");
  const n = t.outputLen;
  if (e.length < n) throw new RangeError('"digestInto() output" expected to be of length >=' + n);
}
function ol(e) {
  return new Uint32Array(e.buffer, e.byteOffset, Math.floor(e.byteLength / 4));
}
function xe(...e) {
  for (let t = 0; t < e.length; t++) e[t].fill(0);
}
function Nn(e) {
  return new DataView(e.buffer, e.byteOffset, e.byteLength);
}
function ye(e, t) {
  return e << 32 - t | e >>> t;
}
function qn(e, t) {
  return e << t | e >>> 32 - t >>> 0;
}
const il = new Uint8Array(new Uint32Array([287454020]).buffer)[0] === 68;
function al(e) {
  return e << 24 & 4278190080 | e << 8 & 16711680 | e >>> 8 & 65280 | e >>> 24 & 255;
}
function rl(e) {
  for (let t = 0; t < e.length; t++) e[t] = al(e[t]);
  return e;
}
const ai = il ? e => e : rl;
function dt(e, t = {}) {
  const n = (i, a) => e(a).update(i).digest(),
    o = e(void 0);
  return n.outputLen = o.outputLen, n.blockLen = o.blockLen, n.canXOF = o.canXOF, n.create = i => e(i), Object.assign(n, t), Object.freeze(n);
}
const Be = e => ({
  oid: Uint8Array.from([6, 9, 96, 134, 72, 1, 101, 3, 4, 2, e])
});
class ri {
  update(t) {
    return lt(this), this.iHash.update(t), this;
  }
  digestInto(t) {
    lt(this), mo(t, this), this.finished = !0;
    const n = t.subarray(0, this.outputLen);
    this.iHash.digestInto(n), this.oHash.update(n), this.oHash.digestInto(n), this.destroy();
  }
  digest() {
    const t = new Uint8Array(this.oHash.outputLen);
    return this.digestInto(t), t;
  }
  _cloneInto(t) {
    t || (t = Object.create(Object.getPrototypeOf(this), {}));
    const {
      oHash: n,
      iHash: o,
      finished: i,
      destroyed: a,
      blockLen: s,
      outputLen: c
    } = this;
    return t = t, t.finished = i, t.destroyed = a, t.blockLen = s, t.outputLen = c, t.oHash = n._cloneInto(t.oHash), t.iHash = o._cloneInto(t.iHash), t;
  }
  clone() {
    return this._cloneInto();
  }
  destroy() {
    this.destroyed = !0, this.oHash.destroy(), this.iHash.destroy();
  }
  constructor(t, n) {
    if (this.canXOF = !1, this.finished = !1, this.destroyed = !1, nl(t), $t(n, void 0, "key"), this.iHash = t.create(), typeof this.iHash.update != "function") throw new Error("Expected instance of class which extends utils.Hash");
    this.blockLen = this.iHash.blockLen, this.outputLen = this.iHash.outputLen;
    const o = this.blockLen,
      i = new Uint8Array(o);
    i.set(n.length > o ? t.create().update(n).digest() : n);
    for (let a = 0; a < i.length; a++) i[a] ^= 54;
    this.iHash.update(i), this.oHash = t.create();
    for (let a = 0; a < i.length; a++) i[a] ^= 106;
    this.oHash.update(i), xe(i);
  }
}
const si = (() => {
  const e = (t, n, o) => new ri(t, n).update(o).digest();
  return e.create = (t, n) => new ri(t, n), e;
})();
function Zi(e, t, n) {
  return e & t ^ ~e & n;
}
function Wi(e, t, n) {
  return e & t ^ e & n ^ t & n;
}
class bo {
  update(t) {
    lt(this), $t(t);
    const {
        view: n,
        buffer: o,
        blockLen: i
      } = this,
      a = t.length;
    for (let s = 0; s < a;) {
      const c = Math.min(i - this.pos, a - s);
      if (c === i) {
        const u = Nn(t);
        for (; i <= a - s; s += i) this.process(u, s);
        continue;
      }
      o.set(t.subarray(s, s + c), this.pos), this.pos += c, s += c, this.pos === i && (this.process(n, 0), this.pos = 0);
    }
    return this.length += t.length, this.roundClean(), this;
  }
  digestInto(t) {
    lt(this), mo(t, this), this.finished = !0;
    const {
      buffer: n,
      view: o,
      blockLen: i,
      isLE: a
    } = this;
    let {
      pos: s
    } = this;
    n[s++] = 128, xe(this.buffer.subarray(s)), this.padOffset > i - s && (this.process(o, 0), s = 0);
    for (let p = s; p < i; p++) n[p] = 0;
    o.setBigUint64(i - 8, BigInt(this.length * 8), a), this.process(o, 0);
    const c = Nn(t),
      u = this.outputLen;
    if (u % 4) throw new Error("_sha2: outputLen must be aligned to 32bit");
    const d = u / 4,
      f = this.get();
    if (d > f.length) throw new Error("_sha2: outputLen bigger than state");
    for (let p = 0; p < d; p++) c.setUint32(4 * p, f[p], a);
  }
  digest() {
    const {
      buffer: t,
      outputLen: n
    } = this;
    this.digestInto(t);
    const o = t.slice(0, n);
    return this.destroy(), o;
  }
  _cloneInto(t) {
    t || (t = new this.constructor()), t.set(...this.get());
    const {
      blockLen: n,
      buffer: o,
      length: i,
      finished: a,
      destroyed: s,
      pos: c
    } = this;
    return t.destroyed = s, t.finished = a, t.length = i, t.pos = c, i % n && t.buffer.set(o), t;
  }
  clone() {
    return this._cloneInto();
  }
  constructor(t, n, o, i) {
    this.canXOF = !1, this.finished = !1, this.length = 0, this.pos = 0, this.destroyed = !1, this.blockLen = t, this.outputLen = n, this.padOffset = o, this.isLE = i, this.buffer = new Uint8Array(t), this.view = Nn(this.buffer);
  }
}
const Oe = Uint32Array.from([1779033703, 3144134277, 1013904242, 2773480762, 1359893119, 2600822924, 528734635, 1541459225]);
const Fe = Uint32Array.from([3238371032, 914150663, 812702999, 4144912697, 4290775857, 1750603025, 1694076839, 3204075428]);
const Y = Uint32Array.from([3418070365, 3238371032, 1654270250, 914150663, 2438529370, 812702999, 355462360, 4144912697, 1731405415, 4290775857, 2394180231, 1750603025, 3675008525, 1694076839, 1203062813, 3204075428]);
const Q = Uint32Array.from([1779033703, 4089235720, 3144134277, 2227873595, 1013904242, 4271175723, 2773480762, 1595750129, 1359893119, 2917565137, 2600822924, 725511199, 528734635, 4215389547, 1541459225, 327033209]);
const wt = Uint32Array.from([1732584193, 4023233417, 2562383102, 271733878, 3285377520]);
const Pe = new Uint32Array(80);
class sl extends bo {
  get() {
    const {
      A: t,
      B: n,
      C: o,
      D: i,
      E: a
    } = this;
    return [t, n, o, i, a];
  }
  set(t, n, o, i, a) {
    this.A = t | 0, this.B = n | 0, this.C = o | 0, this.D = i | 0, this.E = a | 0;
  }
  process(t, n) {
    for (let u = 0; u < 16; u++, n += 4) Pe[u] = t.getUint32(n, !1);
    for (let u = 16; u < 80; u++) Pe[u] = qn(Pe[u - 3] ^ Pe[u - 8] ^ Pe[u - 14] ^ Pe[u - 16], 1);
    let {
      A: o,
      B: i,
      C: a,
      D: s,
      E: c
    } = this;
    for (let u = 0; u < 80; u++) {
      let d, f;
      u < 20 ? (d = Zi(i, a, s), f = 1518500249) : u < 40 ? (d = i ^ a ^ s, f = 1859775393) : u < 60 ? (d = Wi(i, a, s), f = 2400959708) : (d = i ^ a ^ s, f = 3395469782);
      const p = qn(o, 5) + d + c + f + Pe[u] | 0;
      c = s, s = a, a = qn(i, 30), i = o, o = p;
    }
    o = o + this.A | 0, i = i + this.B | 0, a = a + this.C | 0, s = s + this.D | 0, c = c + this.E | 0, this.set(o, i, a, s, c);
  }
  roundClean() {
    xe(Pe);
  }
  destroy() {
    this.destroyed = !0, this.set(0, 0, 0, 0, 0), xe(this.buffer);
  }
  constructor() {
    super(64, 20, 8, !1), this.A = wt[0] | 0, this.B = wt[1] | 0, this.C = wt[2] | 0, this.D = wt[3] | 0, this.E = wt[4] | 0;
  }
}
const ll = dt(() => new sl());
const Kt = BigInt(2 ** 32 - 1);
const li = BigInt(32);
function cl(e, t = !1) {
  return t ? {
    h: Number(e & Kt),
    l: Number(e >> li & Kt)
  } : {
    h: Number(e >> li & Kt) | 0,
    l: Number(e & Kt) | 0
  };
}
function Xi(e, t = !1) {
  const n = e.length;
  let o = new Uint32Array(n),
    i = new Uint32Array(n);
  for (let a = 0; a < n; a++) {
    const {
      h: s,
      l: c
    } = cl(e[a], t);
    [o[a], i[a]] = [s, c];
  }
  return [o, i];
}
const ci = (e, t, n) => e >>> n;
const ui = (e, t, n) => e << 32 - n | t >>> n;
const ot = (e, t, n) => e >>> n | t << 32 - n;
const it = (e, t, n) => e << 32 - n | t >>> n;
const Zt = (e, t, n) => e << 64 - n | t >>> n - 32;
const Wt = (e, t, n) => e >>> n - 32 | t << 64 - n;
const ul = (e, t, n) => e << n | t >>> 32 - n;
const dl = (e, t, n) => t << n | e >>> 32 - n;
const pl = (e, t, n) => t << n - 32 | e >>> 64 - n;
const fl = (e, t, n) => e << n - 32 | t >>> 64 - n;
function Ee(e, t, n, o) {
  const i = (t >>> 0) + (o >>> 0);
  return {
    h: e + n + (i / 2 ** 32 | 0) | 0,
    l: i | 0
  };
}
const gl = (e, t, n) => (e >>> 0) + (t >>> 0) + (n >>> 0);
const hl = (e, t, n, o) => t + n + o + (e / 2 ** 32 | 0) | 0;
const ml = (e, t, n, o) => (e >>> 0) + (t >>> 0) + (n >>> 0) + (o >>> 0);
const bl = (e, t, n, o, i) => t + n + o + i + (e / 2 ** 32 | 0) | 0;
const _l = (e, t, n, o, i) => (e >>> 0) + (t >>> 0) + (n >>> 0) + (o >>> 0) + (i >>> 0);
const vl = (e, t, n, o, i, a) => t + n + o + i + a + (e / 2 ** 32 | 0) | 0;
const yl = Uint32Array.from([1116352408, 1899447441, 3049323471, 3921009573, 961987163, 1508970993, 2453635748, 2870763221, 3624381080, 310598401, 607225278, 1426881987, 1925078388, 2162078206, 2614888103, 3248222580, 3835390401, 4022224774, 264347078, 604807628, 770255983, 1249150122, 1555081692, 1996064986, 2554220882, 2821834349, 2952996808, 3210313671, 3336571891, 3584528711, 113926993, 338241895, 666307205, 773529912, 1294757372, 1396182291, 1695183700, 1986661051, 2177026350, 2456956037, 2730485921, 2820302411, 3259730800, 3345764771, 3516065817, 3600352804, 4094571909, 275423344, 430227734, 506948616, 659060556, 883997877, 958139571, 1322822218, 1537002063, 1747873779, 1955562222, 2024104815, 2227730452, 2361852424, 2428436474, 2756734187, 3204031479, 3329325298]);
const Ne = new Uint32Array(64);
class Yi extends bo {
  get() {
    const {
      A: t,
      B: n,
      C: o,
      D: i,
      E: a,
      F: s,
      G: c,
      H: u
    } = this;
    return [t, n, o, i, a, s, c, u];
  }
  set(t, n, o, i, a, s, c, u) {
    this.A = t | 0, this.B = n | 0, this.C = o | 0, this.D = i | 0, this.E = a | 0, this.F = s | 0, this.G = c | 0, this.H = u | 0;
  }
  process(t, n) {
    for (let p = 0; p < 16; p++, n += 4) Ne[p] = t.getUint32(n, !1);
    for (let p = 16; p < 64; p++) {
      const g = Ne[p - 15],
        h = Ne[p - 2],
        b = ye(g, 7) ^ ye(g, 18) ^ g >>> 3,
        m = ye(h, 17) ^ ye(h, 19) ^ h >>> 10;
      Ne[p] = m + Ne[p - 7] + b + Ne[p - 16] | 0;
    }
    let {
      A: o,
      B: i,
      C: a,
      D: s,
      E: c,
      F: u,
      G: d,
      H: f
    } = this;
    for (let p = 0; p < 64; p++) {
      const g = ye(c, 6) ^ ye(c, 11) ^ ye(c, 25),
        h = f + g + Zi(c, u, d) + yl[p] + Ne[p] | 0,
        m = (ye(o, 2) ^ ye(o, 13) ^ ye(o, 22)) + Wi(o, i, a) | 0;
      f = d, d = u, u = c, c = s + h | 0, s = a, a = i, i = o, o = h + m | 0;
    }
    o = o + this.A | 0, i = i + this.B | 0, a = a + this.C | 0, s = s + this.D | 0, c = c + this.E | 0, u = u + this.F | 0, d = d + this.G | 0, f = f + this.H | 0, this.set(o, i, a, s, c, u, d, f);
  }
  roundClean() {
    xe(Ne);
  }
  destroy() {
    this.destroyed = !0, this.set(0, 0, 0, 0, 0, 0, 0, 0), xe(this.buffer);
  }
  constructor(t) {
    super(64, t, 8, !1);
  }
}
class wl extends Yi {
  constructor() {
    super(32), this.A = Oe[0] | 0, this.B = Oe[1] | 0, this.C = Oe[2] | 0, this.D = Oe[3] | 0, this.E = Oe[4] | 0, this.F = Oe[5] | 0, this.G = Oe[6] | 0, this.H = Oe[7] | 0;
  }
}
class xl extends Yi {
  constructor() {
    super(28), this.A = Fe[0] | 0, this.B = Fe[1] | 0, this.C = Fe[2] | 0, this.D = Fe[3] | 0, this.E = Fe[4] | 0, this.F = Fe[5] | 0, this.G = Fe[6] | 0, this.H = Fe[7] | 0;
  }
}
const Qi = Xi(["0x428a2f98d728ae22", "0x7137449123ef65cd", "0xb5c0fbcfec4d3b2f", "0xe9b5dba58189dbbc", "0x3956c25bf348b538", "0x59f111f1b605d019", "0x923f82a4af194f9b", "0xab1c5ed5da6d8118", "0xd807aa98a3030242", "0x12835b0145706fbe", "0x243185be4ee4b28c", "0x550c7dc3d5ffb4e2", "0x72be5d74f27b896f", "0x80deb1fe3b1696b1", "0x9bdc06a725c71235", "0xc19bf174cf692694", "0xe49b69c19ef14ad2", "0xefbe4786384f25e3", "0x0fc19dc68b8cd5b5", "0x240ca1cc77ac9c65", "0x2de92c6f592b0275", "0x4a7484aa6ea6e483", "0x5cb0a9dcbd41fbd4", "0x76f988da831153b5", "0x983e5152ee66dfab", "0xa831c66d2db43210", "0xb00327c898fb213f", "0xbf597fc7beef0ee4", "0xc6e00bf33da88fc2", "0xd5a79147930aa725", "0x06ca6351e003826f", "0x142929670a0e6e70", "0x27b70a8546d22ffc", "0x2e1b21385c26c926", "0x4d2c6dfc5ac42aed", "0x53380d139d95b3df", "0x650a73548baf63de", "0x766a0abb3c77b2a8", "0x81c2c92e47edaee6", "0x92722c851482353b", "0xa2bfe8a14cf10364", "0xa81a664bbc423001", "0xc24b8b70d0f89791", "0xc76c51a30654be30", "0xd192e819d6ef5218", "0xd69906245565a910", "0xf40e35855771202a", "0x106aa07032bbd1b8", "0x19a4c116b8d2d0c8", "0x1e376c085141ab53", "0x2748774cdf8eeb99", "0x34b0bcb5e19b48a8", "0x391c0cb3c5c95a63", "0x4ed8aa4ae3418acb", "0x5b9cca4f7763e373", "0x682e6ff3d6b2b8a3", "0x748f82ee5defb2fc", "0x78a5636f43172f60", "0x84c87814a1f0ab72", "0x8cc702081a6439ec", "0x90befffa23631e28", "0xa4506cebde82bde9", "0xbef9a3f7b2c67915", "0xc67178f2e372532b", "0xca273eceea26619c", "0xd186b8c721c0c207", "0xeada7dd6cde0eb1e", "0xf57d4f7fee6ed178", "0x06f067aa72176fba", "0x0a637dc5a2c898a6", "0x113f9804bef90dae", "0x1b710b35131c471b", "0x28db77f523047d84", "0x32caab7b40c72493", "0x3c9ebe0a15c9bebc", "0x431d67c49c100d4c", "0x4cc5d4becb3e42b6", "0x597f299cfc657e2a", "0x5fcb6fab3ad6faec", "0x6c44198c4a475817"].map(e => BigInt(e)));
const Sl = Qi[0];
const kl = Qi[1];
const qe = new Uint32Array(80);
const De = new Uint32Array(80);
class ea extends bo {
  get() {
    const {
      Ah: t,
      Al: n,
      Bh: o,
      Bl: i,
      Ch: a,
      Cl: s,
      Dh: c,
      Dl: u,
      Eh: d,
      El: f,
      Fh: p,
      Fl: g,
      Gh: h,
      Gl: b,
      Hh: m,
      Hl: _
    } = this;
    return [t, n, o, i, a, s, c, u, d, f, p, g, h, b, m, _];
  }
  set(t, n, o, i, a, s, c, u, d, f, p, g, h, b, m, _) {
    this.Ah = t | 0, this.Al = n | 0, this.Bh = o | 0, this.Bl = i | 0, this.Ch = a | 0, this.Cl = s | 0, this.Dh = c | 0, this.Dl = u | 0, this.Eh = d | 0, this.El = f | 0, this.Fh = p | 0, this.Fl = g | 0, this.Gh = h | 0, this.Gl = b | 0, this.Hh = m | 0, this.Hl = _ | 0;
  }
  process(t, n) {
    for (let w = 0; w < 16; w++, n += 4) qe[w] = t.getUint32(n), De[w] = t.getUint32(n += 4);
    for (let w = 16; w < 80; w++) {
      const x = qe[w - 15] | 0,
        C = De[w - 15] | 0,
        q = ot(x, C, 1) ^ ot(x, C, 8) ^ ci(x, C, 7),
        L = it(x, C, 1) ^ it(x, C, 8) ^ ui(x, C, 7),
        k = qe[w - 2] | 0,
        E = De[w - 2] | 0,
        H = ot(k, E, 19) ^ Zt(k, E, 61) ^ ci(k, E, 6),
        ie = it(k, E, 19) ^ Wt(k, E, 61) ^ ui(k, E, 6),
        j = ml(L, ie, De[w - 7], De[w - 16]),
        se = bl(j, q, H, qe[w - 7], qe[w - 16]);
      qe[w] = se | 0, De[w] = j | 0;
    }
    let {
      Ah: o,
      Al: i,
      Bh: a,
      Bl: s,
      Ch: c,
      Cl: u,
      Dh: d,
      Dl: f,
      Eh: p,
      El: g,
      Fh: h,
      Fl: b,
      Gh: m,
      Gl: _,
      Hh: y,
      Hl: S
    } = this;
    for (let w = 0; w < 80; w++) {
      const x = ot(p, g, 14) ^ ot(p, g, 18) ^ Zt(p, g, 41),
        C = it(p, g, 14) ^ it(p, g, 18) ^ Wt(p, g, 41),
        q = p & h ^ ~p & m,
        L = g & b ^ ~g & _,
        k = _l(S, C, L, kl[w], De[w]),
        E = vl(k, y, x, q, Sl[w], qe[w]),
        H = k | 0,
        ie = ot(o, i, 28) ^ Zt(o, i, 34) ^ Zt(o, i, 39),
        j = it(o, i, 28) ^ Wt(o, i, 34) ^ Wt(o, i, 39),
        se = o & a ^ o & c ^ a & c,
        Z = i & s ^ i & u ^ s & u;
      y = m | 0, S = _ | 0, m = h | 0, _ = b | 0, h = p | 0, b = g | 0, {
        h: p,
        l: g
      } = Ee(d | 0, f | 0, E | 0, H | 0), d = c | 0, f = u | 0, c = a | 0, u = s | 0, a = o | 0, s = i | 0;
      const W = gl(H, j, Z);
      o = hl(W, E, ie, se), i = W | 0;
    }
    ({
      h: o,
      l: i
    } = Ee(this.Ah | 0, this.Al | 0, o | 0, i | 0)), {
      h: a,
      l: s
    } = Ee(this.Bh | 0, this.Bl | 0, a | 0, s | 0), {
      h: c,
      l: u
    } = Ee(this.Ch | 0, this.Cl | 0, c | 0, u | 0), {
      h: d,
      l: f
    } = Ee(this.Dh | 0, this.Dl | 0, d | 0, f | 0), {
      h: p,
      l: g
    } = Ee(this.Eh | 0, this.El | 0, p | 0, g | 0), {
      h,
      l: b
    } = Ee(this.Fh | 0, this.Fl | 0, h | 0, b | 0), {
      h: m,
      l: _
    } = Ee(this.Gh | 0, this.Gl | 0, m | 0, _ | 0), {
      h: y,
      l: S
    } = Ee(this.Hh | 0, this.Hl | 0, y | 0, S | 0), this.set(o, i, a, s, c, u, d, f, p, g, h, b, m, _, y, S);
  }
  roundClean() {
    xe(qe, De);
  }
  destroy() {
    this.destroyed = !0, xe(this.buffer), this.set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  }
  constructor(t) {
    super(128, t, 16, !1);
  }
}
class Al extends ea {
  constructor() {
    super(64), this.Ah = Q[0] | 0, this.Al = Q[1] | 0, this.Bh = Q[2] | 0, this.Bl = Q[3] | 0, this.Ch = Q[4] | 0, this.Cl = Q[5] | 0, this.Dh = Q[6] | 0, this.Dl = Q[7] | 0, this.Eh = Q[8] | 0, this.El = Q[9] | 0, this.Fh = Q[10] | 0, this.Fl = Q[11] | 0, this.Gh = Q[12] | 0, this.Gl = Q[13] | 0, this.Hh = Q[14] | 0, this.Hl = Q[15] | 0;
  }
}
class El extends ea {
  constructor() {
    super(48), this.Ah = Y[0] | 0, this.Al = Y[1] | 0, this.Bh = Y[2] | 0, this.Bl = Y[3] | 0, this.Ch = Y[4] | 0, this.Cl = Y[5] | 0, this.Dh = Y[6] | 0, this.Dl = Y[7] | 0, this.Eh = Y[8] | 0, this.El = Y[9] | 0, this.Fh = Y[10] | 0, this.Fl = Y[11] | 0, this.Gh = Y[12] | 0, this.Gl = Y[13] | 0, this.Hh = Y[14] | 0, this.Hl = Y[15] | 0;
  }
}
const Cl = dt(() => new wl(), Be(1));
const Ml = dt(() => new xl(), Be(4));
const Tl = dt(() => new Al(), Be(3));
const Il = dt(() => new El(), Be(2));
const Ll = BigInt(0);
const xt = BigInt(1);
const Rl = BigInt(2);
const $l = BigInt(7);
const Ol = BigInt(256);
const Fl = BigInt(113);
const ta = [];
const na = [];
const oa = [];
for (let e = 0, t = xt, n = 1, o = 0; e < 24; e++) {
  [n, o] = [o, (2 * n + 3 * o) % 5], ta.push(2 * (5 * o + n)), na.push((e + 1) * (e + 2) / 2 % 64);
  let i = Ll;
  for (let a = 0; a < 7; a++) t = (t << xt ^ (t >> $l) * Fl) % Ol, t & Rl && (i ^= xt << (xt << BigInt(a)) - xt);
  oa.push(i);
}
const ia = Xi(oa, !0);
const Pl = ia[0];
const Nl = ia[1];
const di = (e, t, n) => n > 32 ? pl(e, t, n) : ul(e, t, n);
const pi = (e, t, n) => n > 32 ? fl(e, t, n) : dl(e, t, n);
function ql(e, t = 24) {
  if (Rt(t, "rounds"), t < 1 || t > 24) throw new Error('"rounds" expected integer 1..24');
  const n = new Uint32Array(10);
  for (let o = 24 - t; o < 24; o++) {
    for (let s = 0; s < 10; s++) n[s] = e[s] ^ e[s + 10] ^ e[s + 20] ^ e[s + 30] ^ e[s + 40];
    for (let s = 0; s < 10; s += 2) {
      const c = (s + 8) % 10,
        u = (s + 2) % 10,
        d = n[u],
        f = n[u + 1],
        p = di(d, f, 1) ^ n[c],
        g = pi(d, f, 1) ^ n[c + 1];
      for (let h = 0; h < 50; h += 10) e[s + h] ^= p, e[s + h + 1] ^= g;
    }
    let i = e[2],
      a = e[3];
    for (let s = 0; s < 24; s++) {
      const c = na[s],
        u = di(i, a, c),
        d = pi(i, a, c),
        f = ta[s];
      i = e[f], a = e[f + 1], e[f] = u, e[f + 1] = d;
    }
    for (let s = 0; s < 50; s += 10) {
      const c = e[s],
        u = e[s + 1],
        d = e[s + 2],
        f = e[s + 3];
      e[s] ^= ~e[s + 2] & e[s + 4], e[s + 1] ^= ~e[s + 3] & e[s + 5], e[s + 2] ^= ~e[s + 4] & e[s + 6], e[s + 3] ^= ~e[s + 5] & e[s + 7], e[s + 4] ^= ~e[s + 6] & e[s + 8], e[s + 5] ^= ~e[s + 7] & e[s + 9], e[s + 6] ^= ~e[s + 8] & c, e[s + 7] ^= ~e[s + 9] & u, e[s + 8] ^= ~c & d, e[s + 9] ^= ~u & f;
    }
    e[0] ^= Pl[o], e[1] ^= Nl[o];
  }
  xe(n);
}
class _o {
  clone() {
    return this._cloneInto();
  }
  keccak() {
    ai(this.state32), ql(this.state32, this.rounds), ai(this.state32), this.posOut = 0, this.pos = 0;
  }
  update(t) {
    lt(this), $t(t);
    const {
        blockLen: n,
        state: o
      } = this,
      i = t.length;
    for (let a = 0; a < i;) {
      const s = Math.min(n - this.pos, i - a);
      for (let c = 0; c < s; c++) o[this.pos++] ^= t[a++];
      this.pos === n && this.keccak();
    }
    return this;
  }
  finish() {
    if (this.finished) return;
    this.finished = !0;
    const {
      state: t,
      suffix: n,
      pos: o,
      blockLen: i
    } = this;
    t[o] ^= n, (n & 128) !== 0 && o === i - 1 && this.keccak(), t[i - 1] ^= 128, this.keccak();
  }
  writeInto(t) {
    lt(this, !1), $t(t), this.finish();
    const n = this.state,
      {
        blockLen: o
      } = this;
    for (let i = 0, a = t.length; i < a;) {
      this.posOut >= o && this.keccak();
      const s = Math.min(o - this.posOut, a - i);
      t.set(n.subarray(this.posOut, this.posOut + s), i), this.posOut += s, i += s;
    }
    return t;
  }
  xofInto(t) {
    if (!this.enableXOF) throw new Error("XOF is not possible for this instance");
    return this.writeInto(t);
  }
  xof(t) {
    return Rt(t), this.xofInto(new Uint8Array(t));
  }
  digestInto(t) {
    if (mo(t, this), this.finished) throw new Error("digest() was already called");
    this.writeInto(t.subarray(0, this.outputLen)), this.destroy();
  }
  digest() {
    const t = new Uint8Array(this.outputLen);
    return this.digestInto(t), t;
  }
  destroy() {
    this.destroyed = !0, xe(this.state);
  }
  _cloneInto(t) {
    const {
      blockLen: n,
      suffix: o,
      outputLen: i,
      rounds: a,
      enableXOF: s
    } = this;
    return t || (t = new _o(n, o, i, s, a)), t.blockLen = n, t.state32.set(this.state32), t.pos = this.pos, t.posOut = this.posOut, t.finished = this.finished, t.rounds = a, t.suffix = o, t.outputLen = i, t.enableXOF = s, t.canXOF = this.canXOF, t.destroyed = this.destroyed, t;
  }
  constructor(t, n, o, i = !1, a = 24) {
    if (this.pos = 0, this.posOut = 0, this.finished = !1, this.destroyed = !1, this.enableXOF = !1, this.blockLen = t, this.suffix = n, this.outputLen = o, this.enableXOF = i, this.canXOF = i, this.rounds = a, Rt(o, "outputLen"), !(0 < t && t < 200)) throw new Error("only keccak-f1600 function is supported");
    this.state = new Uint8Array(200), this.state32 = ol(this.state);
  }
}
const hn = (e, t, n, o = {}) => dt(() => new _o(t, e, n), o);
const Dl = hn(6, 144, 28, Be(7));
const Hl = hn(6, 136, 32, Be(8));
const jl = hn(6, 104, 48, Be(9));
const Ul = hn(6, 72, 64, Be(10));
const ct = (() => {
  if (typeof globalThis == "object") return globalThis;
  Object.defineProperty(Object.prototype, "__GLOBALTHIS__", {
    get() {
      return this;
    },
    configurable: !0
  });
  try {
    if (typeof __GLOBALTHIS__ < "u") return __GLOBALTHIS__;
  } finally {
    delete Object.prototype.__GLOBALTHIS__;
  }
  if (typeof self < "u") return self;
  if (typeof window < "u") return window;
  if (typeof global < "u") return global;
})();
const fi = {
  SHA1: ll,
  SHA224: Ml,
  SHA256: Cl,
  SHA384: Il,
  SHA512: Tl,
  "SHA3-224": Dl,
  "SHA3-256": Hl,
  "SHA3-384": jl,
  "SHA3-512": Ul
};
const vo = e => {
  switch (!0) {
    case /^(?:SHA-?1|SSL3-SHA1)$/i.test(e):
      return "SHA1";
    case /^SHA(?:2?-)?224$/i.test(e):
      return "SHA224";
    case /^SHA(?:2?-)?256$/i.test(e):
      return "SHA256";
    case /^SHA(?:2?-)?384$/i.test(e):
      return "SHA384";
    case /^SHA(?:2?-)?512$/i.test(e):
      return "SHA512";
    case /^SHA3-224$/i.test(e):
      return "SHA3-224";
    case /^SHA3-256$/i.test(e):
      return "SHA3-256";
    case /^SHA3-384$/i.test(e):
      return "SHA3-384";
    case /^SHA3-512$/i.test(e):
      return "SHA3-512";
    default:
      throw new TypeError(`Unknown hash algorithm: ${e}`);
  }
};
const gi = (e, t, n) => {
  if (si) {
    const o = fi[e] ?? fi[vo(e)];
    return si(o, t, n);
  } else throw new Error("Missing HMAC function");
};
const Yn = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const Bl = e => {
  e = e.replace(/ /g, "");
  let t = e.length;
  for (; e[t - 1] === "=";) --t;
  e = (t < e.length ? e.substring(0, t) : e).toUpperCase();
  const n = new ArrayBuffer(e.length * 5 / 8 | 0),
    o = new Uint8Array(n);
  let i = 0,
    a = 0,
    s = 0;
  for (let c = 0; c < e.length; c++) {
    const u = Yn.indexOf(e[c]);
    if (u === -1) throw new TypeError(`Invalid character found: ${e[c]}`);
    a = a << 5 | u, i += 5, i >= 8 && (i -= 8, o[s++] = a >>> i);
  }
  return o;
};
const Jl = e => {
  let t = 0,
    n = 0,
    o = "";
  for (let i = 0; i < e.length; i++) for (n = n << 8 | e[i], t += 8; t >= 5;) o += Yn[n >>> t - 5 & 31], t -= 5;
  return t > 0 && (o += Yn[n << 5 - t & 31]), o;
};
const zl = e => {
  e = e.replace(/ /g, "");
  const t = new ArrayBuffer(e.length / 2),
    n = new Uint8Array(t);
  for (let o = 0; o < e.length; o += 2) n[o / 2] = parseInt(e.substring(o, o + 2), 16);
  return n;
};
const Gl = e => {
  let t = "";
  for (let n = 0; n < e.length; n++) {
    const o = e[n].toString(16);
    o.length === 1 && (t += "0"), t += o;
  }
  return t.toUpperCase();
};
const Vl = e => {
  const t = new ArrayBuffer(e.length),
    n = new Uint8Array(t);
  for (let o = 0; o < e.length; o++) n[o] = e.charCodeAt(o) & 255;
  return n;
};
const Kl = e => {
  let t = "";
  for (let n = 0; n < e.length; n++) t += String.fromCharCode(e[n]);
  return t;
};
const hi = ct.TextEncoder ? new ct.TextEncoder() : null;
const mi = ct.TextDecoder ? new ct.TextDecoder() : null;
const Zl = e => {
  if (!hi) throw new Error("Encoding API not available");
  return hi.encode(e);
};
const Wl = e => {
  if (!mi) throw new Error("Encoding API not available");
  return mi.decode(e);
};
const Xl = e => {
  if (ct.crypto?.getRandomValues) return ct.crypto.getRandomValues(new Uint8Array(e));
  throw new Error("Cryptography API not available");
};
class OtpSecret {
  static fromLatin1(t) {
    return new OtpSecret({
      buffer: Vl(t).buffer
    });
  }
  static fromUTF8(t) {
    return new OtpSecret({
      buffer: Zl(t).buffer
    });
  }
  static fromBase32(t) {
    return new OtpSecret({
      buffer: Bl(t).buffer
    });
  }
  static fromHex(t) {
    return new OtpSecret({
      buffer: zl(t).buffer
    });
  }
  get buffer() {
    return this.bytes.buffer;
  }
  get latin1() {
    return Object.defineProperty(this, "latin1", {
      enumerable: !0,
      writable: !1,
      configurable: !1,
      value: Kl(this.bytes)
    }), this.latin1;
  }
  get utf8() {
    return Object.defineProperty(this, "utf8", {
      enumerable: !0,
      writable: !1,
      configurable: !1,
      value: Wl(this.bytes)
    }), this.utf8;
  }
  get base32() {
    return Object.defineProperty(this, "base32", {
      enumerable: !0,
      writable: !1,
      configurable: !1,
      value: Jl(this.bytes)
    }), this.base32;
  }
  get hex() {
    return Object.defineProperty(this, "hex", {
      enumerable: !0,
      writable: !1,
      configurable: !1,
      value: Gl(this.bytes)
    }), this.hex;
  }
  constructor({
    buffer: t,
    size: n = 20
  } = {}) {
    this.bytes = typeof t > "u" ? Xl(n) : new Uint8Array(t), Object.defineProperty(this, "bytes", {
      enumerable: !0,
      writable: !1,
      configurable: !1,
      value: this.bytes
    });
  }
}
const Yl = (e, t) => {
  {
    if (e.length !== t.length) throw new TypeError("Input strings must have the same length");
    let n = -1,
      o = 0;
    for (; ++n < e.length;) o |= e.charCodeAt(n) ^ t.charCodeAt(n);
    return o === 0;
  }
};
class B {
  static get defaults() {
    return {
      issuer: "",
      label: "OTPAuth",
      issuerInLabel: !0,
      algorithm: "SHA1",
      digits: 6,
      counter: 0,
      window: 1
    };
  }
  static generate({
    secret: t,
    algorithm: n = B.defaults.algorithm,
    digits: o = B.defaults.digits,
    counter: i = B.defaults.counter,
    hmac: a = gi
  }) {
    const s = el(i),
      c = a(n, t.bytes, s);
    if (!c?.byteLength || c.byteLength < 19) throw new TypeError("Return value must be at least 19 bytes");
    const u = c[c.byteLength - 1] & 15;
    return (((c[u] & 127) << 24 | (c[u + 1] & 255) << 16 | (c[u + 2] & 255) << 8 | c[u + 3] & 255) % 10 ** o).toString().padStart(o, "0");
  }
  generate({
    counter: t = this.counter++
  } = {}) {
    return B.generate({
      secret: this.secret,
      algorithm: this.algorithm,
      digits: this.digits,
      counter: t,
      hmac: this.hmac
    });
  }
  static validate({
    token: t,
    secret: n,
    algorithm: o,
    digits: i = B.defaults.digits,
    counter: a = B.defaults.counter,
    window: s = B.defaults.window,
    hmac: c = gi
  }) {
    if (t.length !== i) return null;
    let u = null;
    const d = f => {
      const p = B.generate({
        secret: n,
        algorithm: o,
        digits: i,
        counter: f,
        hmac: c
      });
      Yl(t, p) && (u = f - a);
    };
    d(a);
    for (let f = 1; f <= s && u === null && (d(a - f), !(u !== null || (d(a + f), u !== null))); ++f);
    return u;
  }
  validate({
    token: t,
    counter: n = this.counter,
    window: o
  }) {
    return B.validate({
      token: t,
      secret: this.secret,
      algorithm: this.algorithm,
      digits: this.digits,
      counter: n,
      window: o,
      hmac: this.hmac
    });
  }
  toString() {
    const t = encodeURIComponent;
    return `otpauth://hotp/${this.issuer.length > 0 ? this.issuerInLabel ? `${t(this.issuer)}:${t(this.label)}?issuer=${t(this.issuer)}&` : `${t(this.label)}?issuer=${t(this.issuer)}&` : `${t(this.label)}?`}secret=${t(this.secret.base32)}&algorithm=${t(this.algorithm)}&digits=${t(this.digits)}&counter=${t(this.counter)}`;
  }
  constructor({
    issuer: t = B.defaults.issuer,
    label: n = B.defaults.label,
    issuerInLabel: o = B.defaults.issuerInLabel,
    secret: i = new OtpSecret(),
    algorithm: a = B.defaults.algorithm,
    digits: s = B.defaults.digits,
    counter: c = B.defaults.counter,
    hmac: u
  } = {}) {
    this.issuer = t, this.label = n, this.issuerInLabel = o, this.secret = typeof i == "string" ? OtpSecret.fromBase32(i) : i, this.algorithm = u ? a : vo(a), this.digits = s, this.counter = c, this.hmac = u;
  }
}
class Totp {
  static get defaults() {
    return {
      issuer: "",
      label: "OTPAuth",
      issuerInLabel: !0,
      algorithm: "SHA1",
      digits: 6,
      period: 30,
      window: 1
    };
  }
  static counter({
    period: t = Totp.defaults.period,
    timestamp: n = Date.now()
  } = {}) {
    return Math.floor(n / 1e3 / t);
  }
  counter({
    timestamp: t = Date.now()
  } = {}) {
    return Totp.counter({
      period: this.period,
      timestamp: t
    });
  }
  static remaining({
    period: t = Totp.defaults.period,
    timestamp: n = Date.now()
  } = {}) {
    return t * 1e3 - n % (t * 1e3);
  }
  remaining({
    timestamp: t = Date.now()
  } = {}) {
    return Totp.remaining({
      period: this.period,
      timestamp: t
    });
  }
  static generate({
    secret: t,
    algorithm: n,
    digits: o,
    period: i = Totp.defaults.period,
    timestamp: a = Date.now(),
    hmac: s
  }) {
    return B.generate({
      secret: t,
      algorithm: n,
      digits: o,
      counter: Totp.counter({
        period: i,
        timestamp: a
      }),
      hmac: s
    });
  }
  generate({
    timestamp: t = Date.now()
  } = {}) {
    return Totp.generate({
      secret: this.secret,
      algorithm: this.algorithm,
      digits: this.digits,
      period: this.period,
      timestamp: t,
      hmac: this.hmac
    });
  }
  static validate({
    token: t,
    secret: n,
    algorithm: o,
    digits: i,
    period: a = Totp.defaults.period,
    timestamp: s = Date.now(),
    window: c,
    hmac: u
  }) {
    return B.validate({
      token: t,
      secret: n,
      algorithm: o,
      digits: i,
      counter: Totp.counter({
        period: a,
        timestamp: s
      }),
      window: c,
      hmac: u
    });
  }
  validate({
    token: t,
    timestamp: n,
    window: o
  }) {
    return Totp.validate({
      token: t,
      secret: this.secret,
      algorithm: this.algorithm,
      digits: this.digits,
      period: this.period,
      timestamp: n,
      window: o,
      hmac: this.hmac
    });
  }
  toString() {
    const t = encodeURIComponent;
    return `otpauth://totp/${this.issuer.length > 0 ? this.issuerInLabel ? `${t(this.issuer)}:${t(this.label)}?issuer=${t(this.issuer)}&` : `${t(this.label)}?issuer=${t(this.issuer)}&` : `${t(this.label)}?`}secret=${t(this.secret.base32)}&algorithm=${t(this.algorithm)}&digits=${t(this.digits)}&period=${t(this.period)}`;
  }
  constructor({
    issuer: t = Totp.defaults.issuer,
    label: n = Totp.defaults.label,
    issuerInLabel: o = Totp.defaults.issuerInLabel,
    secret: i = new OtpSecret(),
    algorithm: a = Totp.defaults.algorithm,
    digits: s = Totp.defaults.digits,
    period: c = Totp.defaults.period,
    hmac: u
  } = {}) {
    this.issuer = t, this.label = n, this.issuerInLabel = o, this.secret = typeof i == "string" ? OtpSecret.fromBase32(i) : i, this.algorithm = u ? a : vo(a), this.digits = s, this.period = c, this.hmac = u;
  }
}
const Ql = /^otpauth:\/\/([ht]otp)\/(.+)\?([A-Z0-9.~_-]+=[^?&]*(?:&[A-Z0-9.~_-]+=[^?&]*)*)$/i;
const ec = /^[2-7A-Z]+=*$/i;
const tc = /^SHA(?:1|224|256|384|512|3-224|3-256|3-384|3-512)$/i;
const nc = /^[A-Z0-9]+(?:[_-][A-Z0-9]+)*$/i;
const oc = /^[+-]?\d+$/;
const bi = /^\+?[1-9]\d*$/;
class OtpAuthUri {
  static parse(t, {
    hmac: n
  } = {}) {
    let o;
    try {
      o = t.match(Ql);
    } catch {}
    if (!Array.isArray(o)) throw new URIError("Invalid URI format");
    const i = o[1].toLowerCase(),
      a = o[2].split(/(?::|%3A) *(.+)/i, 2).map(decodeURIComponent),
      s = o[3].split("&").reduce((d, f) => {
        const p = f.split(/=(.*)/, 2).map(decodeURIComponent),
          g = p[0].toLowerCase(),
          h = p[1],
          b = d;
        return b[g] = h, b;
      }, {});
    let c;
    const u = {};
    if (i === "hotp") {
      if (c = B, typeof s.counter < "u" && oc.test(s.counter)) u.counter = parseInt(s.counter, 10);else throw new TypeError("Missing or invalid 'counter' parameter");
    } else if (i === "totp") {
      if (c = Totp, typeof s.period < "u") if (bi.test(s.period)) u.period = parseInt(s.period, 10);else throw new TypeError("Invalid 'period' parameter");
    } else throw new TypeError("Unknown OTP type");
    if (typeof s.issuer < "u" && (u.issuer = s.issuer), a.length === 2 ? (u.label = a[1], typeof u.issuer > "u" || u.issuer === "" ? u.issuer = a[0] : a[0] === "" && (u.issuerInLabel = !1)) : (u.label = a[0], typeof u.issuer < "u" && u.issuer !== "" && (u.issuerInLabel = !1)), typeof s.secret < "u" && ec.test(s.secret)) u.secret = s.secret;else throw new TypeError("Missing or invalid 'secret' parameter");
    if (typeof s.algorithm < "u") if ((n ? nc : tc).test(s.algorithm)) u.algorithm = s.algorithm;else throw new TypeError("Invalid 'algorithm' parameter");
    if (typeof s.digits < "u") if (bi.test(s.digits)) u.digits = parseInt(s.digits, 10);else throw new TypeError("Invalid 'digits' parameter");
    return typeof n < "u" && (u.hmac = n), new c(u);
  }
  static stringify(t) {
    if (t instanceof B || t instanceof Totp) return t.toString();
    throw new TypeError("Invalid 'HOTP/TOTP' object");
  }
}
export { OtpAuthUri, OtpSecret, Totp };
