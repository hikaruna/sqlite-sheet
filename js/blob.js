import { t as tr } from './i18n.js';
// BLOB の中身の種類を見分ける（先頭のバイト＝マジックナンバーで判定）

const startsWith = (b, sig, at = 0) => b.length >= at + sig.length && sig.every((x, i) => x === null || b[at + i] === x);
const ascii = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));

/**
 * safe：信用していない DB でも中身を描いてよい形式（長く使われてきた単純な画像だけ。ほかはボタンで開く）
 * @typedef {{ mime: string, ext: string, label: string, image: boolean, safe: boolean, text?: boolean }} Kind
 */

const K = (mime, ext, label, image = false, safe = false) => ({ mime, ext, label, image, safe });

const SIGS = [
  [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], K('image/png', 'png', 'PNG', true, true)],
  [[0xff, 0xd8, 0xff], K('image/jpeg', 'jpg', 'JPEG', true, true)],
  [[0x47, 0x49, 0x46, 0x38], K('image/gif', 'gif', 'GIF', true, true)],
  [[0x42, 0x4d], K('image/bmp', 'bmp', 'BMP', true, true)],
  [[0x00, 0x00, 0x01, 0x00], K('image/x-icon', 'ico', 'ICO', true, true)],
  [[0x25, 0x50, 0x44, 0x46, 0x2d], K('application/pdf', 'pdf', 'PDF')],
  [[0x50, 0x4b, 0x03, 0x04], K('application/zip', 'zip', 'ZIP')],
  [[0x1f, 0x8b], K('application/gzip', 'gz', 'gzip')],
  [[0x49, 0x44, 0x33], K('audio/mpeg', 'mp3', 'MP3')],
];

const BIN = K('application/octet-stream', 'bin', tr('バイナリ'));
const cache = new WeakMap();

/** @param {Uint8Array} b @returns {Kind} */
export function sniff(b) {
  let k = cache.get(b);
  if (!k) { k = detect(b); cache.set(b, k); }
  return k;
}

function detect(b) {
  for (const [sig, kind] of SIGS) if (startsWith(b, sig)) return kind;
  if (b.length >= 16 && ascii(b, 0, 15) === 'SQLite format 3') return K('application/vnd.sqlite3', 'sqlite', 'SQLite');
  if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF') {
    const t = ascii(b, 8, 4);
    if (t === 'WEBP') return K('image/webp', 'webp', 'WebP', true);
    if (t === 'WAVE') return K('audio/wav', 'wav', 'WAV');
  }
  if (b.length >= 12 && ascii(b, 4, 4) === 'ftyp') {
    const brand = ascii(b, 8, 4);
    if (brand === 'avif' || brand === 'avis') return K('image/avif', 'avif', 'AVIF', true);
    return K('video/mp4', 'mp4', 'MP4');
  }
  const text = asText(b);
  if (text != null) {
    if (/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(text)) return K('image/svg+xml', 'svg', 'SVG', true);
    return { ...K('text/plain', 'txt', tr('テキスト')), text: true };
  }
  return BIN;
}

// ---------- 画像を描いてよいか ----------
// 画像はデコードすると「幅×高さ×4 バイト」になる。小さなファイルで巨大な寸法を名乗る画像（展開の爆弾）で
// メモリを食いつぶされないよう、描く前にヘッダーから寸法を読み、上限を超えるもの・読めないものは描かない

const MAX_PIXELS = 50_000_000; // 約 200MB（カメラの写真はほぼ収まる）
const fits = new WeakMap(); // BLOB → 寸法が上限に収まるか

/**
 * BLOB を画像として描いてよいか。trusted：信用している DB か（していなければ safe の形式だけ）。
 * SVG は表示する大きさで描くので寸法では膨らまない
 */
export function previewable(b, trusted) {
  const k = sniff(b);
  if (!k.image || !b.length || !(trusted || k.safe)) return false;
  if (k.ext === 'svg') return true;
  if (!fits.has(b)) { const s = imageSize(b); fits.set(b, !!s && s.w > 0 && s.h > 0 && s.w * s.h <= MAX_PIXELS); }
  return fits.get(b);
}

/**
 * 画像の BLOB を <img> に出す URL（使い終わったら URL.revokeObjectURL。data: の URL に呼んでも害はない）。
 * SVG は data: にする：Blob URL はアプリと同じオリジンなので、新しいタブで開かれると中のスクリプトがアプリのデータに届く
 */
export const imageUrl = (b) => sniff(b).ext === 'svg'
  ? 'data:image/svg+xml;base64,' + toBase64(b)
  : URL.createObjectURL(new Blob([b], { type: sniff(b).mime }));

const dataChecks = new Map(); // data: の URL → { safe, fit }

/** data: の画像 URL を描いてよいか（中身を BLOB と同じに確かめる。base64 でないものは SVG だけ通す） */
export function dataUrlPreviewable(url, trusted) {
  let r = dataChecks.get(url);
  if (!r) {
    const head = /^data:([^,]*),/i.exec(url)?.[1] ?? '';
    let bytes = null;
    if (/;base64$/i.test(head)) try { bytes = fromBase64(url.slice(head.length + 6).replace(/\s/g, '')); } catch { /* 壊れた base64 */ }
    r = bytes ? { safe: sniff(bytes).safe, fit: previewable(bytes, true) } : { safe: false, fit: /^image\/svg\+xml\b/i.test(head) };
    if (dataChecks.size >= 200) dataChecks.clear();
    dataChecks.set(url, r);
  }
  return r.fit && (trusted || r.safe);
}

/** 画像の寸法 { w, h } をヘッダーから読む（デコードはしない）。読めなければ null */
export function imageSize(b) {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try { return SIZE[sniff(b).ext]?.(b, d) ?? null; } catch { return null; } // 途中で切れていれば DataView が RangeError
}

const bigger = (a, s) => (!a || s.w * s.h > a.w * a.h ? s : a);
const pngSize = (d, at = 0) => ({ w: d.getUint32(at + 16), h: d.getUint32(at + 20) });

const SIZE = {
  png: (b, d) => pngSize(d),
  // SOF のマーカー（C0〜CF のうち C4・C8・CC 以外）まで区切りをたどる
  jpg(b, d) {
    for (let i = 2; ;) {
      if (b[i] !== 0xff) return null;
      const m = d.getUint8(i + 1);
      if (m === 0xff) { i++; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: d.getUint16(i + 5), w: d.getUint16(i + 7) };
      if (m === 0xda || m === 0xd9) return null; // 画像のデータに入った・終わった
      i += m === 0x01 || (m >= 0xd0 && m <= 0xd7) ? 2 : 2 + d.getUint16(i + 2);
    }
  },
  // 画面の大きさと、各コマの位置・大きさのうち大きい方（コマが画面からはみ出しても描かれうる）
  gif(b, d) {
    let w = d.getUint16(6, true), h = d.getUint16(8, true);
    const table = (flags) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
    const skipBlocks = (i) => { while (b[i]) i += b[i] + 1; return i + 1; };
    for (let i = 13 + table(b[10]); ;) {
      const t = d.getUint8(i);
      if (t === 0x3b) return { w, h };
      if (t === 0x21) i = skipBlocks(i + 2);
      else if (t === 0x2c) {
        w = Math.max(w, d.getUint16(i + 1, true) + d.getUint16(i + 5, true));
        h = Math.max(h, d.getUint16(i + 3, true) + d.getUint16(i + 7, true));
        i = skipBlocks(i + 11 + table(b[i + 9]));
      } else return null;
    }
  },
  bmp: (b, d) => bmpSize(d, 14),
  // 各画像の中身（PNG か BMP）の寸法を読む。目録の幅・高さ（1 バイト）より大きな中身でも描かれうる
  ico(b, d) {
    let max = null;
    for (let i = 0, n = d.getUint16(4, true); i < n; i++) {
      const at = d.getUint32(6 + 16 * i + 12, true);
      if (b[at] === 0x89) max = bigger(max, pngSize(d, at));
      else { const s = bmpSize(d, at); max = bigger(max, { w: s.w, h: s.h / 2 }); } // 高さはマスクの分を含む
    }
    return max;
  },
  webp(b, d) {
    const t = ascii(b, 12, 4);
    if (t === 'VP8 ') return { w: d.getUint16(26, true) & 0x3fff, h: d.getUint16(28, true) & 0x3fff };
    if (t === 'VP8L') { const x = d.getUint32(21, true); return { w: (x & 0x3fff) + 1, h: ((x >>> 14) & 0x3fff) + 1 }; }
    if (t === 'VP8X') return { w: (d.getUint32(24, true) & 0xffffff) + 1, h: (d.getUint32(27, true) & 0xffffff) + 1 };
    return null;
  },
  // ispe の箱（画像ごとの寸法）のうち一番大きいもの
  avif(b, d) {
    let max = null;
    for (let i = 4; i + 16 <= b.length; i++) {
      if (b[i] === 0x69 && ascii(b, i, 4) === 'ispe') max = bigger(max, { w: d.getUint32(i + 8), h: d.getUint32(i + 12) });
    }
    return max;
  },
};

/** BMP の情報ヘッダー（at から）の寸法。古い形式（12 バイト）は 16 ビット、ほかは符号付き 32 ビット（高さが負なら上下逆） */
function bmpSize(d, at) {
  if (d.getUint32(at, true) === 12) return { w: d.getUint16(at + 4, true), h: d.getUint16(at + 6, true) };
  return { w: Math.abs(d.getInt32(at + 4, true)), h: Math.abs(d.getInt32(at + 8, true)) };
}

export function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export const fromBase64 = (s) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));

/** 16 進ダンプ（位置・16 進・ASCII）。width は 1 行のバイト数 */
export function hexDump(b, { max = 4096, width = 16 } = {}) {
  const n = Math.min(b.length, max);
  const lines = [];
  for (let i = 0; i < n; i += width) {
    const row = b.subarray(i, Math.min(i + width, n));
    const hex = [...row].map((x) => x.toString(16).padStart(2, '0')).join(' ').padEnd(width * 3 - 1);
    const chars = [...row].map((x) => (x >= 0x20 && x < 0x7f ? String.fromCharCode(x) : '.')).join('');
    lines.push(`${i.toString(16).padStart(6, '0')}  ${hex}  ${chars}`);
  }
  return lines.join('\n');
}

/** UTF-8 として読めて制御文字（タブ・改行以外）がなければ文字列を返す */
export function asText(b, max = 65536) {
  if (b.length === 0) return null;
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(b.length > max ? b.subarray(0, max) : b);
    return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s) ? null : s;
  } catch (e) {
    // 途中で切ったせいで末尾の文字が壊れた場合は、少し手前で切り直す
    if (b.length > max) return asText(b.subarray(0, max - 4), max);
    return null;
  }
}
