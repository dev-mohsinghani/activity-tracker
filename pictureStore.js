"use strict";

// Screenshots waiting to be uploaded, in a folder per person (each person
// uploads to their own place in the cloud). A picture's files and its event
// are saved here first, online or not; after the upload the event goes to the
// queue and the files are deleted. The file name in the cloud is chosen when
// it's taken, so trying again never leaves a second copy.
const fs = require("fs");
const path = require("path");
const { writeSafely, shiftEvent } = require("./eventQueue.js");

const MAX_PICTURES = 300;

class PictureStore {
  constructor(dir, { log = () => {}, max = MAX_PICTURES } = {}) {
    this.dir = dir;
    this.log = log;
    this.max = max;
  }

  folder(uid) {
    return path.join(this.dir, encodeURIComponent(uid));
  }

  // Oldest first: the names start with the time they were taken.
  list(uid) {
    try {
      return fs.readdirSync(this.folder(uid)).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
    } catch {
      return [];
    }
  }

  // picture: { file: <uuid>, day: "YYYY-MM-DD", item: { event, fix? } };
  // files: [{ version: "thumb" | "full", bytes }]
  add(uid, picture, files) {
    const name = `${String(picture.item.event.shot.at).padStart(15, "0")}-${picture.file}`;
    const folder = this.folder(uid);
    fs.mkdirSync(folder, { recursive: true });
    for (const { version, bytes } of files) fs.writeFileSync(path.join(folder, `${name}.${version}.webp`), Buffer.from(bytes));
    // Last: a picture counts only once its files are complete.
    writeSafely(path.join(folder, `${name}.json`), JSON.stringify({ ...picture, versions: files.map((f) => f.version) }));
    const all = this.list(uid);
    for (const old of all.slice(0, Math.max(0, all.length - this.max))) {
      this.remove(uid, old);
      this.log(`More than ${this.max} screenshots waiting; the oldest was dropped`);
    }
    return name;
  }

  read(uid, name) {
    const at = (suffix) => path.join(this.folder(uid), `${name}${suffix}`);
    const picture = JSON.parse(fs.readFileSync(at(".json"), "utf8"));
    return { ...picture, files: picture.versions.map((version) => ({ version, bytes: fs.readFileSync(at(`.${version}.webp`)) })) };
  }

  remove(uid, name) {
    const folder = this.folder(uid);
    let files = [];
    try {
      files = fs.readdirSync(folder);
    } catch {}
    // The .json first: what's left of a half-deleted picture isn't listed.
    for (const f of files.filter((x) => x.startsWith(`${name}.`)).sort((a, b) => Number(b.endsWith(".json")) - Number(a.endsWith(".json")))) {
      fs.rmSync(path.join(folder, f), { force: true });
    }
  }

  // See EventQueue.checked.
  checked(uid, diff) {
    for (const name of this.list(uid)) {
      const file = path.join(this.folder(uid), `${name}.json`);
      const picture = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!picture.item.fix) continue;
      if (diff) shiftEvent(picture.item, diff);
      delete picture.item.fix;
      writeSafely(file, JSON.stringify(picture));
    }
  }

  // Uploads what's waiting, oldest first. `upload({ file, day, files })`
  // answers with the pictures' places by size and throws when it can't.
  // A picture that can't be read is dropped, so it never blocks the others.
  async send(uid, upload, queue) {
    let sent = 0;
    for (const name of this.list(uid)) {
      let picture;
      try {
        picture = this.read(uid, name);
      } catch (error) {
        this.log(`A waiting screenshot couldn't be read: ${error.message}`);
        this.remove(uid, name);
        continue;
      }
      const img = await upload(picture);
      const { event, fix } = picture.item;
      queue.add(uid, [{ event: { ...event, shot: { ...event.shot, img } }, fix }]);
      this.remove(uid, name);
      sent++;
    }
    return sent;
  }
}

module.exports = { PictureStore, MAX_PICTURES };
