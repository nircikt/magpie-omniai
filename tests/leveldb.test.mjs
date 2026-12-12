// leveldb.test.mjs - LevelDB 读取模块测试（直接 import 真实源码，夹具全部临时构造）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import {
  snappyUncompress,
  walEntries,
  sstableEntries,
  decodeLocalStorageValue,
  localStorageKey,
  readLocalStorageDir,
  resetLeveldbCache
} from '../src/leveldb.mjs';

// ==================== 测试夹具构造工具 ====================

// Snappy literal 段（支持任意长度：tag 高 6 位 <60 直接放长度-1，否则 60..63 + 1..4 字节小端）
function snappyLiteral(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const len = buf.length;
  if (len >= 1 && len <= 60) {
    return Buffer.concat([Buffer.from([((len - 1) << 2) | 0]), buf]);
  }
  const v = len - 1;
  let extraBytes = 1;
  if (v > 0xff) extraBytes = 2;
  if (v > 0xffff) extraBytes = 3;
  if (v > 0xffffff) extraBytes = 4;
  const tag = ((59 + extraBytes) << 2) | 0;
  const lenBuf = Buffer.alloc(extraBytes);
  for (let i = 0; i < extraBytes; i++) lenBuf[i] = (v >>> (i * 8)) & 0xff;
  return Buffer.concat([Buffer.from([tag]), lenBuf, buf]);
}

// Snappy 流 = varint 未压缩长度 + 若干段
function snappyStream(uncompressedLen, ...chunks) {
  const lenBytes = [];
  let v = uncompressedLen;
  while (v >= 0x80) { lenBytes.push((v & 0x7f) | 0x80); v >>>= 7; }
  lenBytes.push(v & 0x7f);
  return Buffer.concat([Buffer.from(lenBytes), ...chunks]);
}

// WAL 记录：crc(4, 占位) + length(2 LE) + type(1) + payload
function walRecord(type, payload) {
  const header = Buffer.alloc(7);
  header.writeUInt32LE(0, 0);
  header.writeUInt16LE(payload.length, 4);
  header[6] = type;
  return Buffer.concat([header, payload]);
}

function varint32(val) {
  const bytes = [];
  let v = val >>> 0;
  while (v >= 0x80) { bytes.push((v & 0x7f) | 0x80); v >>>= 7; }
  bytes.push(v & 0x7f);
  return Buffer.from(bytes);
}

function varint64(val) {
  const bytes = [];
  let v = BigInt(val);
  while (v >= 0x80n) { bytes.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
  bytes.push(Number(v & 0x7fn));
  return Buffer.from(bytes);
}

// WriteBatch：sequence(8) + count(4 LE) + 条目（type + varint keyLen + key [+ varint valLen + value]）
function writeBatch(entries, sequence = 1) {
  const parts = [];
  const header = Buffer.alloc(12);
  header.writeBigUInt64LE(BigInt(sequence), 0);
  header.writeUInt32LE(entries.length, 8);
  parts.push(header);
  for (const e of entries) {
    parts.push(Buffer.from([e.type]));
    parts.push(varint32(e.key.length), e.key);
    if (e.type === 1) {
      parts.push(varint32(e.value.length), e.value);
    }
  }
  return Buffer.concat(parts);
}

// LevelDB 内部 key = 用户 key + 8 字节尾：(sequence << 8) | type 的 64 位小端
// 即尾首字节为 type（1=值, 0=删除），其后 7 字节为 sequence 小端
function internalKey(userKey, seq, type = 1) {
  const uk = Buffer.isBuffer(userKey) ? userKey : Buffer.from(userKey, 'latin1');
  const trailer = Buffer.alloc(8);
  trailer[0] = type;
  let s = BigInt(seq);
  for (let i = 1; i < 8; i++) { trailer[i] = Number(s & 0xffn); s >>= 8n; }
  return Buffer.concat([uk, trailer]);
}

function commonPrefixLen(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

// 块构造：自动前缀压缩（首条 shared=0 为 restart 点，后续复用与前一条的公共前缀）
function buildBlock(entries) {
  const parts = [];
  const restarts = [0];
  let offset = 0;
  let prevKey = Buffer.alloc(0);
  for (const e of entries) {
    const shared = commonPrefixLen(prevKey, e.ikey);
    const nonShared = e.ikey.length - shared;
    const header = Buffer.concat([
      varint32(shared), varint32(nonShared), varint32(e.value.length)
    ]);
    parts.push(header, e.ikey.subarray(shared), e.value);
    offset += header.length + nonShared + e.value.length;
    prevKey = e.ikey;
  }
  const restartBuf = Buffer.alloc(restarts.length * 4);
  for (let i = 0; i < restarts.length; i++) restartBuf.writeUInt32LE(restarts[i], i * 4);
  const numBuf = Buffer.alloc(4);
  numBuf.writeUInt32LE(restarts.length, 0);
  parts.push(restartBuf, numBuf);
  return Buffer.concat(parts);
}

const MAGIC = Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]);

// SSTable 构造：多个 data block（可分别指定压缩类型 0/1/2/4）+ index block + 48 字节 footer
// blocks: [[{ikey, value}, ...], ...]；compress: 每个 data block 的压缩类型数组
function buildSSTable(blocks, compress = []) {
  const parts = [];
  let offset = 0;
  const indexEntries = [];
  for (let bi = 0; bi < blocks.length; bi++) {
    const raw = buildBlock(blocks[bi]);
    const mode = compress[bi] ?? 0;
    let stored;
    if (mode === 1) {
      // 纯 literal 的合法 snappy 流
      stored = snappyStream(raw.length, snappyLiteral(raw));
    } else if (mode === 2) {
      stored = deflateSync(raw);
    } else {
      stored = raw; // mode 0 或未知类型（如 4）：原样存放
    }
    const trailer = Buffer.alloc(5); // 压缩类型(1) + crc(4, 占位)
    trailer[0] = mode;
    const handle = Buffer.concat([varint64(offset), varint64(stored.length)]);
    const lastKey = blocks[bi][blocks[bi].length - 1].ikey;
    indexEntries.push({ ikey: lastKey, value: handle });
    parts.push(stored, trailer);
    offset += stored.length + 5;
  }
  const indexRaw = buildBlock(indexEntries);
  const indexTrailer = Buffer.alloc(5);
  const indexOffset = offset;
  parts.push(indexRaw, indexTrailer);

  const footer = Buffer.alloc(48);
  const metaHandle = Buffer.concat([varint64(0), varint64(0)]);
  const indexHandle = Buffer.concat([varint64(indexOffset), varint64(indexRaw.length)]);
  Buffer.concat([metaHandle, indexHandle]).copy(footer, 0);
  MAGIC.copy(footer, 40);
  parts.push(footer);
  return Buffer.concat(parts);
}

// LocalStorage 值：0x01 + UTF-8
function lsValue(str) {
  return Buffer.concat([Buffer.from([0x01]), Buffer.from(str, 'utf8')]);
}

const ORIGIN = 'https://sub.omniai.cc';
const TOKEN_KEY = localStorageKey(ORIGIN, 'auth_token');
const USER_KEY = localStorageKey(ORIGIN, 'auth_user');

// ==================== snappyUncompress ====================

describe('snappyUncompress', () => {
  it('短 literal（长度<=60）', () => {
    const compressed = snappyStream(5, snappyLiteral('hello'));
    assert.deepEqual(snappyUncompress(compressed), Buffer.from('hello'));
  });

  it('长 literal（多字节长度字段）', () => {
    const data = Buffer.alloc(300, 0x61); // 300 个 'a'，长度-1=299 需要 2 字节
    const compressed = snappyStream(300, snappyLiteral(data));
    assert.deepEqual(snappyUncompress(compressed), data);
  });

  it('copy1 基本拷贝（offset<=255）', () => {
    // literal "abcd" + copy1 len=4 offset=4 -> "abcdabcd"
    const lit = snappyLiteral('abcd');
    const tag = 0x01 | ((4 - 4) << 2) | (((4 >> 8) & 7) << 5);
    const copy = Buffer.from([tag, 4 & 0xff]);
    const compressed = snappyStream(8, lit, copy);
    assert.equal(snappyUncompress(compressed).toString(), 'abcdabcd');
  });

  it('copy1 高位偏移（offset>255，tag 高 3 位参与）', () => {
    const data = Buffer.alloc(300);
    for (let i = 0; i < 300; i++) data[i] = 0x41 + (i % 26);
    const lit = snappyLiteral(data);
    // copy1 len=4 offset=300：高 3 位 = 300>>8 = 1，低 8 位 = 44
    const tag = 0x01 | ((4 - 4) << 2) | (((300 >> 8) & 7) << 5);
    const copy = Buffer.from([tag, 300 & 0xff]);
    const compressed = snappyStream(304, lit, copy);
    const expected = Buffer.concat([data, data.subarray(0, 4)]);
    assert.deepEqual(snappyUncompress(compressed), expected);
  });

  it('copy2 拷贝', () => {
    const lit = snappyLiteral('xy');
    // copy2 len=2 offset=2：tag = 0x02 | ((2-1)<<2)
    const copy = Buffer.from([0x02 | (1 << 2), 0x02, 0x00]);
    const compressed = snappyStream(4, lit, copy);
    assert.equal(snappyUncompress(compressed).toString(), 'xyxy');
  });

  it('copy4 拷贝', () => {
    const lit = snappyLiteral('abcd');
    // copy4 len=4 offset=4：tag = 0x03 | ((4-1)<<2)
    const copy = Buffer.from([0x03 | (3 << 2), 0x04, 0x00, 0x00, 0x00]);
    const compressed = snappyStream(8, lit, copy);
    assert.equal(snappyUncompress(compressed).toString(), 'abcdabcd');
  });

  it('重叠拷贝（offset < len 逐字节复制）', () => {
    // literal "a" + copy2 len=6 offset=1 -> "aaaaaaa"
    const lit = snappyLiteral('a');
    const copy = Buffer.from([0x02 | ((6 - 1) << 2), 0x01, 0x00]);
    const compressed = snappyStream(7, lit, copy);
    assert.equal(snappyUncompress(compressed).toString(), 'aaaaaaa');
  });

  it('声明长度与实际输出不符必须抛错', () => {
    const compressed = snappyStream(100, snappyLiteral('hi'));
    assert.throws(() => snappyUncompress(compressed), /snappy:/);
  });

  it('截断流必须抛错', () => {
    assert.throws(() => snappyUncompress(Buffer.from([0x05])), /snappy:/);
    // copy2 缺偏移字节
    const bad = snappyStream(4, snappyLiteral('xy'), Buffer.from([0x06]));
    assert.throws(() => snappyUncompress(bad), /snappy:/);
  });

  it('非法偏移（0 或超过已输出长度）必须抛错', () => {
    const lit = snappyLiteral('ab');
    const zeroOffset = Buffer.from([0x02 | (1 << 2), 0x00, 0x00]);
    assert.throws(() => snappyUncompress(snappyStream(4, lit, zeroOffset)), /snappy:/);
    const bigOffset = Buffer.from([0x02 | (1 << 2), 0xff, 0x00]);
    assert.throws(() => snappyUncompress(snappyStream(4, lit, bigOffset)), /snappy:/);
  });
});

// ==================== walEntries ====================

describe('walEntries', () => {
  it('FULL 记录还原 key/value', () => {
    const batch = writeBatch([
      { type: 1, key: Buffer.from('key1'), value: Buffer.from('val1') }
    ]);
    const block = Buffer.alloc(32768);
    walRecord(1, batch).copy(block, 0);
    const entries = walEntries(block);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].key, 'key1');
    assert.equal(entries[0].type, 1);
    assert.deepEqual(entries[0].value, Buffer.from('val1'));
  });

  it('FIRST+MIDDLE+LAST 分片拼接', () => {
    const batch = writeBatch([
      { type: 1, key: Buffer.from('key2'), value: Buffer.from('val2') }
    ]);
    const r1 = walRecord(2, batch.subarray(0, 4));
    const r2 = walRecord(3, batch.subarray(4, 8));
    const r3 = walRecord(4, batch.subarray(8));
    const block = Buffer.alloc(32768);
    let off = 0;
    for (const r of [r1, r2, r3]) { r.copy(block, off); off += r.length; }
    const entries = walEntries(block);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].key, 'key2');
    assert.deepEqual(entries[0].value, Buffer.from('val2'));
  });

  it('分片跨 32KiB 块边界拼接', () => {
    const bigVal = Buffer.alloc(40000, 0x7a);
    const batch = writeBatch([
      { type: 1, key: Buffer.from('bigkey'), value: bigVal }
    ]);
    // FIRST 恰好占满第一块（留 3 字节零填充，不足 7 字节头）
    const firstLen = 32768 - 7 - 3;
    const chunk1 = batch.subarray(0, firstLen);
    const chunk2 = batch.subarray(firstLen, firstLen + 1000);
    const chunk3 = batch.subarray(firstLen + 1000);
    const buf = Buffer.alloc(65536);
    let off = 0;
    walRecord(2, chunk1).copy(buf, off); off = 32768; // 第二块开头
    const r2 = walRecord(3, chunk2); r2.copy(buf, off); off += r2.length;
    walRecord(4, chunk3).copy(buf, off);
    const entries = walEntries(buf);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].key, 'bigkey');
    assert.deepEqual(entries[0].value, bigVal);
  });

  it('删除条目带 type:0 墓碑标记（供上层撤销旧值）', () => {
    const batch = writeBatch([
      { type: 1, key: Buffer.from('keep'), value: Buffer.from('yes') },
      { type: 0, key: Buffer.from('del') }
    ]);
    const block = Buffer.alloc(32768);
    walRecord(1, batch).copy(block, 0);
    const entries = walEntries(block);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].key, 'keep');
    assert.equal(entries[0].type, 1);
    assert.equal(entries[1].key, 'del');
    assert.equal(entries[1].type, 0);
    assert.equal(entries[1].value.length, 0);
  });

  it('WriteBatch sequence 按条目递增，Put 与 Delete 都保留序号', () => {
    const batch = writeBatch([
      { type: 1, key: Buffer.from('k'), value: Buffer.from('first') },
      { type: 0, key: Buffer.from('k') },
      { type: 1, key: Buffer.from('k'), value: Buffer.from('last') },
    ], 40);
    const entries = walEntries(walRecord(1, batch));
    assert.deepEqual(entries.map(e => e.seq), [40, 41, 42]);
  });

  it('同文件内后写覆盖先写（按记录顺序）', () => {
    const b1 = writeBatch([{ type: 1, key: Buffer.from('k'), value: Buffer.from('old') }], 1);
    const b2 = writeBatch([{ type: 1, key: Buffer.from('k'), value: Buffer.from('new') }], 2);
    const block = Buffer.alloc(32768);
    let off = 0;
    const r1 = walRecord(1, b1); r1.copy(block, off); off += r1.length;
    walRecord(1, b2).copy(block, off);
    const entries = walEntries(block);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].value.toString(), 'old');
    assert.equal(entries[1].value.toString(), 'new');
  });
});

// ==================== sstableEntries ====================

describe('sstableEntries', () => {
  it('未压缩 SSTable 基本解析（内部 key 剥掉 8 字节尾）', () => {
    const sst = buildSSTable([[
      { ikey: internalKey('alpha', 10), value: Buffer.from('v1') },
      { ikey: internalKey('beta', 11), value: Buffer.from('v2') }
    ]]);
    const entries = sstableEntries(sst);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].key, 'alpha');
    assert.equal(entries[0].seq, 10);
    assert.equal(entries[0].type, 1);
    assert.equal(entries[1].key, 'beta');
    assert.deepEqual(entries[1].value, Buffer.from('v2'));
  });

  it('前缀压缩还原（防 token 截断的核心回归）', () => {
    const k1 = internalKey(TOKEN_KEY, 100);
    const k2 = internalKey(USER_KEY, 101);
    // 两条 key 共享长前缀，第二条只存 delta；还原必须完整
    assert.ok(commonPrefixLen(k1, k2) > 20);
    const sst = buildSSTable([[
      { ikey: k1, value: lsValue('tok123') },
      { ikey: k2, value: lsValue('usr456') }
    ]]);
    const entries = sstableEntries(sst);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].key, TOKEN_KEY);
    assert.equal(entries[1].key, USER_KEY);
    assert.ok(entries[1].key.endsWith('auth_user'));
    assert.equal(decodeLocalStorageValue(entries[0].value), 'tok123');
    assert.equal(decodeLocalStorageValue(entries[1].value), 'usr456');
  });

  it('同用户 key 多版本只保留 sequence 最大者（旧不覆盖新）', () => {
    // LevelDB 排序：同用户 key 时 sequence 降序，新的在前
    const sst = buildSSTable([[
      { ikey: internalKey('dup', 200), value: Buffer.from('new') },
      { ikey: internalKey('dup', 100), value: Buffer.from('old') }
    ]]);
    const entries = sstableEntries(sst);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].seq, 200);
    assert.equal(entries[0].value.toString(), 'new');
  });

  it('删除墓碑以 type:0 返回', () => {
    const sst = buildSSTable([[
      { ikey: internalKey('gone', 300, 0), value: Buffer.alloc(0) },
      { ikey: internalKey('gone', 200, 1), value: Buffer.from('stale') }
    ]]);
    const entries = sstableEntries(sst);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].type, 0);
    assert.equal(entries[0].seq, 300);
  });

  it('snappy 压缩数据块', () => {
    const sst = buildSSTable([[
      { ikey: internalKey('snappykey', 1), value: lsValue('snappy-val') }
    ]], [1]);
    const entries = sstableEntries(sst);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].key, 'snappykey');
    assert.equal(decodeLocalStorageValue(entries[0].value), 'snappy-val');
  });

  it('zlib 压缩数据块', () => {
    const sst = buildSSTable([[
      { ikey: internalKey('zlibkey', 1), value: lsValue('zlib-val') }
    ]], [2]);
    const entries = sstableEntries(sst);
    assert.equal(entries.length, 1);
    assert.equal(decodeLocalStorageValue(entries[0].value), 'zlib-val');
  });

  it('未知压缩类型（zstd=4）跳过该块而不崩溃，其余块照常解析', () => {
    const sst = buildSSTable([
      [{ ikey: internalKey('aaa', 1), value: lsValue('in-zstd-block') }],
      [{ ikey: internalKey('zzz', 2), value: lsValue('readable') }]
    ], [4, 0]);
    const entries = sstableEntries(sst);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].key, 'zzz');
    assert.equal(decodeLocalStorageValue(entries[0].value), 'readable');
  });

  it('多数据块 + index 多条目', () => {
    const sst = buildSSTable([
      [{ ikey: internalKey('a1', 1), value: Buffer.from('v1') }],
      [{ ikey: internalKey('m1', 2), value: Buffer.from('v2') }],
      [{ ikey: internalKey('z1', 3), value: Buffer.from('v3') }]
    ], [0, 1, 2]);
    const entries = sstableEntries(sst);
    assert.equal(entries.length, 3);
    assert.deepEqual(entries.map(e => e.key), ['a1', 'm1', 'z1']);
  });

  it('magic 校验失败抛错', () => {
    assert.throws(() => sstableEntries(Buffer.alloc(48)), /sstable:/);
  });

  it('过小文件抛错', () => {
    assert.throws(() => sstableEntries(Buffer.alloc(10)), /sstable:/);
  });
});

// ==================== decodeLocalStorageValue ====================

describe('decodeLocalStorageValue', () => {
  it('0x01 + UTF-8', () => {
    const buf = Buffer.concat([Buffer.from([0x01]), Buffer.from('你好 hello')]);
    assert.equal(decodeLocalStorageValue(buf), '你好 hello');
  });

  it('0x00 + UTF-16LE', () => {
    const buf = Buffer.concat([Buffer.from([0x00]), Buffer.from('hi 世', 'utf16le')]);
    assert.equal(decodeLocalStorageValue(buf), 'hi 世');
  });

  it('空 Buffer 返回 null', () => {
    assert.equal(decodeLocalStorageValue(Buffer.alloc(0)), null);
  });

  it('只有编码字节无内容返回 null', () => {
    assert.equal(decodeLocalStorageValue(Buffer.from([0x01])), null);
  });

  it('非法首字节返回 null', () => {
    assert.equal(decodeLocalStorageValue(Buffer.from([0x02, 0x41])), null);
  });
});

// ==================== localStorageKey ====================

describe('localStorageKey', () => {
  it('格式：_ + origin + \\x00\\x01 + name', () => {
    assert.equal(localStorageKey(ORIGIN, 'auth_token'), '_https://sub.omniai.cc\x00\x01auth_token');
  });
});

// ==================== readLocalStorageDir ====================

describe('readLocalStorageDir', () => {
  it('从 .ldb 与 .log 中读取 auth_token / auth_user', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-ls-'));
    try {
      const sst = buildSSTable([[
        { ikey: internalKey(TOKEN_KEY, 10), value: lsValue('jwt-token-value') }
      ]]);
      writeFileSync(join(dir, '000001.ldb'), sst);

      const batch = writeBatch([
        { type: 1, key: Buffer.from(USER_KEY, 'latin1'), value: lsValue('user123') }
      ]);
      const logBlock = Buffer.alloc(32768);
      walRecord(1, batch).copy(logBlock, 0);
      writeFileSync(join(dir, '000002.log'), logBlock);

      const result = readLocalStorageDir(dir, ORIGIN, ['auth_token', 'auth_user']);
      assert.equal(result.values['auth_token'], 'jwt-token-value');
      assert.equal(result.values['auth_user'], 'user123');
      assert.equal(result.files, 2);
      assert.equal(result.skipped.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('坏文件记入 skipped 且不抛错', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-ls-bad-'));
    try {
      writeFileSync(join(dir, 'bad.ldb'), Buffer.from('not a real sstable'));
      const result = readLocalStorageDir(dir, ORIGIN, ['auth_token']);
      assert.equal(result.files, 1);
      assert.equal(result.skipped.length, 1);
      assert.equal(result.skipped[0].file, 'bad.ldb');
      assert.equal(result.skipped[0].reason, 'parse_failed');
      assert.deepEqual(result.values, {});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('目录不存在返回空结果', () => {
    const result = readLocalStorageDir(
      join(tmpdir(), 'definitely-not-exist-' + Date.now()),
      ORIGIN, ['auth_token']
    );
    assert.deepEqual(result.values, {});
    assert.equal(result.files, 0);
    assert.deepEqual(result.skipped, []);
  });

  it('mtime 新的文件覆盖旧文件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-ls-override-'));
    try {
      const oldSst = buildSSTable([[
        { ikey: internalKey(TOKEN_KEY, 1), value: lsValue('old-token') }
      ]]);
      const newSst = buildSSTable([[
        { ikey: internalKey(TOKEN_KEY, 2), value: lsValue('new-token') }
      ]]);
      const oldPath = join(dir, '000001.ldb');
      const newPath = join(dir, '000002.ldb');
      writeFileSync(oldPath, oldSst);
      writeFileSync(newPath, newSst);
      const now = new Date();
      const past = new Date(now.getTime() - 60000);
      utimesSync(oldPath, past, past);
      utimesSync(newPath, now, now);

      const result = readLocalStorageDir(dir, ORIGIN, ['auth_token']);
      assert.equal(result.values['auth_token'], 'new-token');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('同 mtime 时 WAL 比 ldb 新', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-ls-sametime-'));
    try {
      const sst = buildSSTable([[
        { ikey: internalKey(TOKEN_KEY, 1), value: lsValue('ldb-token') }
      ]]);
      writeFileSync(join(dir, '000001.ldb'), sst);
      const batch = writeBatch([
        { type: 1, key: Buffer.from(TOKEN_KEY, 'latin1'), value: lsValue('wal-token') }
      ]);
      const logBlock = Buffer.alloc(32768);
      walRecord(1, batch).copy(logBlock, 0);
      writeFileSync(join(dir, '000002.log'), logBlock);
      const t = new Date();
      utimesSync(join(dir, '000001.ldb'), t, t);
      utimesSync(join(dir, '000002.log'), t, t);

      const result = readLocalStorageDir(dir, ORIGIN, ['auth_token']);
      assert.equal(result.values['auth_token'], 'wal-token');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('同文件内旧记录不覆盖新记录（SST sequence 降序去重）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-ls-dedup-'));
    try {
      const sst = buildSSTable([[
        { ikey: internalKey(TOKEN_KEY, 500), value: lsValue('newest-token') },
        { ikey: internalKey(TOKEN_KEY, 400), value: lsValue('older-token') }
      ]]);
      writeFileSync(join(dir, '000001.ldb'), sst);
      const result = readLocalStorageDir(dir, ORIGIN, ['auth_token']);
      assert.equal(result.values['auth_token'], 'newest-token');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('跨文件以最大 sequence 为准：高 mtime 的旧 SST 不覆盖低 mtime 的新 WAL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-ls-seq-mtime-'));
    try {
      const oldSst = buildSSTable([[
        { ikey: internalKey(TOKEN_KEY, 10), value: lsValue('stale-token') }
      ]]);
      const batch = writeBatch([
        { type: 1, key: Buffer.from(TOKEN_KEY, 'latin1'), value: lsValue('current-token') }
      ], 11);
      const logBlock = Buffer.alloc(32768);
      walRecord(1, batch).copy(logBlock, 0);
      const sstPath = join(dir, '000001.ldb');
      const logPath = join(dir, '000002.log');
      writeFileSync(sstPath, oldSst);
      writeFileSync(logPath, logBlock);
      const now = new Date();
      const past = new Date(now.getTime() - 60000);
      utimesSync(sstPath, now, now);
      utimesSync(logPath, past, past);

      const result = readLocalStorageDir(dir, ORIGIN, ['auth_token']);
      assert.equal(result.values.auth_token, 'current-token');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('低 mtime 的新删除墓碑优先于高 mtime 的旧 SST（不复活）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-ls-seq-tombstone-mtime-'));
    try {
      const oldSst = buildSSTable([[
        { ikey: internalKey(TOKEN_KEY, 10), value: lsValue('stale-token') }
      ]]);
      const batch = writeBatch([{ type: 0, key: Buffer.from(TOKEN_KEY, 'latin1') }], 11);
      const logBlock = Buffer.alloc(32768);
      walRecord(1, batch).copy(logBlock, 0);
      const sstPath = join(dir, '000001.ldb');
      const logPath = join(dir, '000002.log');
      writeFileSync(sstPath, oldSst);
      writeFileSync(logPath, logBlock);
      const now = new Date();
      const past = new Date(now.getTime() - 60000);
      utimesSync(sstPath, now, now);
      utimesSync(logPath, past, past);

      const result = readLocalStorageDir(dir, ORIGIN, ['auth_token']);
      assert.equal(result.values.auth_token, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const [oldFormat, newFormat] of [['ldb', 'ldb'], ['log', 'log'], ['log', 'ldb']]) {
    for (const deleted of [false, true]) {
      it(`sequence 合并 ${oldFormat}->${newFormat}，旧文件 mtime 较新，最新操作 ${deleted ? 'Delete' : 'Put'}`, () => {
        const dir = mkdtempSync(join(tmpdir(), 'test-ls-seq-matrix-'));
        try {
          function fixture(format, seq, type, text) {
            if (format === 'ldb') return buildSSTable([[
              { ikey: internalKey(TOKEN_KEY, seq, type), value: type ? lsValue(text) : Buffer.alloc(0) }
            ]]);
            return walRecord(1, writeBatch([
              { type, key: Buffer.from(TOKEN_KEY, 'latin1'), value: type ? lsValue(text) : Buffer.alloc(0) }
            ], seq));
          }
          const oldPath = join(dir, `000001.${oldFormat}`);
          const newPath = join(dir, `000002.${newFormat}`);
          writeFileSync(oldPath, fixture(oldFormat, 100, 1, 'old-value'));
          writeFileSync(newPath, fixture(newFormat, 101, deleted ? 0 : 1, 'new-value'));
          const now = new Date();
          const past = new Date(now.getTime() - 60000);
          utimesSync(oldPath, now, now);
          utimesSync(newPath, past, past);
          const result = readLocalStorageDir(dir, ORIGIN, ['auth_token']);
          assert.equal(result.values.auth_token, deleted ? undefined : 'new-value');
          assert.equal(result.skipped.length, 0);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    }
  }

  it('新 WAL 中的删除墓碑撤销旧 ldb 值（不复活）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-ls-tombstone-wal-'));
    try {
      const sst = buildSSTable([[
        { ikey: internalKey(TOKEN_KEY, 1), value: lsValue('deleted-token') }
      ]]);
      const ldbPath = join(dir, '000001.ldb');
      writeFileSync(ldbPath, sst);

      const batch = writeBatch([{ type: 0, key: Buffer.from(TOKEN_KEY, 'latin1') }], 2);
      const logBlock = Buffer.alloc(32768);
      walRecord(1, batch).copy(logBlock, 0);
      const logPath = join(dir, '000002.log');
      writeFileSync(logPath, logBlock);

      const now = new Date();
      const past = new Date(now.getTime() - 60000);
      utimesSync(ldbPath, past, past);
      utimesSync(logPath, now, now);

      const result = readLocalStorageDir(dir, ORIGIN, ['auth_token']);
      assert.equal(result.values['auth_token'], undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('新 ldb 中的删除墓碑撤销旧 ldb 值（不复活）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-ls-tombstone-ldb-'));
    try {
      const oldSst = buildSSTable([[
        { ikey: internalKey(TOKEN_KEY, 1), value: lsValue('stale-token') }
      ]]);
      const newSst = buildSSTable([[
        { ikey: internalKey(TOKEN_KEY, 9, 0), value: Buffer.alloc(0) }
      ]]);
      const oldPath = join(dir, '000001.ldb');
      const newPath = join(dir, '000002.ldb');
      writeFileSync(oldPath, oldSst);
      writeFileSync(newPath, newSst);
      const now = new Date();
      const past = new Date(now.getTime() - 60000);
      utimesSync(oldPath, past, past);
      utimesSync(newPath, now, now);

      const result = readLocalStorageDir(dir, ORIGIN, ['auth_token']);
      assert.equal(result.values['auth_token'], undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('兼容旧版 \\x00 前缀变体（无 \\x01 版本字节）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-ls-legacy-'));
    try {
      const legacyKey = `_${ORIGIN}\x00auth_token`;
      const sst = buildSSTable([[
        { ikey: internalKey(legacyKey, 1), value: lsValue('legacy-token') }
      ]]);
      writeFileSync(join(dir, '000001.ldb'), sst);
      const result = readLocalStorageDir(dir, ORIGIN, ['auth_token']);
      assert.equal(result.values['auth_token'], 'legacy-token');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ==================== resetLeveldbCache ====================

describe('resetLeveldbCache', () => {
  it('导出且可调用', () => {
    assert.equal(typeof resetLeveldbCache, 'function');
    assert.doesNotThrow(() => resetLeveldbCache());
  });
});
