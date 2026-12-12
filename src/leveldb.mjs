// leveldb.mjs - Chromium Local Storage (LevelDB) 纯函数读取模块（零第三方依赖）
import { readFileSync, readdirSync, copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inflateSync } from 'node:zlib';

/**
 * Snappy 解压（纯 JS 实现）
 * @param {Buffer} input 压缩流
 * @returns {Buffer} 解压结果；坏数据抛 Error("snappy: ...")
 */
export function snappyUncompress(input) {
  if (!Buffer.isBuffer(input) || input.length === 0) {
    throw new Error('snappy: empty or non-buffer input');
  }
  let pos = 0;
  // 未压缩长度：varint
  let uncompressedLen = 0;
  let shift = 0;
  while (pos < input.length) {
    const b = input[pos++];
    uncompressedLen |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
    if (shift >= 35) throw new Error('snappy: varint too long for uncompressed length');
  }
  if (uncompressedLen < 0 || !Number.isFinite(uncompressedLen)) {
    throw new Error('snappy: invalid uncompressed length');
  }

  const output = Buffer.alloc(uncompressedLen);
  let outPos = 0;

  while (pos < input.length) {
    const tag = input[pos++];
    const type = tag & 0x03;

    if (type === 0) {
      // literal：高 6 位 0..59 表示长度-1；60..63 表示后跟 1..4 字节小端长度-1
      let len = (tag >> 2) & 0x3f;
      if (len < 60) {
        len += 1;
      } else {
        const extraBytes = len - 59;
        if (pos + extraBytes > input.length) throw new Error('snappy: truncated literal length');
        len = 0;
        for (let i = 0; i < extraBytes; i++) {
          len |= input[pos++] << (i * 8);
        }
        len = (len >>> 0) + 1;
      }
      if (pos + len > input.length) throw new Error('snappy: truncated literal data');
      if (outPos + len > uncompressedLen) throw new Error('snappy: output overflow');
      input.copy(output, outPos, pos, pos + len);
      outPos += len;
      pos += len;
    } else if (type === 1) {
      // copy1：长度 4..11（tag 位 2-4），偏移 11 位（tag 位 5-7 为高 3 位 + 1 字节低位）
      if (pos >= input.length) throw new Error('snappy: truncated copy1');
      const len = ((tag >> 2) & 0x07) + 4;
      const offset = (((tag >> 5) & 0x07) << 8) | input[pos++];
      if (offset === 0 || offset > outPos) throw new Error('snappy: invalid copy1 offset');
      if (outPos + len > uncompressedLen) throw new Error('snappy: output overflow');
      // 逐字节拷贝，支持重叠
      for (let i = 0; i < len; i++) {
        output[outPos] = output[outPos - offset];
        outPos++;
      }
    } else if (type === 2) {
      // copy2：长度 1..64（tag 位 2-7），偏移 2 字节小端
      if (pos + 2 > input.length) throw new Error('snappy: truncated copy2');
      const len = ((tag >> 2) & 0x3f) + 1;
      const offset = input[pos] | (input[pos + 1] << 8);
      pos += 2;
      if (offset === 0 || offset > outPos) throw new Error('snappy: invalid copy2 offset');
      if (outPos + len > uncompressedLen) throw new Error('snappy: output overflow');
      for (let i = 0; i < len; i++) {
        output[outPos] = output[outPos - offset];
        outPos++;
      }
    } else {
      // copy4：长度 1..64（tag 位 2-7），偏移 4 字节小端
      if (pos + 4 > input.length) throw new Error('snappy: truncated copy4');
      const len = ((tag >> 2) & 0x3f) + 1;
      const offset = (input[pos] | (input[pos + 1] << 8) | (input[pos + 2] << 16) | (input[pos + 3] << 24)) >>> 0;
      pos += 4;
      if (offset === 0 || offset > outPos) throw new Error('snappy: invalid copy4 offset');
      if (outPos + len > uncompressedLen) throw new Error('snappy: output overflow');
      for (let i = 0; i < len; i++) {
        output[outPos] = output[outPos - offset];
        outPos++;
      }
    }
  }

  if (outPos !== uncompressedLen) {
    throw new Error('snappy: output length mismatch');
  }
  return output;
}

// --- Varint 工具（防御坏数据：越界/超长立即抛错） ---
function readVarint32(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result >>> 0, bytesRead: pos - offset };
    shift += 7;
    if (shift >= 35) throw new Error('varint32: too many bytes');
  }
  throw new Error('varint32: unexpected end of buffer');
}

function readVarint64(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: Number(result), bytesRead: pos - offset };
    shift += 7n;
    if (shift >= 70n) throw new Error('varint64: too many bytes');
  }
  throw new Error('varint64: unexpected end of buffer');
}

// --- WAL 解析 ---
/**
 * 解析 LevelDB WAL (.log)：32KiB 块 + 7 字节记录头，分片拼接后按 WriteBatch 解析。
 * 返回 [{key, value, type, seq}]：type=1 写入（value 为数据），type=0 删除墓碑（value 为空 Buffer）。
 * key 用 latin1 解码（字节保真）；seq 为 WriteBatch 起始序号 + 条目索引。
 * @param {Buffer} buf
 * @returns {{key: string, value: Buffer, type: number, seq: number}[]}
 */
export function walEntries(buf) {
  const entries = [];
  const BLOCK_SIZE = 32768;
  let blockOffset = 0;
  let fragment = null;

  while (blockOffset < buf.length) {
    const blockEnd = Math.min(blockOffset + BLOCK_SIZE, buf.length);
    let pos = blockOffset;

    while (pos + 7 <= blockEnd) {
      // 记录头：crc(4) + length(2 LE) + type(1)
      const length = buf[pos + 4] | (buf[pos + 5] << 8);
      const type = buf[pos + 6];
      pos += 7;

      if (type === 0) {
        // 块尾零填充，跳过本块剩余
        break;
      }
      if (pos + length > blockEnd) {
        // 记录越界（损坏），跳过本块剩余
        break;
      }

      const payload = buf.subarray(pos, pos + length);
      pos += length;

      if (type === 1) {
        // FULL：完整 WriteBatch
        parseWriteBatch(payload, entries);
        fragment = null;
      } else if (type === 2) {
        // FIRST：分片开始
        fragment = Buffer.from(payload);
      } else if (type === 3) {
        // MIDDLE：分片中段
        if (fragment) fragment = Buffer.concat([fragment, payload]);
      } else if (type === 4) {
        // LAST：分片结束，拼接后解析
        if (fragment) {
          fragment = Buffer.concat([fragment, payload]);
          parseWriteBatch(fragment, entries);
          fragment = null;
        }
      } else {
        // 未知记录类型，跳过本块剩余
        break;
      }
    }
    blockOffset += BLOCK_SIZE;
  }

  return entries;
}

function parseWriteBatch(buf, entries) {
  if (buf.length < 12) return;
  // WriteBatch 头：sequence(8) + count(4 LE)
  const count = buf.readUInt32LE(8);
  const firstSequence = buf.readBigUInt64LE(0);
  let pos = 12;

  for (let i = 0; i < count && pos < buf.length; i++) {
    const type = buf[pos++];
    if (type === 1) {
      // Put：varint keyLen + key + varint valueLen + value
      const keyResult = readVarint32(buf, pos);
      pos += keyResult.bytesRead;
      const keyLen = keyResult.value;
      if (pos + keyLen > buf.length) break;
      const key = buf.toString('latin1', pos, pos + keyLen);
      pos += keyLen;

      const valResult = readVarint32(buf, pos);
      pos += valResult.bytesRead;
      const valLen = valResult.value;
      if (pos + valLen > buf.length) break;
      const value = Buffer.from(buf.subarray(pos, pos + valLen));
      pos += valLen;

      entries.push({ key, value, type: 1, seq: Number(firstSequence + BigInt(i)) });
    } else if (type === 0) {
      // Delete：varint keyLen + key。保留墓碑标记，供上层撤销旧值（防止已删 key 复活）
      const keyResult = readVarint32(buf, pos);
      pos += keyResult.bytesRead;
      const keyLen = keyResult.value;
      if (pos + keyLen > buf.length) break;
      const key = buf.toString('latin1', pos, pos + keyLen);
      pos += keyLen;
      entries.push({ key, value: Buffer.alloc(0), type: 0, seq: Number(firstSequence + BigInt(i)) });
    } else {
      break; // 未知条目类型，停止本批
    }
  }
}

// --- SSTable 解析 ---
const SSTABLE_MAGIC = Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]);

/**
 * 解析 LevelDB SSTable (.ldb)。
 * 内部 key = 用户 key + 8 字节尾（7 字节小端 sequence + 1 字节类型），本函数剥掉尾部，
 * 返回用户 key，并附带 seq/type 字段：type=1 值，type=0 删除墓碑（value 为空 Buffer）。
 * 同一用户 key 多版本时只保留 sequence 最大（最新）的一条，避免文件内旧记录覆盖新记录。
 * 数据块支持未压缩(0)/snappy(1)/zlib(2)；未知压缩类型（如 zstd=4）或坏块跳过该块继续。
 * @param {Buffer} buf
 * @returns {{key: string, value: Buffer, seq: number, type: number}[]}
 */
export function sstableEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 48) throw new Error('sstable: file too small');

  // 校验末尾 8 字节 magic
  if (!buf.subarray(buf.length - 8).equals(SSTABLE_MAGIC)) {
    throw new Error('sstable: invalid magic number');
  }

  // Footer（48 字节）：metaindex handle + index handle + padding + magic
  let pos = buf.length - 48;
  const metaIndexResult = readBlockHandle(buf, pos);
  pos += metaIndexResult.bytesRead;
  const indexResult = readBlockHandle(buf, pos);
  const indexHandle = indexResult.handle;

  // index block 必须可读，否则整个文件不可解析
  const indexBlockData = readBlock(buf, indexHandle.offset, indexHandle.size);
  if (!indexBlockData) throw new Error('sstable: index block compression unsupported');
  const indexEntries = parseBlock(indexBlockData);

  // 同一用户 key 取 sequence 最大者；order 保持首次出现顺序
  const best = new Map();
  const order = [];

  for (const idxEntry of indexEntries) {
    // index entry 的 value 是 data block 的 BlockHandle
    const handleBuf = idxEntry.value;
    let dataHandle;
    try {
      const offResult = readVarint64(handleBuf, 0);
      const sizeResult = readVarint64(handleBuf, offResult.bytesRead);
      dataHandle = { offset: offResult.value, size: sizeResult.value };
    } catch {
      continue; // 坏 handle，跳过该块
    }

    let dataBlockData;
    try {
      dataBlockData = readBlock(buf, dataHandle.offset, dataHandle.size);
    } catch {
      continue; // 越界/解压失败，跳过该块
    }
    if (!dataBlockData) continue; // 未知压缩类型，跳过该块

    let dataEntries;
    try {
      dataEntries = parseBlock(dataBlockData);
    } catch {
      continue; // 坏块，跳过
    }

    for (const e of dataEntries) {
      const kb = e.key;
      if (kb.length < 8) throw new Error('sstable: internal key too short');
      const userKey = kb.toString('latin1', 0, kb.length - 8);
      // 内部 key 尾 8 字节 = (sequence << 8) | type 的 64 位小端：
      // 首字节(len-8)是 type，其后 7 字节(len-7..len-1)是 sequence 小端
      const type = kb[kb.length - 8];
      let seq = 0;
      for (let i = kb.length - 1; i >= kb.length - 7; i--) {
        seq = seq * 256 + kb[i];
      }
      const prev = best.get(userKey);
      if (!prev) {
        best.set(userKey, { key: userKey, value: e.value, seq, type });
        order.push(userKey);
      } else if (seq > prev.seq) {
        best.set(userKey, { key: userKey, value: e.value, seq, type });
      }
    }
  }

  return order.map(k => best.get(k));
}

function readBlockHandle(buf, offset) {
  const offResult = readVarint64(buf, offset);
  let pos = offset + offResult.bytesRead;
  const sizeResult = readVarint64(buf, pos);
  pos += sizeResult.bytesRead;
  return {
    handle: { offset: offResult.value, size: sizeResult.value },
    bytesRead: pos - offset
  };
}

// 读一个块：数据 + 1 字节压缩类型 + 4 字节 crc（不校验）。未知压缩类型返回 null（跳过）。
function readBlock(fileBuf, offset, size) {
  if (offset < 0 || size < 0 || offset + size + 5 > fileBuf.length) {
    throw new Error('sstable: block out of bounds');
  }
  const raw = fileBuf.subarray(offset, offset + size);
  const compressionType = fileBuf[offset + size];

  if (compressionType === 0) {
    return Buffer.from(raw);
  } else if (compressionType === 1) {
    return snappyUncompress(raw);
  } else if (compressionType === 2) {
    return inflateSync(raw);
  }
  return null; // 未知压缩（如 zstd=4）：跳过该块而不是崩溃
}

// 解析块内 entry（含前缀压缩还原）。返回完整内部 key（Buffer）与 value。
function parseBlock(blockBuf) {
  if (blockBuf.length < 4) return [];
  const numRestarts = blockBuf.readUInt32LE(blockBuf.length - 4);
  const restartsStart = blockBuf.length - 4 - numRestarts * 4;
  if (restartsStart < 0 || restartsStart > blockBuf.length) {
    throw new Error('sstable: bad restart array');
  }

  const entries = [];
  let pos = 0;
  let prevKey = Buffer.alloc(0);

  while (pos < restartsStart) {
    const sharedResult = readVarint32(blockBuf, pos);
    pos += sharedResult.bytesRead;
    const nonSharedResult = readVarint32(blockBuf, pos);
    pos += nonSharedResult.bytesRead;
    const valueLenResult = readVarint32(blockBuf, pos);
    pos += valueLenResult.bytesRead;

    const shared = sharedResult.value;
    const nonShared = nonSharedResult.value;
    const valueLen = valueLenResult.value;

    if (shared > prevKey.length) throw new Error('sstable: shared exceeds previous key');
    if (pos + nonShared + valueLen > restartsStart) throw new Error('sstable: entry out of bounds');

    const keyDelta = blockBuf.subarray(pos, pos + nonShared);
    pos += nonShared;
    const value = Buffer.from(blockBuf.subarray(pos, pos + valueLen));
    pos += valueLen;

    // key = 上一条 key 的前 shared 字节 + key_delta
    const key = Buffer.alloc(shared + nonShared);
    prevKey.copy(key, 0, 0, shared);
    keyDelta.copy(key, shared);
    prevKey = key;

    entries.push({ key, value });
  }

  return entries;
}

// --- LocalStorage 值解码 ---
/**
 * 解码 Chromium LocalStorage 值：首字节 0x01=UTF-8，0x00=UTF-16LE。
 * 空/坏值返回 null。
 * @param {Buffer} value
 * @returns {string|null}
 */
export function decodeLocalStorageValue(value) {
  if (!Buffer.isBuffer(value) || value.length < 2) return null;
  const encoding = value[0];
  const data = value.subarray(1);
  if (encoding === 0x01) {
    return data.toString('utf8');
  } else if (encoding === 0x00) {
    return data.toString('utf16le');
  }
  return null;
}

/**
 * 构造 LocalStorage key：`_` + origin + `\x00\x01` + key 名
 * @param {string} origin
 * @param {string} name
 * @returns {string}
 */
export function localStorageKey(origin, name) {
  return `_${origin}\x00\x01${name}`;
}

/**
 * 读取目录下所有 .log/.ldb 并提取指定 key（只读：先复制到临时目录再解析，完毕清理）。
 * 覆盖顺序：WAL 与 SSTable 跨文件统一按 sequence 取最新；mtime 仅决定确定性的遍历顺序。
 * WAL 的每条操作序号为 batch 起始 sequence + 索引；保留墓碑序号，防止旧文件复活已删值。
 * 任何单文件失败记入 skipped 并继续；目录不存在返回空结果。
 * @param {string} dir
 * @param {string} origin
 * @param {string[]} names
 * @param {{tmpRoot?: string}} options
 * @returns {{values: Record<string,string>, files: number, skipped: {file:string,reason:string}[]}}
 */
export function readLocalStorageDir(dir, origin, names, { tmpRoot } = {}) {
  const result = { values: {}, files: 0, skipped: [] };
  // Across files, LevelDB sequence numbers—not filesystem mtime—define recency.
  // Compaction can rewrite old sequence numbers into a newly touched SSTable.
  const latest = new Map();
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    return result;
  }
  if (!stat.isDirectory()) return result;

  let files;
  try {
    files = readdirSync(dir);
  } catch {
    return result;
  }

  const targetFiles = files.filter(f => f.endsWith('.log') || f.endsWith('.ldb'));
  if (targetFiles.length === 0) return result;

  // Deterministic traversal only: sequence comparisons below decide the winning version.
  const fileInfos = targetFiles.map(f => {
    const fullPath = join(dir, f);
    let mtime = 0;
    try {
      mtime = statSync(fullPath).mtimeMs;
    } catch {
      // stat 失败按最旧处理，后续复制会失败并记入 skipped
    }
    return { name: f, path: fullPath, mtime, isLog: f.endsWith('.log') };
  }).sort((a, b) => {
    if (a.mtime !== b.mtime) return a.mtime - b.mtime;
    if (a.isLog && !b.isLog) return 1;
    if (!a.isLog && b.isLog) return -1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  // 临时目录（只创建/删除自己的）
  const baseTmp = tmpRoot || tmpdir();
  let tmpDir;
  try {
    tmpDir = mkdtempSync(join(baseTmp, 'magpie-omniai-ls-'));
  } catch {
    return result;
  }

  // 目标 key 映射：现行格式 \x00\x01，兼容旧版 \x00 前缀变体
  const wantedKeys = new Map();
  for (const name of names) {
    wantedKeys.set(localStorageKey(origin, name), name);
    wantedKeys.set(`_${origin}\x00${name}`, name);
  }

  try {
    for (const fi of fileInfos) {
      result.files++;
      const tmpFile = join(tmpDir, fi.name);
      try {
        // Windows 上被 Chrome 独占锁定的文件直接读会 EBUSY/EPERM，复制通常可行
        copyFileSync(fi.path, tmpFile);
      } catch {
        result.skipped.push({ file: fi.name, reason: 'copy_failed' });
        continue;
      }

      let buf;
      try {
        buf = readFileSync(tmpFile);
      } catch {
        result.skipped.push({ file: fi.name, reason: 'read_failed' });
        continue;
      }

      let entries;
      try {
        entries = fi.isLog ? walEntries(buf) : sstableEntries(buf);
      } catch {
        result.skipped.push({ file: fi.name, reason: 'parse_failed' });
        continue;
      }

      for (const entry of entries) {
        const nameMatch = wantedKeys.get(entry.key);
        if (!nameMatch) continue;
        const seq = Number(entry.seq);
        if (!Number.isSafeInteger(seq) || seq < 0) continue;
        const previous = latest.get(nameMatch);
        if (previous && seq < previous.seq) continue;
        // Keep tombstones in the version map so an older file can never resurrect a deleted key.
        latest.set(nameMatch, { seq, type: entry.type });
        if (entry.type === 0) {
          delete result.values[nameMatch];
          continue;
        }
        const decoded = decodeLocalStorageValue(entry.value);
        if (decoded !== null) result.values[nameMatch] = decoded;
      }
    }
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响结果
    }
  }

  return result;
}

/**
 * 清空模块级缓存（本模块无缓存，导出空函数满足接口约定）
 */
export function resetLeveldbCache() {
  // 无缓存
}
