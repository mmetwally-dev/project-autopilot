import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {writeSearchIgnore, killStuckSearch} from './search-watchdog.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'search-watch-'));
try {
  fs.mkdirSync(path.join(root, '.autopilot', 'missions', 'current'), {recursive:true});
  fs.mkdirSync(path.join(root, '.autopilot', 'missions', 'old'), {recursive:true});
  fs.writeFileSync(path.join(root, '.autopilot', 'missions', 'current', 'PLAN.md'), 'needle');
  fs.writeFileSync(path.join(root, '.autopilot', 'missions', 'old', 'log'), 'needle');
  writeSearchIgnore(root, 'current');
  const search = spawnSync('rg', ['--hidden', '-l', 'needle', '.autopilot/'], {cwd:root, encoding:'utf8'});
  assert.equal(search.status, 0);
  assert.match(search.stdout, /current\/PLAN\.md/);
  assert.doesNotMatch(search.stdout, /old\/log/);
  const fake = (entries) => () => ({entries});
  const killed = [];
  const watch = {pid: 10, lastSilenceResetAt: 0};
  const opts = {now: 1000, silenceMs: 500, childMs: 500, scan: fake([{pid: 11, name:'rg', ageMs:600}, {pid:12, name:'node', ageMs:800}]), killFn: pid => killed.push(pid)};
  assert.deepEqual(killStuckSearch(watch, opts), [{pid:11, name:'rg'}]);
  assert.deepEqual(killed, [11]);
  assert.deepEqual(killStuckSearch(watch, {...opts, now:100}), []);
  assert.deepEqual(killStuckSearch(watch, {...opts, scan:fake([{pid:13, name:'find', ageMs:100}])}), []);
  const tied = fake([{pid:20, ppid:10, name:'bash', start:100, ageMs:800}, {pid:21, ppid:20, name:'rg', start:100, ageMs:800}]);
  killed.length = 0;
  assert.deepEqual(killStuckSearch(watch, {...opts, scan:tied}), [{pid:21, name:'rg'}]);
  assert.deepEqual(killed, [21]);
  killed.length = 0;
  const newerNode = fake([{pid:24, name:'node', start:102, ageMs:800}, {pid:23, name:'grep', start:101, ageMs:800}]);
  assert.deepEqual(killStuckSearch(watch, {...opts, scan:newerNode}), [{pid:23, name:'grep'}]);
  assert.deepEqual(killed, [23]);
  killed.length = 0;
  assert.deepEqual(killStuckSearch(watch, {...opts, scan:tied, now:100}), []);
  assert.deepEqual(killed, []);
  assert.deepEqual(killStuckSearch(watch, {...opts, scan:fake([{pid:10, name:'rg', start:100, ageMs:800}])}), []);
  const searches = fake([{pid:25, name:'rg', start:100, ageMs:800}, {pid:26, name:'find', start:100, ageMs:800}]);
  assert.deepEqual(killStuckSearch(watch, {...opts, scan:searches}), [{pid:26, name:'find'}]);
  let scans = 0;
  const reused = () => ({entries:[{pid:27, name:'rg', start:++scans, ageMs:800}]});
  assert.deepEqual(killStuckSearch(watch, {...opts, scan:reused}), []);
  if (process.platform === 'linux') {
    const child = spawn('rg', ['needle'], {stdio:['pipe', 'ignore', 'ignore']});
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({code, signal})));
    try {
      await new Promise(resolve => child.once('spawn', resolve));
      const liveWatch = {pid:process.pid, lastSilenceResetAt:Date.now() - 1000};
      assert.deepEqual(killStuckSearch(liveWatch, {silenceMs:1, childMs:1}), []);
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(killStuckSearch(liveWatch, {silenceMs:1, childMs:1})[0]?.pid, child.pid);
      assert.equal((await exited).signal, 'SIGKILL');
    } finally { try { child.kill('SIGKILL'); } catch {} }
  }
  const relay = fs.readFileSync(new URL('./autopilot.mjs', import.meta.url), 'utf8');
  assert.match(relay, /killStuckSearch\(idleWatch/);
  assert.match(relay, /SEARCH_WATCHDOG/);
  assert.match(relay, /Search the mission folder by exact path/);
  console.log('PASS: search ignore and watchdog (22 assertions on Linux)');
} finally { fs.rmSync(root, {recursive:true, force:true}); }
