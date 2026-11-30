'use strict';
/** BLAKE3 内容哈希（纯 JS 实现，无需原生编译；用于回撤前比对与重复检测） */
const fs = require('fs');
const { blake3 } = require('@noble/hashes/blake3');

function toHex(u8) {
  let out = '';
  for (let i = 0; i < u8.length; i += 1) out += u8[i].toString(16).padStart(2, '0');
  return out;
}

function hashFileSync(filePath) {
  const h = blake3.create();
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(filePath, 'r');
  try {
    let read = 0;
    // eslint-disable-next-line no-cond-assign
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      h.update(buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return toHex(h.digest());
}

function hashBuffer(buf) {
  return toHex(blake3(new Uint8Array(buf)));
}

module.exports = { hashFileSync, hashBuffer, toHex };
