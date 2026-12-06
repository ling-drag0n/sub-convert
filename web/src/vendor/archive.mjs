// 来源指纹见 ../reference/provenance.json；此模块是独立维护的产品源码。
var oe = Uint8Array;
var re = Uint16Array;
var uo = Int32Array;
var po = new oe([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0, 0, 0, 0]);
var fo = new oe([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 0, 0]);
var Vo = new oe([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);
var Ii = function (e, t) {
  for (var n = new re(31), o = 0; o < 31; ++o) n[o] = t += 1 << e[o - 1];
  for (var i = new uo(n[30]), o = 1; o < 30; ++o) for (var a = n[o]; a < n[o + 1]; ++a) i[a] = a - n[o] << 5 | o;
  return {
    b: n,
    r: i
  };
};
var Li = Ii(po, 2);
var _r = Li.b;
var Un = Li.r;
_r[28] = 258, Un[258] = 28;
var vr = Ii(fo, 0);
var Ko = vr.r;
var Bn = new re(32768);
for (var D = 0; D < 32768; ++D) {
  var $e = (D & 43690) >> 1 | (D & 21845) << 1;
  $e = ($e & 52428) >> 2 | ($e & 13107) << 2, $e = ($e & 61680) >> 4 | ($e & 3855) << 4, Bn[D] = (($e & 65280) >> 8 | ($e & 255) << 8) >> 1;
}
var Ct = function (e, t, n) {
  for (var o = e.length, i = 0, a = new re(t); i < o; ++i) e[i] && ++a[e[i] - 1];
  var s = new re(t);
  for (i = 1; i < t; ++i) s[i] = s[i - 1] + a[i - 1] << 1;
  var c;
  if (n) {
    c = new re(1 << t);
    var u = 15 - t;
    for (i = 0; i < o; ++i) if (e[i]) for (var d = i << 4 | e[i], f = t - e[i], p = s[e[i] - 1]++ << f, g = p | (1 << f) - 1; p <= g; ++p) c[Bn[p] >> u] = d;
  } else for (c = new re(o), i = 0; i < o; ++i) e[i] && (c[i] = Bn[s[e[i] - 1]++] >> 15 - e[i]);
  return c;
};
var Ke = new oe(288);
for (var D = 0; D < 144; ++D) Ke[D] = 8;
for (var D = 144; D < 256; ++D) Ke[D] = 9;
for (var D = 256; D < 280; ++D) Ke[D] = 7;
for (var D = 280; D < 288; ++D) Ke[D] = 8;
var Yt = new oe(32);
for (var D = 0; D < 32; ++D) Yt[D] = 5;
var yr = Ct(Ke, 9, 0);
var wr = Ct(Yt, 5, 0);
var Ri = function (e) {
  return (e + 7) / 8 | 0;
};
var $i = function (e, t, n) {
  return (n == null || n > e.length) && (n = e.length), new oe(e.subarray(t, n));
};
var xr = ["unexpected EOF", "invalid block type", "invalid length/literal", "invalid distance", "stream finished", "no stream handler",, "no callback", "invalid UTF-8 data", "extra field too long", "date not in range 1980-2099", "filename too long", "stream finishing", "invalid zip data"];
var un = function (e, t, n) {
  var o = new Error(t || xr[e]);
  if (o.code = e, Error.captureStackTrace && Error.captureStackTrace(o, un), !n) throw o;
  return o;
};
var Ae = function (e, t, n) {
  n <<= t & 7;
  var o = t / 8 | 0;
  e[o] |= n, e[o + 1] |= n >> 8;
};
var vt = function (e, t, n) {
  n <<= t & 7;
  var o = t / 8 | 0;
  e[o] |= n, e[o + 1] |= n >> 8, e[o + 2] |= n >> 16;
};
var Pn = function (e, t) {
  for (var n = [], o = 0; o < e.length; ++o) e[o] && n.push({
    s: o,
    f: e[o]
  });
  var i = n.length,
    a = n.slice();
  if (!i) return {
    t: Fi,
    l: 0
  };
  if (i == 1) {
    var s = new oe(n[0].s + 1);
    return s[n[0].s] = 1, {
      t: s,
      l: 1
    };
  }
  n.sort(function (C, q) {
    return C.f - q.f;
  }), n.push({
    s: -1,
    f: 25001
  });
  var c = n[0],
    u = n[1],
    d = 0,
    f = 1,
    p = 2;
  for (n[0] = {
    s: -1,
    f: c.f + u.f,
    l: c,
    r: u
  }; f != i - 1;) c = n[n[d].f < n[p].f ? d++ : p++], u = n[d != f && n[d].f < n[p].f ? d++ : p++], n[f++] = {
    s: -1,
    f: c.f + u.f,
    l: c,
    r: u
  };
  for (var g = a[0].s, o = 1; o < i; ++o) a[o].s > g && (g = a[o].s);
  var h = new re(g + 1),
    b = Jn(n[f - 1], h, 0);
  if (b > t) {
    var o = 0,
      m = 0,
      _ = b - t,
      y = 1 << _;
    for (a.sort(function (q, L) {
      return h[L.s] - h[q.s] || q.f - L.f;
    }); o < i; ++o) {
      var S = a[o].s;
      if (h[S] > t) m += y - (1 << b - h[S]), h[S] = t;else break;
    }
    for (m >>= _; m > 0;) {
      var w = a[o].s;
      h[w] < t ? m -= 1 << t - h[w]++ - 1 : ++o;
    }
    for (; o >= 0 && m; --o) {
      var x = a[o].s;
      h[x] == t && (--h[x], ++m);
    }
    b = t;
  }
  return {
    t: new oe(h),
    l: b
  };
};
var Jn = function (e, t, n) {
  return e.s == -1 ? Math.max(Jn(e.l, t, n + 1), Jn(e.r, t, n + 1)) : t[e.s] = n;
};
var Zo = function (e) {
  for (var t = e.length; t && !e[--t];);
  for (var n = new re(++t), o = 0, i = e[0], a = 1, s = function (u) {
      n[o++] = u;
    }, c = 1; c <= t; ++c) if (e[c] == i && c != t) ++a;else {
    if (!i && a > 2) {
      for (; a > 138; a -= 138) s(32754);
      a > 2 && (s(a > 10 ? a - 11 << 5 | 28690 : a - 3 << 5 | 12305), a = 0);
    } else if (a > 3) {
      for (s(i), --a; a > 6; a -= 6) s(8304);
      a > 2 && (s(a - 3 << 5 | 8208), a = 0);
    }
    for (; a--;) s(i);
    a = 1, i = e[c];
  }
  return {
    c: n.subarray(0, o),
    n: t
  };
};
var yt = function (e, t) {
  for (var n = 0, o = 0; o < t.length; ++o) n += e[o] * t[o];
  return n;
};
var Oi = function (e, t, n) {
  var o = n.length,
    i = Ri(t + 2);
  e[i] = o & 255, e[i + 1] = o >> 8, e[i + 2] = e[i] ^ 255, e[i + 3] = e[i + 1] ^ 255;
  for (var a = 0; a < o; ++a) e[i + a + 4] = n[a];
  return (i + 4 + o) * 8;
};
var Wo = function (e, t, n, o, i, a, s, c, u, d, f) {
  Ae(t, f++, n), ++i[256];
  for (var p = Pn(i, 15), g = p.t, h = p.l, b = Pn(a, 15), m = b.t, _ = b.l, y = Zo(g), S = y.c, w = y.n, x = Zo(m), C = x.c, q = x.n, L = new re(19), k = 0; k < S.length; ++k) ++L[S[k] & 31];
  for (var k = 0; k < C.length; ++k) ++L[C[k] & 31];
  for (var E = Pn(L, 7), H = E.t, ie = E.l, j = 19; j > 4 && !H[Vo[j - 1]]; --j);
  var se = d + 5 << 3,
    Z = yt(i, Ke) + yt(a, Yt) + s,
    W = yt(i, g) + yt(a, m) + s + 14 + 3 * j + yt(L, H) + 2 * L[16] + 3 * L[17] + 7 * L[18];
  if (u >= 0 && se <= Z && se <= W) return Oi(t, f, e.subarray(u, u + d));
  var pe, G, fe, Re;
  if (Ae(t, f, 1 + (W < Z)), f += 2, W < Z) {
    pe = Ct(g, h, 0), G = g, fe = Ct(m, _, 0), Re = m;
    var Ln = Ct(H, ie, 0);
    Ae(t, f, w - 257), Ae(t, f + 5, q - 1), Ae(t, f + 10, j - 4), f += 14;
    for (var k = 0; k < j; ++k) Ae(t, f + 3 * k, H[Vo[k]]);
    f += 3 * j;
    for (var _e = [S, C], _t = 0; _t < 2; ++_t) for (var tt = _e[_t], k = 0; k < tt.length; ++k) {
      var ve = tt[k] & 31;
      Ae(t, f, Ln[ve]), f += H[ve], ve > 15 && (Ae(t, f, tt[k] >> 5 & 127), f += tt[k] >> 12);
    }
  } else pe = yr, G = Ke, fe = wr, Re = Yt;
  for (var k = 0; k < c; ++k) {
    var X = o[k];
    if (X > 255) {
      var ve = X >> 18 & 31;
      vt(t, f, pe[ve + 257]), f += G[ve + 257], ve > 7 && (Ae(t, f, X >> 23 & 31), f += po[ve]);
      var nt = X & 31;
      vt(t, f, fe[nt]), f += Re[nt], nt > 3 && (vt(t, f, X >> 5 & 8191), f += fo[nt]);
    } else vt(t, f, pe[X]), f += G[X];
  }
  return vt(t, f, pe[256]), f + G[256];
};
var Sr = new uo([65540, 131080, 131088, 131104, 262176, 1048704, 1048832, 2114560, 2117632]);
var Fi = new oe(0);
var kr = function (e, t, n, o, i, a) {
  var s = a.z || e.length,
    c = new oe(o + s + 5 * (1 + Math.ceil(s / 7e3)) + i),
    u = c.subarray(o, c.length - i),
    d = a.l,
    f = (a.r || 0) & 7;
  if (t) {
    f && (u[0] = a.r >> 3);
    for (var p = Sr[t - 1], g = p >> 13, h = p & 8191, b = (1 << n) - 1, m = a.p || new re(32768), _ = a.h || new re(b + 1), y = Math.ceil(n / 3), S = 2 * y, w = function (On) {
        return (e[On] ^ e[On + 1] << y ^ e[On + 2] << S) & b;
      }, x = new uo(25e3), C = new re(288), q = new re(32), L = 0, k = 0, E = a.i || 0, H = 0, ie = a.w || 0, j = 0; E + 2 < s; ++E) {
      var se = w(E),
        Z = E & 32767,
        W = _[se];
      if (m[Z] = W, _[se] = Z, ie <= E) {
        var pe = s - E;
        if ((L > 7e3 || H > 24576) && (pe > 423 || !d)) {
          f = Wo(e, u, 0, x, C, q, k, H, j, E - j, f), H = L = k = 0, j = E;
          for (var G = 0; G < 286; ++G) C[G] = 0;
          for (var G = 0; G < 30; ++G) q[G] = 0;
        }
        var fe = 2,
          Re = 0,
          Ln = h,
          _e = Z - W & 32767;
        if (pe > 2 && se == w(E - _e)) for (var _t = Math.min(g, pe) - 1, tt = Math.min(32767, E), ve = Math.min(258, pe); _e <= tt && --Ln && Z != W;) {
          if (e[E + fe] == e[E + fe - _e]) {
            for (var X = 0; X < ve && e[E + X] == e[E + X - _e]; ++X);
            if (X > fe) {
              if (fe = X, Re = _e, X > _t) break;
              for (var nt = Math.min(_e, X - 2), Uo = 0, G = 0; G < nt; ++G) {
                var Rn = E - _e + G & 32767,
                  mr = m[Rn],
                  Bo = Rn - mr & 32767;
                Bo > Uo && (Uo = Bo, W = Rn);
              }
            }
          }
          Z = W, W = m[Z], _e += Z - W & 32767;
        }
        if (Re) {
          x[H++] = 268435456 | Un[fe] << 18 | Ko[Re];
          var Jo = Un[fe] & 31,
            zo = Ko[Re] & 31;
          k += po[Jo] + fo[zo], ++C[257 + Jo], ++q[zo], ie = E + fe, ++L;
        } else x[H++] = e[E], ++C[e[E]];
      }
    }
    for (E = Math.max(E, ie); E < s; ++E) x[H++] = e[E], ++C[e[E]];
    f = Wo(e, u, d, x, C, q, k, H, j, E - j, f), d || (a.r = f & 7 | u[f / 8 | 0] << 3, f -= 7, a.h = _, a.p = m, a.i = E, a.w = ie);
  } else {
    for (var E = a.w || 0; E < s + d; E += 65535) {
      var $n = E + 65535;
      $n >= s && (u[f / 8 | 0] = d, $n = s), f = Oi(u, f + 1, e.subarray(E, $n));
    }
    a.i = s;
  }
  return $i(c, 0, o + Ri(f) + i);
};
var Ar = function () {
  for (var e = new Int32Array(256), t = 0; t < 256; ++t) {
    for (var n = t, o = 9; --o;) n = (n & 1 && -306674912) ^ n >>> 1;
    e[t] = n;
  }
  return e;
}();
var Er = function () {
  var e = -1;
  return {
    p: function (t) {
      for (var n = e, o = 0; o < t.length; ++o) n = Ar[n & 255 ^ t[o]] ^ n >>> 8;
      e = n;
    },
    d: function () {
      return ~e;
    }
  };
};
var Cr = function (e, t, n, o, i) {
  if (!i && (i = {
    l: 1
  }, t.dictionary)) {
    var a = t.dictionary.subarray(-32768),
      s = new oe(a.length + e.length);
    s.set(a), s.set(e, a.length), e = s, i.w = a.length;
  }
  return kr(e, t.level == null ? 6 : t.level, t.mem == null ? i.l ? Math.ceil(Math.max(8, Math.min(13, Math.log(e.length))) * 1.5) : 20 : 12 + t.mem, n, o, i);
};
var Pi = function (e, t) {
  var n = {};
  for (var o in e) n[o] = e[o];
  for (var o in t) n[o] = t[o];
  return n;
};
var V = function (e, t, n) {
  for (; n; ++t) e[t] = n, n >>>= 8;
};
function Mr(e, t) {
  return Cr(e, t || {}, 0, 0);
}
var Ni = function (e, t, n, o) {
  for (var i in e) {
    var a = e[i],
      s = t + i,
      c = o;
    Array.isArray(a) && (c = Pi(o, a[1]), a = a[0]), ArrayBuffer.isView(a) ? n[s] = [a, c] : (n[s += "/"] = [new oe(0), c], Ni(a, s, n, o));
  }
};
var Xo = typeof TextEncoder < "u" && new TextEncoder();
var Tr = typeof TextDecoder < "u" && new TextDecoder();
var Ir = 0;
try {
  Tr.decode(Fi, {
    stream: !0
  }), Ir = 1;
} catch {}
function encodeUtf8(e, t) {
  var n;
  if (Xo) return Xo.encode(e);
  for (var o = e.length, i = new oe(e.length + (e.length >> 1)), a = 0, s = function (d) {
      i[a++] = d;
    }, n = 0; n < o; ++n) {
    if (a + 5 > i.length) {
      var c = new oe(a + 8 + (o - n << 1));
      c.set(i), i = c;
    }
    var u = e.charCodeAt(n);
    u < 128 || t ? s(u) : u < 2048 ? (s(192 | u >> 6), s(128 | u & 63)) : u > 55295 && u < 57344 ? (u = 65536 + (u & 1047552) | e.charCodeAt(++n) & 1023, s(240 | u >> 18), s(128 | u >> 12 & 63), s(128 | u >> 6 & 63), s(128 | u & 63)) : (s(224 | u >> 12), s(128 | u >> 6 & 63), s(128 | u & 63));
  }
  return $i(i, 0, a);
}
var Gn = function (e) {
  var t = 0;
  if (e) for (var n in e) {
    var o = e[n].length;
    o > 65535 && un(9), t += o + 4;
  }
  return t;
};
var Yo = function (e, t, n, o, i, a, s, c) {
  var u = o.length,
    d = n.extra,
    f = c && c.length,
    p = Gn(d);
  V(e, t, s != null ? 33639248 : 67324752), t += 4, s != null && (e[t++] = 20, e[t++] = n.os), e[t] = 20, t += 2, e[t++] = n.flag << 1 | (a < 0 && 8), e[t++] = i && 8, e[t++] = n.compression & 255, e[t++] = n.compression >> 8;
  var g = new Date(n.mtime == null ? Date.now() : n.mtime),
    h = g.getFullYear() - 1980;
  if ((h < 0 || h > 119) && un(10), V(e, t, h << 25 | g.getMonth() + 1 << 21 | g.getDate() << 16 | g.getHours() << 11 | g.getMinutes() << 5 | g.getSeconds() >> 1), t += 4, a != -1 && (V(e, t, n.crc), V(e, t + 4, a < 0 ? -a - 2 : a), V(e, t + 8, n.size)), V(e, t + 12, u), V(e, t + 14, p), t += 16, s != null && (V(e, t, f), V(e, t + 6, n.attrs), V(e, t + 10, s), t += 14), e.set(o, t), t += u, p) for (var b in d) {
    var m = d[b],
      _ = m.length;
    V(e, t, +b), V(e, t + 2, _), e.set(m, t + 4), t += 4 + _;
  }
  return f && (e.set(c, t), t += f), t;
};
var Lr = function (e, t, n, o, i) {
  V(e, t, 101010256), V(e, t + 8, n), V(e, t + 10, n), V(e, t + 12, o), V(e, t + 16, i);
};
function zipSync(e, t) {
  t || (t = {});
  var n = {},
    o = [];
  Ni(e, "", n, t);
  var i = 0,
    a = 0;
  for (var s in n) {
    var c = n[s],
      u = c[0],
      d = c[1],
      f = d.level == 0 ? 0 : 8,
      p = encodeUtf8(s),
      g = p.length,
      h = d.comment,
      b = h && encodeUtf8(h),
      m = b && b.length,
      _ = Gn(d.extra);
    g > 65535 && un(11);
    var y = f ? Mr(u, d) : u,
      S = y.length,
      w = Er();
    w.p(u), o.push(Pi(d, {
      size: u.length,
      crc: w.d(),
      c: y,
      f: p,
      m: b,
      u: g != s.length || b && h.length != m,
      o: i,
      compression: f
    })), i += 30 + g + _ + S, a += 76 + 2 * (g + _) + (m || 0) + S;
  }
  for (var x = new oe(a + 22), C = i, q = a - i, L = 0; L < o.length; ++L) {
    var p = o[L];
    Yo(x, p.o, p, p.f, p.u, p.c.length);
    var k = 30 + p.f.length + Gn(p.extra);
    x.set(p.c, p.o + k), Yo(x, i, p, p.f, p.u, p.c.length, p.o, p.m), i += 16 + k + (p.m ? p.m.length : 0);
  }
  return Lr(x, i, o.length, q, C), x;
} /**
  * @license lucide v0.468.0 - ISC
  *
  * This source code is licensed under the ISC license.
  * See the LICENSE file in the root directory of this source tree.
  */
export { encodeUtf8, zipSync };
