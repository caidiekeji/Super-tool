'use strict';
/* 备忘提醒：本地 JSON 存储，不联网。
   一条提醒 = { id, text, dueAt, createdAt, done, doneAt, firedAt }
   firedAt 只用来防重复弹窗；snooze 会把它清回 0 并把 dueAt 往后推。 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MINUTE = 60 * 1000;

class Reminders {
  constructor(file) {
    this.file = file;
    this.items = [];
    this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const data = JSON.parse(raw);
      this.items = Array.isArray(data && data.items) ? data.items.filter((x) => x && x.id) : [];
    } catch (_) {
      this.items = [];
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ items: this.items }, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (_) {}
  }

  list() {
    const all = this.items.slice().sort((a, b) => {
      if (!!a.done !== !!b.done) return a.done ? 1 : -1;
      return (a.dueAt || 0) - (b.dueAt || 0);
    });
    return {
      items: all,
      pending: all.filter((x) => !x.done).length,
    };
  }

  get(id) {
    return this.items.find((x) => x.id === id) || null;
  }

  add(payload) {
    const text = String((payload && payload.text) || '').trim();
    const dueAt = Number(payload && payload.dueAt) || 0;
    if (!text) return { ok: false, error: '先写点什么，再定时间' };
    if (!dueAt) return { ok: false, error: '时间没选对' };
    const item = {
      id: crypto.randomBytes(6).toString('hex'),
      text: text.slice(0, 500),
      dueAt,
      createdAt: Date.now(),
      done: false,
      doneAt: 0,
      firedAt: 0,
    };
    this.items.push(item);
    this.save();
    return { ok: true, item };
  }

  update(id, patch) {
    const item = this.get(id);
    if (!item) return { ok: false, error: '这条提醒不在了' };
    if (patch && typeof patch.text === 'string') item.text = patch.text.trim().slice(0, 500) || item.text;
    if (patch && patch.dueAt) {
      item.dueAt = Number(patch.dueAt) || item.dueAt;
      item.firedAt = 0;
      item.done = false;
    }
    this.save();
    return { ok: true, item };
  }

  done(id) {
    const item = this.get(id);
    if (!item) return { ok: false };
    item.done = true;
    item.doneAt = Date.now();
    item.firedAt = item.firedAt || Date.now();
    this.save();
    return { ok: true, item };
  }

  snooze(id, minutes) {
    const item = this.get(id);
    if (!item) return { ok: false };
    const m = Math.max(1, Math.min(24 * 60, Number(minutes) || 10));
    item.dueAt = Date.now() + m * MINUTE;
    item.firedAt = 0;
    item.done = false;
    this.save();
    return { ok: true, item, minutes: m };
  }

  remove(id) {
    const i = this.items.findIndex((x) => x.id === id);
    if (i < 0) return { ok: false };
    this.items.splice(i, 1);
    this.save();
    return { ok: true };
  }

  clearDone() {
    this.items = this.items.filter((x) => !x.done);
    this.save();
    return { ok: true };
  }

  /* 取出到点且没弹过的，顺手打上 firedAt，避免重复弹 */
  takeDue(now) {
    const t = now || Date.now();
    const due = this.items.filter((x) => !x.done && !x.firedAt && x.dueAt <= t);
    if (!due.length) return [];
    due.forEach((x) => {
      x.firedAt = t;
    });
    this.save();
    return due;
  }
}

module.exports = { Reminders };
