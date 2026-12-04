import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {installVerifierBrowserWrapper, verifyBrowserProof, verifierBrowserBrief, redactBrowserOutput} from './verifier-browser.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-c24-'));
try {
  const scratch = path.join(root, 'scratch');
  const modules = path.join(root, 'playwright', 'node_modules');
  const pkg = path.join(modules, 'playwright');
  fs.mkdirSync(pkg, {recursive:true});
  fs.mkdirSync(scratch, {recursive:true});
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"playwright","main":"index.js"}');
  fs.writeFileSync(path.join(pkg, 'index.js'), `
const fs = require('fs');
const {EventEmitter} = require('events');
module.exports = {chromium: {async launch(launchOpts = {}) { return {launchOpts, async newContext() {return {
 tracing: {async start(){}, async stop(){}},
 async newPage(){const p = new EventEmitter(); p.url=()=> 'http://localhost/dashboard'; p.title=async()=> 'Dashboard'; p.evaluate=async()=> 1; p.goto=async()=>({status:()=>200}); p.waitForLoadState=async()=>{}; p.isClosed=()=>false; p.screenshot=async({path})=>fs.writeFileSync(path, Buffer.from('89504e470d0a1a0a01','hex')); return p;},
 async close(){} };}, async close(){}};}}, firefox:{}, webkit:{}, devices:{}, request:{}};
`);
  const script = path.join(scratch, 'check.mjs');
  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature';
  fs.writeFileSync(script, `import {chromium, firefox, webkit, devices, request} from 'playwright';
if (![chromium, firefox, webkit, devices, request].every(Boolean)) throw Error('missing exports');
const browser=await chromium.launch(); const context=await browser.newContext(); const page=await context.newPage();
if (!browser.launchOpts.args.includes('--no-sandbox')) throw Error('launch wrapper missing --no-sandbox');
if (browser.launchOpts.args.some(arg => arg.startsWith('--proxy-server='))) throw Error('unexpected proxy launch arg');
await page.goto('http://localhost/dashboard');
page.emit('request', {url:()=> 'https://service.example/pending'});
page.emit('console', {type:()=> 'error', text:()=> 'render failed'});
page.emit('requestfailed', {url:()=> 'https://service.example/failed', failure:()=>({errorText:'network error'})});
console.log('URL http://127.0.0.1:40599 telemetry=1');
console.log('Authorization: Bearer ${token}\\napikey: keyvalue\\nCookie: session=abc\\nSet-Cookie: foo=bar\\n' + process.env.TEST_PASSWORD);
await browser.close();`);
  const guard = path.join(root, 'guard');
  const run = path.join(root, 'run');
  const installed = installVerifierBrowserWrapper({guardDir:guard, runDir:run, scratchDir:scratch, repo:root, appCfg:{env:{NEXT_TELEMETRY_DISABLED:'1', TEST_PASSWORD:'secret-password', SHORT_TOKEN:'short7'}}, playwrightRuntime:{module:{nodeModulesDir:modules}}});
  const result = spawnSync(process.execPath, [installed.runnerPath, script], {encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
  const dir = path.join(run, 'browser-check');
  const savedEvidenceText = fs.readFileSync(path.join(dir, 'evidence.json'), 'utf8');
  const evidence = JSON.parse(savedEvidenceText);
  assert.equal(evidence.contentEvidence, 'captured');
  assert.equal(evidence.pages[0].navigated, true);
  assert.equal(evidence.pages[0].visibleTextLength, 1);
  assert.equal(evidence.pages[0].title, 'Dashboard');
  assert.equal(evidence.pages[0].url, 'http://localhost/dashboard');
  assert.deepEqual(evidence.pages[0].pendingRequests, ['https://service.example/pending']);
  assert.deepEqual(evidence.pages[0].consoleErrors, ['render failed']);
  assert.deepEqual(evidence.pages[0].failedRequests, [{url:'https://service.example/failed', failure:'network error'}]);
  evidence.pages = [];
  evidence.contentEvidence = 'none';
  fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify(evidence));
  assert.deepEqual(
    {ok: verifyBrowserProof(run).ok, contentEvidence: verifyBrowserProof(run).contentEvidence},
    {ok: true, contentEvidence: 'none'},
  );
  evidence.pages = [{navigated:false, visibleTextLength:0, pendingRequests:[]}];
  fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify(evidence));
  assert.equal(verifyBrowserProof(run).ok, true);
  evidence.pages = [{...evidence.pages[0], navigated:true, visibleTextLength:1}];
  fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify(evidence));
  assert.equal(verifyBrowserProof(run).reason, 'page_near_empty');
  evidence.pages[0].visibleTextLength = 100;
  evidence.pages[0].pendingRequests = ['https://service.example/pending'];
  fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify(evidence));
  assert.equal(verifyBrowserProof(run).reason, 'page_requests_pending');
  for (const content of [result.stdout, fs.readFileSync(path.join(dir, 'output.log'), 'utf8'), savedEvidenceText]) {
    for (const secret of [token, 'keyvalue', 'session=abc', 'foo=bar', 'secret-password']) assert.ok(!content.includes(secret), `leaked ${secret}`);
    assert.ok(content.includes('http://127.0.0.1:40599'), 'URL containing short non-secret env value was over-redacted');
    assert.ok(content.includes('telemetry=1'), 'short non-secret env value was over-redacted');
  }
  assert.equal(
    redactBrowserOutput('http://127.0.0.1:40599 nonsecret-long-val short7 secret-password custom@example.com', {
      NEXT_TELEMETRY_DISABLED: '1',
      APP_FEATURE_FLAG: 'nonsecret-long-val',
      SHORT_KEY: 'short7',
      API_SECRET: 'secret-password',
      E2E_ADMIN_EMAIL: 'custom@example.com',
    }, ['E2E_ADMIN_EMAIL']),
    'http://127.0.0.1:40599 nonsecret-long-val short7 <API_SECRET> <E2E_ADMIN_EMAIL>',
  );
  const brief = verifierBrowserBrief({session:{baseUrl:'http://localhost:3000'}, playwrightRuntime:{readyForLaunchProbe:true}});
  assert.match(brief, /FAILED\/INCOMPLETE/);
  assert.match(brief, /pending requests/);
  assert.match(brief, /content evidence: none/);
  console.log('c24 browser-check regressions passed');
} finally { fs.rmSync(root, {recursive:true, force:true}); }
