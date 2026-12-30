import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  canReuseRetainedStack,
  checkRetainedStackStaticIdentity,
  isRetainableVerifierOutcome,
  verifierConfigDigest,
  computeEffectiveEnvDigest,
  retainedStackContinuationNote,
} from "./verifier-stack-reuse.mjs";
import { probeSessionReady, checkSessionLiveness, startAppSession } from "./app-net.mjs";
import { sanitizeProbeDetail, normalizeLivenessReason, runReadinessCheck, startAppServer, stopAllAppServersSync } from "./app-server.mjs";
import { checkVerifierDatabaseHealth } from "./verifier-db-prepare.mjs";

const fingerprint = {
  scope:"standalone:phase-0:verifier",
  orchestratorPid:process.pid,
  repoPath:"/tmp/repo-a",
  mission:"001-demo",
  phaseIndex:0,
  attempt:1,
  treeDigest:"tree",
  configDigest:"config",
  migrationsDigest:"migrations",
  envFileDigest:"env",
  effectiveEnvDigest:"eff-1",
};
const valid = {retained:fingerprint,current:{...fingerprint},appAlive:true,readyOk:true,dbPrepared:true,envFileConfigured:true};
test("reuse requires every guard", () => {
  assert.deepEqual(canReuseRetainedStack(valid), {reuse:true});
  for (const patch of [
    {retained:null}, {current:{...fingerprint,scope:"other"}}, {appAlive:false},
    {readyOk:false}, {dbPrepared:false}, {dbHealthOk:false}, {current:{...fingerprint,envFileDigest:null}},
    ...["treeDigest","configDigest","migrationsDigest","envFileDigest","effectiveEnvDigest"].map((key)=>({current:{...fingerprint,[key]:"changed"}})),
    {retained:{...fingerprint,treeDigest:""}}, {retained:{...fingerprint,configDigest:""}},
    // Missing strict binding fields must fail even when authorized:true.
    ...["orchestratorPid","repoPath","mission","phaseIndex","attempt","effectiveEnvDigest"].map((key)=>{
      const ret={...fingerprint,authorized:true}; delete ret[key];
      const cur={...fingerprint}; delete cur[key];
      return {retained:ret,current:cur,requireAuthorized:true};
    }),
  ]) assert.equal(canReuseRetainedStack({...valid,...patch}).reuse,false,JSON.stringify(patch));
});
test("strict identity binding and diagnostics", () => {
  const bound={
    ...fingerprint,
    authorized:true,
  };
  const base={retained:bound,current:{...bound},appAlive:true,readyOk:true,dbPrepared:true,dbHealthOk:true,envFileConfigured:true,requireAuthorized:true};
  assert.deepEqual(canReuseRetainedStack(base), {reuse:true});
  assert.deepEqual(canReuseRetainedStack({...base,retained:{...bound,authorized:false}}), {reuse:false,reason:"continuation not authorized by loop"});
  assert.deepEqual(canReuseRetainedStack({...base,current:{...bound,orchestratorPid:process.pid+1}}), {reuse:false,reason:"orchestrator process changed"});
  assert.deepEqual(canReuseRetainedStack({...base,current:{...bound,repoPath:"/tmp/repo-b"}}), {reuse:false,reason:"repository/worktree changed"});
  assert.deepEqual(canReuseRetainedStack({...base,current:{...bound,mission:"002-other"}}), {reuse:false,reason:"mission changed"});
  assert.deepEqual(canReuseRetainedStack({...base,current:{...bound,phaseIndex:1}}), {reuse:false,reason:"phase changed"});
  assert.deepEqual(canReuseRetainedStack({...base,current:{...bound,attempt:2}}), {reuse:false,reason:"verifier attempt changed"});
  assert.deepEqual(canReuseRetainedStack({...base,current:{...bound,effectiveEnvDigest:"eff-2"}}), {reuse:false,reason:"effective env changed"});
  assert.deepEqual(checkRetainedStackStaticIdentity({retained:{...bound,authorized:false},current:{...bound},envFileConfigured:true,requireAuthorized:true}), {reuse:false,reason:"continuation not authorized by loop"});
  assert.deepEqual(canReuseRetainedStack({...base,appAlive:false,appAliveReason:"namespace bridge (pid 123) is not alive"}), {reuse:false,reason:"namespace bridge (pid 123) is not alive"});
  assert.deepEqual(canReuseRetainedStack({...base,readyOk:false,readyReason:"HTTP 503 (mode=host, phase=http)"}), {reuse:false,reason:"HTTP 503 (mode=host, phase=http)"});
  assert.deepEqual(canReuseRetainedStack({...base,dbHealthOk:false,dbHealthReason:"verifier DB health check failed (exit code 1)"}), {reuse:false,reason:"verifier DB health check failed (exit code 1)"});
});
test("effectiveEnvDigest, continuation note, and probe sanitization", () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ap-effenv-"));
  try{
    fs.writeFileSync(path.join(dir,".env.test"),"FOO=bar\n");
    const cfg={env_file:".env.test",env:{A:"1"}};
    const d1=computeEffectiveEnvDigest(cfg,dir,{BASE:"one",PORT:"3000",APP_BASE_URL:"http://127.0.0.1:3000"});
    const d2=computeEffectiveEnvDigest(cfg,dir,{BASE:"one",PORT:"4000",APP_BASE_URL:"http://127.0.0.1:3000"});
    const dUrlChanged=computeEffectiveEnvDigest(cfg,dir,{BASE:"one",PORT:"3000",APP_BASE_URL:"http://127.0.0.1:4000"});
    const d3=computeEffectiveEnvDigest(cfg,dir,{BASE:"two"});
    assert.equal(d1,d2);
    assert.notEqual(d1,dUrlChanged);
    assert.notEqual(d1,d3);
    assert.equal(computeEffectiveEnvDigest({env_file:".env.missing"},dir,{}),null);
    const dbNote=retainedStackContinuationNote({baseUrl:"http://127.0.0.1:3000"},{dbPrepared:true});
    assert.match(dbNote,/prepared verifier database\/fixture state were REUSED/);
    assert.match(dbNote,/idempotent or attempt-scoped/);
    const nonDbNote=retainedStackContinuationNote({baseUrl:"http://127.0.0.1:3000"},{dbPrepared:false});
    assert.match(nonDbNote,/app server.*was REUSED/);
    assert.doesNotMatch(nonDbNote,/database\/fixture/);
    const sanitized=sanitizeProbeDetail("Bearer my-secret-token PASSWORD=hunter2 postgres://user:pass@host/db http://127.0.0.1:12345/ready?signature=opaque-test-value //cdn.example.test/private?sig=rel-secret /ready?signature=bare-secret /secret/path \"/secret/quoted\" path:/secret/path [/secret/path] eyJhbGciOiJIUzI1NiJ9.abcdefg.xyz");
    assert.doesNotMatch(sanitized,/my-secret-token|hunter2|user:pass|eyJhbGci|signature|opaque-test-value|127\.0\.0\.1:12345|cdn\.example\.test|rel-secret|bare-secret|\/secret\/path|\/secret\/quoted/);
    assert.equal(sanitizeProbeDetail("path:/secret/path"),"path:[redacted-path]");
    assert.equal(sanitizeProbeDetail("[/secret/path]"),"[[redacted-path]]");
    // Allowlisted liveness reason mapping never forwards URLs, paths, query strings, or free-form text.
    const urlLeak="http://127.0.0.1:12345/ready?signature=opaque-test-value";
    assert.equal(normalizeLivenessReason(urlLeak,"app server is not alive"),"app server is not alive");
    assert.equal(normalizeLivenessReason("host_bridge_dead"),"host bridge is not alive");
    assert.equal(normalizeLivenessReason("namespace bridge (pid 42) is not alive"),"namespace bridge (pid 42) is not alive");
    const leakCheck=checkSessionLiveness({liveness:()=>({alive:false,reason:urlLeak})});
    assert.equal(leakCheck.alive,false);
    assert.doesNotMatch(JSON.stringify(leakCheck),/signature|opaque-test-value|127\.0\.0\.1:12345|http:\/\//);
    const holderLeakCheck=checkSessionLiveness({holderPid:urlLeak});
    assert.deepEqual(holderLeakCheck,{alive:false,reason:"namespace holder is not alive"});
    const bridgeLeakCheck=checkSessionLiveness({bridgePids:[urlLeak]});
    assert.deepEqual(bridgeLeakCheck,{alive:false,reason:"host bridge is not alive"});
  }finally{ fs.rmSync(dir,{recursive:true,force:true}); }
});
test("probeSessionReady reports allowlisted diagnostics, hides query secrets/stderr, respects short deadlines, and verifies proxy protocol", async () => {
  // liveness() returning a URL with query secret must never leak via probeSessionReady or runReadinessCheck
  const livenessLeakSession={
    mode:"host",
    port:12345,
    baseUrl:"http://127.0.0.1:12345",
    liveness:()=>({alive:false,reason:"http://127.0.0.1:12345/ready?signature=opaque-test-value"}),
  };
  const livenessLeakRes=await probeSessionReady(livenessLeakSession,{urlPath:"/ready",timeoutMs:500,maxWaitMs:500});
  assert.equal(livenessLeakRes.ok,false);
  assert.equal(livenessLeakRes.phase,"liveness");
  assert.doesNotMatch(JSON.stringify(livenessLeakRes),/signature|opaque-test-value|127\.0\.0\.1:12345|http:\/\//);

  const directLeakRes=await runReadinessCheck({
    mode:"host",
    port:12345,
    urlPath:"/ready",
    checkAlive:()=>({alive:false,reason:"http://127.0.0.1:12345/ready?signature=opaque-test-value"}),
    timeoutMs:500,
    maxWaitMs:500,
  });
  assert.equal(directLeakRes.ok,false);
  assert.equal(directLeakRes.phase,"liveness");
  assert.doesNotMatch(JSON.stringify(directLeakRes),/signature|opaque-test-value|127\.0\.0\.1:12345|http:\/\//);

  // Late HTTP 200 resolving after deadline (50ms response with 10ms budget) must fail with timeout
  const lateOkRes=await runReadinessCheck({
    mode:"host",
    port:12345,
    urlPath:"/ok",
    probe:async()=>{ await new Promise((r)=>setTimeout(r,50)); return {ok:true,status:200}; },
    timeoutMs:10,
    maxWaitMs:10,
    retryDelayMs:0,
  });
  assert.equal(lateOkRes.ok,false);
  assert.equal(lateOkRes.timedOut,true);
  assert.equal(lateOkRes.errorCode,"ETIMEDOUT");
  assert.match(lateOkRes.reason,/timeout after/i);

  // Earlier concrete HTTP 503 preserved when a retry returns HTTP 200 after deadline
  let attempt503=0;
  const lateOkAfter503=await runReadinessCheck({
    mode:"host",
    port:12345,
    urlPath:"/ok",
    probe:async()=>{
      attempt503++;
      if(attempt503===1) return {ok:false,status:503};
      await new Promise((r)=>setTimeout(r,50));
      return {ok:true,status:200};
    },
    timeoutMs:25,
    maxWaitMs:25,
    retryDelayMs:0,
  });
  assert.equal(lateOkAfter503.ok,false);
  assert.equal(lateOkAfter503.status,503);
  assert.equal(lateOkAfter503.errorCode,null);
  assert.equal(lateOkAfter503.timedOut,false);
  assert.match(lateOkAfter503.reason,/HTTP 503/);

  // Earlier concrete exit code 7 preserved when a retry returns HTTP 200 after deadline
  let attemptExit=0;
  const lateOkAfterExit=await runReadinessCheck({
    mode:"host",
    port:12345,
    urlPath:"/ok",
    probe:async()=>{
      attemptExit++;
      if(attemptExit===1) return {ok:false,exitCode:7};
      await new Promise((r)=>setTimeout(r,50));
      return {ok:true,status:200};
    },
    timeoutMs:25,
    maxWaitMs:25,
    retryDelayMs:0,
  });
  assert.equal(lateOkAfterExit.ok,false);
  assert.equal(lateOkAfterExit.exitCode,7);
  assert.equal(lateOkAfterExit.errorCode,null);
  assert.equal(lateOkAfterExit.timedOut,false);
  assert.match(lateOkAfterExit.reason,/code 7/);

  // Earlier concrete HTTP 503 preserved when proxy probe returns ok after deadline
  let attemptProxy503=0;
  const lateProxyOkAfter503=await runReadinessCheck({
    mode:"host-bridge",
    port:12345,
    urlPath:"/ok",
    probe:async()=>{
      attemptProxy503++;
      if(attemptProxy503===1) return {ok:false,status:503};
      return {ok:true,status:200};
    },
    checkProxy:async()=>{
      await new Promise((r)=>setTimeout(r,60));
      return {ok:true};
    },
    timeoutMs:35,
    maxWaitMs:35,
    retryDelayMs:0,
  });
  assert.equal(lateProxyOkAfter503.ok,false);
  assert.equal(lateProxyOkAfter503.status,503);
  assert.equal(lateProxyOkAfter503.errorCode,null);
  assert.equal(lateProxyOkAfter503.timedOut,false);
  assert.match(lateProxyOkAfter503.reason,/HTTP 503/);

  // Spawn error
  const spawnErr=await probeSessionReady(
    {mode:"namespace",port:12345,baseUrl:"http://127.0.0.1:12345",joinPrefix:["__ap_nonexistent_nsenter_bin__","--"],alive:()=>true},
    {urlPath:"/login?signature=opaque-test-value",timeoutMs:1000,maxWaitMs:1500},
  );
  assert.equal(spawnErr.ok,false);
  assert.match(spawnErr.reason,/spawn error.*ENOENT/);
  assert.doesNotMatch(JSON.stringify(spawnErr),/opaque-test-value|signature/);

  // Non-zero exit with secret in stderr
  const exitErr=await probeSessionReady(
    {mode:"namespace",port:12345,baseUrl:"http://127.0.0.1:12345",joinPrefix:[process.execPath,"-e",'console.error("TOKEN=supersecret123 opaque-stderr-leak"); process.exit(7);',"--"],alive:()=>true},
    {urlPath:"/login?signature=opaque-test-value",timeoutMs:1000,maxWaitMs:1200},
  );
  assert.equal(exitErr.ok,false);
  assert.match(exitErr.reason,/code 7/);
  assert.doesNotMatch(JSON.stringify(exitErr),/supersecret123|opaque-stderr-leak|opaque-test-value|signature/);

  // Strict short deadline in namespace mode (must NOT overrun by 5s)
  const t0=Date.now();
  const shortDeadline=await probeSessionReady(
    {mode:"namespace",port:12345,baseUrl:"http://127.0.0.1:12345",joinPrefix:[process.execPath,"-e",'setTimeout(()=>{}, 10000);',"--"],alive:()=>true},
    {urlPath:"/hang?signature=opaque-test-value",timeoutMs:200,maxWaitMs:200,retryDelayMs:50},
  );
  const elapsed=Date.now()-t0;
  assert.equal(shortDeadline.ok,false);
  assert.equal(shortDeadline.timedOut,true);
  assert.ok(elapsed < 1500, `short deadline overran: ${elapsed}ms`);
  assert.doesNotMatch(JSON.stringify(shortDeadline),/opaque-test-value|signature/);

  // HTTP 503, timeout, slow 3.3s, and hanging TCP-only proxy vs valid 403 proxy
  const http=await import("node:http");
  const net=await import("node:net");
  const srv=http.createServer((req,res)=>{
    if(req.url?.startsWith("/slow")){ setTimeout(()=>{ res.statusCode=200; res.end("ok"); }, 3300); return; }
    if(req.url?.startsWith("/hang")){ return; }
    if(req.url?.startsWith("/ok")){ res.statusCode=200; res.end("ok"); return; }
    res.statusCode=503; res.end("unavailable");
  });
  await new Promise(r=>srv.listen(0,"127.0.0.1",r));
  const port=srv.address().port;
  const hangProxy=net.createServer(()=>{ /* accepts TCP, never responds HTTP */ });
  await new Promise(r=>hangProxy.listen(0,"127.0.0.1",r));
  const hangProxyPort=hangProxy.address().port;
  const okProxy=net.createServer((c)=>{ c.once("data",()=>c.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")); });
  await new Promise(r=>okProxy.listen(0,"127.0.0.1",r));
  const okProxyPort=okProxy.address().port;
  try{
    const baseSession={mode:"host",port,baseUrl:`http://127.0.0.1:${port}`,joinPrefix:null,alive:()=>true};
    const r503=await probeSessionReady(baseSession,{urlPath:"/login?signature=opaque-test-value",timeoutMs:500,maxWaitMs:700,retryDelayMs:100});
    assert.equal(r503.ok,false);
    assert.equal(r503.status,503);
    assert.match(r503.reason,/HTTP 503/);
    assert.match(r503.reason,/mode=host/);
    assert.match(r503.reason,/phase=http/);
    assert.doesNotMatch(JSON.stringify(r503),/opaque-test-value|signature|\/login/);

    const rTimeout=await probeSessionReady(baseSession,{urlPath:"/hang?signature=opaque-test-value",timeoutMs:250,maxWaitMs:250,retryDelayMs:50});
    assert.equal(rTimeout.ok,false);
    assert.equal(rTimeout.timedOut,true);
    assert.match(rTimeout.reason,/timeout after/i);
    assert.doesNotMatch(JSON.stringify(rTimeout),/opaque-test-value|signature/);

    // Hanging proxy accepts TCP but never replies HTTP -> must fail phase=proxy
    const rHangProxy=await probeSessionReady(
      {mode:"host-bridge",port,baseUrl:`http://127.0.0.1:${port}`,proxyPort:hangProxyPort,joinPrefix:null,alive:()=>true},
      {urlPath:"/ok",timeoutMs:200,maxWaitMs:400,probeProxy:true},
    );
    assert.equal(rHangProxy.ok,false);
    assert.equal(rHangProxy.phase,"proxy");
    assert.equal(rHangProxy.timedOut,true);

    // Responsive proxy rejecting local invalid CONNECT with 403 -> passes
    const rOkProxy=await probeSessionReady(
      {mode:"host-bridge",port,baseUrl:`http://127.0.0.1:${port}`,proxyPort:okProxyPort,joinPrefix:null,alive:()=>true},
      {urlPath:"/ok",timeoutMs:500,maxWaitMs:1000,probeProxy:true},
    );
    assert.equal(rOkProxy.ok,true);
    assert.equal(rOkProxy.phase,"ok");

    // startAppServer startup logs/errors must never leak ready_url query string
    const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),"ap-secret-url-"));
    const startupLogs=[];
    try{
      const failStart=await startAppServer({
        cfg:{
          start_command:`exec "${process.execPath}" -e "setTimeout(()=>{}, 5000)"`,
          port:"auto",
          ready_url:"/ready?signature=opaque-test-value",
          ready_timeout_ms:250,
        },
        repo:tmpDir,
        log:(m)=>startupLogs.push(m),
      });
      assert.equal(failStart.ok,false);
      assert.doesNotMatch(`${failStart.message}\n${failStart.tail}\n${startupLogs.join("\n")}`,/opaque-test-value|signature/);
    }finally{ fs.rmSync(tmpDir,{recursive:true,force:true}); }

    // Regression for old 3s fetch timeout: 3.3s response succeeds!
    const rSlow=await probeSessionReady(baseSession,{urlPath:"/slow",timeoutMs:5000,maxWaitMs:8000});
    assert.equal(rSlow.ok,true);
    assert.equal(rSlow.status,200);
  }finally{ srv.close(); hangProxy.close(); okProxy.close(); }
});
test("checkVerifierDatabaseHealth handles non-DB, pass, fail, digest mismatch, missing env_file, and skipped prepare", async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ap-dbh-"));
  try{
    assert.deepEqual(await checkVerifierDatabaseHealth({appCfg:{start_command:"x"},repo:dir}), {ok:true,skipped:true,reason:null});
    fs.writeFileSync(path.join(dir,".env.db"),"DB_SECRET=topsecret\n");
    const baseCfg={start_command:"x",env_file:".env.db",prepare_command:"echo ok",health_command:'test "$AP_EXPECTED_MIGRATIONS_DIGEST" = "dig-1"'};
    const ok=await checkVerifierDatabaseHealth({appCfg:baseCfg,repo:dir,expectedDigest:"dig-1",lastPrepare:{state:"prepared",digest:"dig-1"},logDir:dir});
    assert.equal(ok.ok,true);
    assert.equal(ok.skipped,false);

    // When dbRequired is false (no migrations touched), skipped prepare still runs health_command.
    const skippedOk=await checkVerifierDatabaseHealth({appCfg:baseCfg,repo:dir,expectedDigest:"dig-1",lastPrepare:{state:"skipped"},dbRequired:false,logDir:dir});
    assert.equal(skippedOk.ok,true);
    assert.equal(skippedOk.skipped,false);

    const skippedBad=await checkVerifierDatabaseHealth({appCfg:{...baseCfg,health_command:"exit 5"},repo:dir,expectedDigest:"dig-1",lastPrepare:{state:"skipped"},dbRequired:false,logDir:dir});
    assert.equal(skippedBad.ok,false);
    assert.match(skippedBad.reason,/exit code 5/);

    const mismatch=await checkVerifierDatabaseHealth({appCfg:baseCfg,repo:dir,expectedDigest:"dig-2",lastPrepare:{state:"prepared",digest:"dig-1"},logDir:dir});
    assert.equal(mismatch.ok,false);
    assert.match(mismatch.reason,/digest mismatch/);

    const badHealth=await checkVerifierDatabaseHealth({appCfg:{...baseCfg,health_command:'echo "PASSWORD=leak"; exit 3'},repo:dir,expectedDigest:"dig-1",lastPrepare:{state:"prepared",digest:"dig-1"},logDir:dir});
    assert.equal(badHealth.ok,false);
    assert.match(badHealth.reason,/exit code 3/);
    assert.doesNotMatch(badHealth.reason,/leak/);

    const missingEnv=await checkVerifierDatabaseHealth({appCfg:{...baseCfg,env_file:".env.nope"},repo:dir,expectedDigest:"dig-1",lastPrepare:{state:"prepared",digest:"dig-1"},logDir:dir});
    assert.equal(missingEnv.ok,false);
    assert.match(missingEnv.reason,/env_file/);

    // When a snapshot is provided, checkVerifierDatabaseHealth MUST use it and ignore a mutated live env_file.
    const snapLog=path.join(dir,"snap-health.log");
    const snapCfg={...baseCfg,health_command:`echo "$DB_TARGET" >> "${snapLog}"; test "$DB_TARGET" = "old_db"`};
    fs.writeFileSync(path.join(dir,".env.db"),"DB_TARGET=new_db\n");
    const snapOk=await checkVerifierDatabaseHealth({
      appCfg:snapCfg,
      repo:dir,
      expectedDigest:"dig-1",
      lastPrepare:{state:"prepared",digest:"dig-1"},
      snapshot:{digest:"dig-1",env:{...process.env,DB_TARGET:"old_db"},secrets:{}},
      logDir:dir,
    });
    assert.equal(snapOk.ok,true);
    assert.equal(fs.readFileSync(snapLog,"utf8").trim(),"old_db");
    const badSnap=await checkVerifierDatabaseHealth({
      appCfg:snapCfg,
      repo:dir,
      expectedDigest:"dig-1",
      lastPrepare:{state:"prepared",digest:"dig-1"},
      snapshot:{digest:"dig-1"},
      logDir:dir,
    });
    assert.equal(badSnap.ok,false);
    assert.match(badSnap.reason,/snapshotted env missing/);
  }finally{ fs.rmSync(dir,{recursive:true,force:true}); }
});

test("stopAllAppServersSync kills a SIGTERM-ignoring child even while async stop() is in progress", async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ap-stop-race-"));
  const stateFile=path.join(dir,"pid.json");
  const serverScript=path.join(dir,"ignore-sigterm.mjs");
  fs.writeFileSync(serverScript,`
import fs from "node:fs";
import http from "node:http";
process.on("SIGTERM", () => { /* intentionally ignore SIGTERM */ });
fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ pid: process.pid }));
const srv = http.createServer((req, res) => { res.statusCode = 200; res.end("ok"); });
srv.listen(Number(process.env.PORT), "127.0.0.1");
`);
  const isAliveNonZombie=(pid)=>{
    if(!Number.isInteger(pid)||pid<=0) return false;
    try{ process.kill(pid,0); }catch{ return false; }
    if(process.platform==="linux"){
      try{
        const stat=fs.readFileSync(`/proc/${pid}/stat`,"utf8");
        const st=stat.slice(stat.lastIndexOf(")")+2).split(" ")[0];
        if(st==="Z"||st==="X") return false;
      }catch{ return false; }
    }
    return true;
  };
  let started=null;
  try{
    started=await startAppServer({
      cfg:{start_command:`exec "${process.execPath}" "${serverScript}"`,port:"auto",ready_url:"/",ready_timeout_ms:5000},
      repo:dir,
    });
    assert.equal(started.ok,true,started.message);
    const childPid=JSON.parse(fs.readFileSync(stateFile,"utf8")).pid;
    assert.equal(isAliveNonZombie(childPid),true);
    // Start async stop() with a long grace window; it sends SIGTERM which the child ignores.
    const stopPromise=started.server.stop({graceMs:15000});
    await new Promise((r)=>setTimeout(r,200));
    assert.equal(isAliveNonZombie(childPid),true,"child should still be alive ignoring SIGTERM mid-stop");
    // Simulate SIGTERM arriving mid-teardown: synchronous reap MUST still SIGKILL the child before returning!
    stopAllAppServersSync();
    assert.equal(isAliveNonZombie(childPid),false,"stopAllAppServersSync must kill SIGTERM-ignoring child even mid-stop");
    await stopPromise;
  }finally{
    try{ stopAllAppServersSync(); }catch{}
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
test("retain only retryable non-verdict outcomes with allowance", () => {
  const yes={hasContinuationRemaining:true};
  for (const result of [{capped:{type:"turns"}},{review:{decision:"INCOMPLETE"}},{failure:{domain:"infrastructure",class:"RATE_LIMITED",retryable:true}}]) {
    assert.equal(isRetainableVerifierOutcome(result,yes),true);
    assert.equal(isRetainableVerifierOutcome(result,{hasContinuationRemaining:false}),false);
  }
  for (const result of [null,{}, {review:{decision:"PASS"}}, {review:{decision:"FAIL"}},
    {capped:true,review:{decision:"PASS"}}, {capped:true,policyViolation:{}},
    {failure:{domain:"infrastructure",class:"RATE_LIMITED",retryable:false}}]) assert.equal(isRetainableVerifierOutcome(result,yes),false);
});
test("config digest is canonical and covers server options", () => {
  assert.equal(verifierConfigDigest({port:3,env:{b:2,a:1}}),verifierConfigDigest({env:{a:1,b:2},port:3}));
  assert.notEqual(verifierConfigDigest({port:3}),verifierConfigDigest({port:4}));
});
test("both phase loops wire a scope and a release finally", () => {
  const source=fs.readFileSync(new URL("./autopilot.mjs",import.meta.url),"utf8");
  for (const name of ["standalone","speckit"]) assert.ok(source.includes('reuseScope:`'+name+':phase-${s.phaseIndex}:verifier`'));
  assert.equal((source.match(/finally\{ if\(retainedVerifierStack\) await releasePhaseApp\(s\); \}/g)||[]).length,2);
});

test("live wrapper reuses, restarts and cleans up", {timeout:180000}, async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"ap-stack-reuse-"));
  const previousCwd=process.cwd();
  process.chdir(root);
  let api;
  try{ api=await import("./autopilot.mjs"); }finally{ process.chdir(previousCwd); }
  const {relayVerifierWithAppForTests: relay,releasePhaseAppForTests: release,phaseAppForTests: phaseApp,retainedVerifierStackForTests: retained}=api;
  const server=fileURLToPath(new URL("./test-fixtures/fake-app-server.mjs",import.meta.url));
  const events=path.join(root,".autopilot","events");
  fs.mkdirSync(path.dirname(events),{recursive:true});
  fs.mkdirSync(path.join(root,"migrations"));
  fs.writeFileSync(path.join(root,"migrations","001.sql"),"select 1;\n");
  fs.writeFileSync(path.join(root,".env.verifier"),"TEST_VALUE=1\n");
  fs.writeFileSync(path.join(root,".gitignore"),".env.verifier\n.autopilot/\n");
  fs.writeFileSync(path.join(root,"tracked.txt"),"first\n");
  for(const args of [["init","-q"],["add","-A"],["-c","user.name=Test","-c","user.email=test@example.test","commit","-qm","initial"]]) assert.equal(spawnSync("git",args,{cwd:root}).status,0);
  const diskConfig={schema_version:4,project:{name:"fixture",planning_framework:"standalone"},roles:Object.fromEntries(["planner","plan_reviewer","implementer","code_reviewer","verifier"].map(role=>[role,{adapter:"opencode"}])),tests:{gate_network:true,app_server:{start_command:`echo start >> "$EVENTS"; exec "${process.execPath}" "${server}"`,port:"auto",ready_url:"/",env:{EVENTS:events},env_file:".env.verifier",prepare_command:'echo prepare >> "$EVENTS"',cleanup_command:'echo cleanup >> "$EVENTS"',migration_paths:["migrations/**"],start_for:"verifier"}}};
  const configPath=path.join(root,".autopilot","config.json");
  fs.writeFileSync(configPath,JSON.stringify(diskConfig));
  const {loadAndMigrateConfig}=await import("./config-migration.mjs");
  const cfg=loadAndMigrateConfig(configPath,{persist:false}).config;
  const state={mission:"fixture",attempt:1,phaseIndex:0,missionDir:path.join(root,".autopilot","missions","fixture")};
  const opts={cwd:root,reuseScope:"standalone:phase-0:verifier",hasContinuationRemaining:true,deltaPaths:["migrations/001.sql"]};
  const call=(result,config=cfg)=>relay("verify",config,state,{...opts,liveConfig:cfg},async()=>{if(result instanceof Error) throw result; return result;});
  const capped={capped:{type:"turns"}};
  const pass={status:"completed",review:{decision:"PASS",findings:[]}};
  const fail={status:"completed",review:{decision:"FAIL",findings:[]}};
  const read=()=>fs.readFileSync(events,"utf8").trim().split("\n");
  const reset=()=>fs.rmSync(events,{force:true});
  try{
    await call(capped); assert.ok(retained()); await call(pass);
    assert.deepEqual(read(),["prepare","start","cleanup"]);
    reset(); await call(capped); process.kill(phaseApp().server.pid,"SIGKILL");
    await new Promise(resolve=>setTimeout(resolve,200)); await call(pass);
    assert.deepEqual(read(),["prepare","start","cleanup","prepare","start","cleanup"]);
    reset(); await call(capped); fs.writeFileSync(path.join(root,"tracked.txt"),"changed\n"); await call(pass);
    assert.deepEqual(read(),["prepare","start","cleanup","prepare","start","cleanup"]);
    reset(); await call(capped); fs.writeFileSync(path.join(root,".env.verifier"),"TEST_VALUE=2\n"); await call(pass);
    assert.deepEqual(read(),["prepare","start","cleanup","prepare","start","cleanup"]);
    reset(); await call(capped); diskConfig.tests.gate_network=false; fs.writeFileSync(configPath,JSON.stringify(diskConfig));
    const verifierConfig={...cfg,policy:{...cfg.policy}};
    fs.utimesSync(configPath,new Date(Date.now()+2000),new Date(Date.now()+2000)); await call(pass,verifierConfig);
    assert.equal(cfg.gates.network_isolation,true);
    assert.equal(verifierConfig.gates.network_isolation,true);
    assert.deepEqual(read(),["prepare","start","cleanup","prepare","start","cleanup"]);
    assert.equal(retained(),null);
    diskConfig.tests.gate_network=true; fs.writeFileSync(configPath,JSON.stringify(diskConfig));
    fs.utimesSync(configPath,new Date(Date.now()+4000),new Date(Date.now()+4000));
    for(const outcome of [pass,fail,new Error("verifier crashed")]){
      reset(); if(outcome instanceof Error) await assert.rejects(call(outcome),/verifier crashed/); else await call(outcome);
      assert.deepEqual(read(),["prepare","start","cleanup"]); assert.equal(retained(),null);
    }

    // Mutating .autopilot/config.json mid-probe (postProbeCurrent) AND during health_command (finalCurrent)
    // must reload live config and reject stack reuse.
    const slowCfgServer=path.join(root,"slow-cfg-server.mjs");
    fs.writeFileSync(slowCfgServer,`
import http from "node:http";
import fs from "node:fs";
const delayFlag=process.env.DELAY_FLAG;
http.createServer((req,res)=>{
  if(delayFlag && fs.existsSync(delayFlag)){
    setTimeout(()=>{ res.statusCode=200; res.end("ok"); }, 400);
    return;
  }
  res.statusCode=200; res.end("ok");
}).listen(Number(process.env.PORT),"127.0.0.1",()=>console.log("ready"));
`);
    const delayCfgFlag=path.join(root,".autopilot","delay-cfg-ready");
    const healthMutateScript=path.join(root,".autopilot","mutate-cfg-in-health.mjs");
    fs.writeFileSync(healthMutateScript,`
import fs from "node:fs";
const [cfgFile, flagFile, eventsFile] = process.argv.slice(2);
fs.appendFileSync(eventsFile, "health\\n");
if (fs.existsSync(flagFile)) {
  const obj = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  obj.tests.gate_network = !obj.tests.gate_network;
  fs.writeFileSync(cfgFile, JSON.stringify(obj));
  const future = new Date(Date.now() + 20000);
  fs.utimesSync(cfgFile, future, future);
}
`);
    const {reloadConfigIfChanged}=api;
    const healthMutateFlag=path.join(root,".autopilot","mutate-in-health");
    diskConfig.tests.gate_network=true;
    diskConfig.tests.app_server={
      ...diskConfig.tests.app_server,
      start_command:`echo start >> "$EVENTS"; exec "${process.execPath}" "${slowCfgServer}"`,
      env:{EVENTS:events,DELAY_FLAG:delayCfgFlag},
      health_command:`"${process.execPath}" "${healthMutateScript}" "${configPath}" "${healthMutateFlag}" "${events}"`,
    };
    let nextMtime=Date.now()+6000;
    const writeDiskConfig=()=>{
      fs.writeFileSync(configPath,JSON.stringify(diskConfig));
      nextMtime+=2000;
      fs.utimesSync(configPath,new Date(nextMtime),new Date(nextMtime));
    };
    // Prime live cfg with slow-cfg-server + health_command so the retained stack
    // actually uses them during the mid-probe mutation check below.
    writeDiskConfig();
    reloadConfigIfChanged(cfg,configPath,state);
    assert.equal(cfg.gates.network_isolation,false);
    reset();
    await call(capped);
    fs.writeFileSync(delayCfgFlag,"1");
    let midProbeMutate;
    try{
      midProbeMutate=setTimeout(()=>{
        diskConfig.tests.gate_network=false;
        writeDiskConfig();
      },100);
      await call(pass);
    }finally{
      clearTimeout(midProbeMutate);
      fs.rmSync(delayCfgFlag,{force:true});
    }
    const probeMutateEvents=read();
    assert.equal(probeMutateEvents.includes("health"),false,`health_command must NOT run when config drifted mid-probe: ${JSON.stringify(probeMutateEvents)}`);
    assert.deepEqual(probeMutateEvents,["prepare","start","cleanup","prepare","start","cleanup"]);
    assert.equal(cfg.gates.network_isolation,true);
    assert.equal(retained(),null);

    // Mutate config during health_command (after postProbeCurrent passed) -> finalCurrent must reload and reject reuse.
    reset();
    await call(capped);
    fs.writeFileSync(healthMutateFlag,"1");
    try{
      await call(pass);
    }finally{
      fs.rmSync(healthMutateFlag,{force:true});
    }
    const healthMutateEvents=read();
    assert.equal(healthMutateEvents.includes("health"),true,JSON.stringify(healthMutateEvents));
    assert.deepEqual(healthMutateEvents,["prepare","start","health","cleanup","prepare","start","cleanup"]);
    assert.equal(cfg.gates.network_isolation,false);
    assert.equal(retained(),null);
  }finally{ await release(state); fs.rmSync(root,{recursive:true,force:true}); }
});

test("host-bridge reuse, dead bridge teardown, 503 diagnostic, health_command, requireLoopAuth, non-DB & failed recovery", {timeout:180000}, async () => {
  const { networkIsolationPrefix } = await import("./shell-guard.mjs");
  if (!networkIsolationPrefix() || spawnSync("sh", ["-c", "command -v nsenter"]).status !== 0) return;

  const root=fs.mkdtempSync(path.join(os.tmpdir(),"ap-stack-hb-"));
  const previousCwd=process.cwd();
  process.chdir(root);
  let api;
  try{ api=await import("./autopilot.mjs"); }finally{ process.chdir(previousCwd); }
  const {
    relayVerifierWithAppForTests: relay,
    releasePhaseAppForTests: release,
    phaseAppForTests: phaseApp,
    retainedVerifierStackForTests: retained,
    authorizeRetainedVerifierStackForTests: authorize,
    lastDbPrepareForTests: lastDbPrepare,
  }=api;

  // Custom app server that can flip /login to 503 via a flag file so we can test
  // live PID + failed readiness probe with exact HTTP 503 diagnostic.
  const customServer=path.join(root,"custom-server.mjs");
  fs.writeFileSync(customServer,`
import http from "node:http";
import fs from "node:fs";
const failFlag=process.env.FAIL_FLAG;
http.createServer((req,res)=>{
  if(failFlag && fs.existsSync(failFlag)){ res.statusCode=503; res.end("db down"); return; }
  res.statusCode=200; res.end("ok");
}).listen(Number(process.env.PORT),"127.0.0.1",()=>console.log("ready"));
`);
  const events=path.join(root,".autopilot","events");
  const failFlag=path.join(root,".autopilot","fail-503");
  const healthFlag=path.join(root,".autopilot","fail-health");
  const prepareFailFlag=path.join(root,".autopilot","fail-prepare");
  fs.mkdirSync(path.dirname(events),{recursive:true});
  fs.mkdirSync(path.join(root,"migrations"));
  fs.writeFileSync(path.join(root,"migrations","001.sql"),"select 1;\n");
  fs.writeFileSync(path.join(root,".env.verifier"),"TEST_VAL=1\n");
  fs.writeFileSync(path.join(root,".gitignore"),".env.verifier\n.autopilot/\n");
  for(const args of [["init","-q"],["add","-A"],["-c","user.name=Test","-c","user.email=test@example.test","commit","-qm","initial"]]) assert.equal(spawnSync("git",args,{cwd:root}).status,0);

  const makeCfg=(overrides={})=>({
    gates:{
      network_isolation:true,
      app_server:{
        start_command:`echo start >> "$EVENTS"; exec "${process.execPath}" "${customServer}"`,
        port:"auto",
        ready_url:"/login",
        env:{EVENTS:events,FAIL_FLAG:failFlag},
        env_file:".env.verifier",
        allow_hosts:["demo.supabase.co"],
        prepare_command:`if [ -f "${prepareFailFlag}" ]; then echo prepare-fail >> "$EVENTS"; exit 2; fi; echo prepare >> "$EVENTS"`,
        health_command:`if [ -f "${healthFlag}" ]; then exit 4; fi; exit 0`,
        cleanup_command:'echo cleanup >> "$EVENTS"',
        migration_paths:["migrations/**"],
        start_for:"verifier",
        ...overrides,
      },
    },
  });
  const cfg=makeCfg();
  const state={mission:"001-hb",phaseIndex:0,attempt:1,missionDir:path.join(root,".autopilot","missions","001-hb")};
  const baseOpts={cwd:root,reuseScope:"standalone:phase-0:verifier",hasContinuationRemaining:true,deltaPaths:["migrations/001.sql"]};
  const capped={capped:{type:"turns"}};
  const pass={status:"completed",review:{decision:"PASS",findings:[]}};
  const read=()=>fs.existsSync(events)?fs.readFileSync(events,"utf8").trim().split("\n").filter(Boolean):[];
  const reset=()=>fs.rmSync(events,{force:true});
  const logs=[];
  const origLog=console.log;
  console.log=(...args)=>{ logs.push(args.join(" ")); origLog(...args); };
  const captureLogs=async(fn)=>{ const start=logs.length; await fn(); return logs.slice(start).join("\n"); };

  try{
    // 1. host-bridge CAPPED -> CAPPED -> PASS reuses stack once + injects continuation note
    const prompts=[];
    const runWithPrompt=(outcome,opts=baseOpts,config=cfg)=>relay("verify",config,state,opts,async(_r,t)=>{prompts.push(t);return outcome;});
    reset();
    await runWithPrompt(capped);
    const pid1=phaseApp().server.pid;
    assert.equal(phaseApp().mode,"host-bridge");
    assert.doesNotMatch(prompts[0],/Retained verifier stack:/);
    await runWithPrompt(capped);
    assert.equal(phaseApp().server.pid,pid1);
    assert.match(prompts[1],/Retained verifier stack:.*prepared verifier database\/fixture state were REUSED/);
    await runWithPrompt(pass);
    assert.match(prompts[2],/Retained verifier stack:/);
    assert.deepEqual(read(),["prepare","start","cleanup"]);

    // 2. Live PID + dead bridge -> exact dead bridge reason logged + clean teardown + single fresh rebuild
    reset();
    await runWithPrompt(capped);
    const bridgePid=phaseApp().bridgePids[1];
    process.kill(bridgePid,"SIGKILL");
    await new Promise(r=>setTimeout(r,150));
    assert.equal(checkSessionLiveness(phaseApp()).alive,false);
    const deadBridgeLog=await captureLogs(()=>runWithPrompt(pass));
    assert.match(deadBridgeLog,/tearing down verifier stack before retry \(.*bridge.*not alive/i);
    assert.deepEqual(read(),["prepare","start","cleanup","prepare","start","cleanup"]);

    // 3. Live PID + HTTP 503 -> exact HTTP 503 diagnostic logged + single fresh rebuild
    reset();
    await runWithPrompt(capped);
    fs.writeFileSync(failFlag,"1");
    const log503=await captureLogs(async()=>{
      // Remove fail flag right after teardown starts? No, test checks fresh start fails or succeeds;
      // flip flag back after 200ms? Better: clear flag inside prepare_command? Use a separate call:
      await runWithPrompt(pass,baseOpts,makeCfg({
        prepare_command:`rm -f "${failFlag}"; echo prepare >> "$EVENTS"`,
      }));
    });
    fs.rmSync(failFlag,{force:true});
    assert.match(log503,/tearing down verifier stack before retry \(.*HTTP 503|config changed/i);

    // Repeat with identical config so it hits the exact HTTP 503 probe path!
    reset();
    const cfgFlip=makeCfg({prepare_command:`rm -f "${failFlag}"; echo prepare >> "$EVENTS"`});
    await relay("verify",cfgFlip,state,baseOpts,async()=>capped);
    fs.writeFileSync(failFlag,"1");
    const log503Exact=await captureLogs(()=>relay("verify",cfgFlip,state,baseOpts,async()=>pass));
    assert.match(log503Exact,/tearing down verifier stack before retry \(HTTP 503 \(mode=host-bridge, phase=http\)\)/);
    assert.doesNotMatch(log503Exact,/\/login/);
    assert.deepEqual(read(),["prepare","start","cleanup","prepare","start","cleanup"]);

    // 4. health_command failure -> exact reason logged + single fresh rebuild
    reset();
    await runWithPrompt(capped);
    fs.writeFileSync(healthFlag,"1");
    const logHealth=await captureLogs(()=>runWithPrompt(pass));
    fs.rmSync(healthFlag,{force:true});
    assert.match(logHealth,/verifier DB health check failed \(exit code 4\)/);
    assert.deepEqual(read(),["prepare","start","cleanup","prepare","start","cleanup"]);

    // 5. Failed fresh recovery after reuse failure preserves manual-check dbNote
    reset();
    await runWithPrompt(capped);
    fs.writeFileSync(healthFlag,"1");
    fs.writeFileSync(prepareFailFlag,"1");
    let recoveryPrompt="";
    await relay("verify",cfg,state,baseOpts,async(_r,t)=>{recoveryPrompt=t;return pass;});
    fs.rmSync(healthFlag,{force:true});
    fs.rmSync(prepareFailFlag,{force:true});
    assert.equal(lastDbPrepare()?.state,"failed");
    assert.equal(phaseApp(),null);
    assert.match(recoveryPrompt,/Browser check unavailable: the verifier database could not be prepared/);
    assert.deepEqual(read(),["prepare","start","cleanup","prepare-fail","cleanup"]);

    // 6. requireLoopAuth refuses unauthorized retained stack BEFORE running health_command; accepts once authorized
    reset();
    const cfgAuthHealth=makeCfg({
      health_command:`echo health >> "$EVENTS"; if [ -f "${healthFlag}" ]; then exit 4; fi; exit 0`,
    });
    const authOpts={...baseOpts,requireLoopAuth:true};
    await relay("verify",cfgAuthHealth,state,authOpts,async()=>capped);
    assert.equal(retained().authorized,false);
    const unauthLog=await captureLogs(()=>relay("verify",cfgAuthHealth,state,authOpts,async()=>capped));
    assert.match(unauthLog,/continuation not authorized by loop/);
    assert.deepEqual(read(),["prepare","start","cleanup","prepare","start"]);
    assert.equal(authorize("standalone:phase-0:verifier"),true);
    const authLog=await captureLogs(()=>relay("verify",cfgAuthHealth,state,authOpts,async()=>pass));
    assert.match(authLog,/reusing healthy verifier stack across verifier retry/);
    assert.deepEqual(read(),["prepare","start","cleanup","prepare","start","health","cleanup"]);

    // 7. Env-file change during teardown targets the OLD prepared DB context (not the new env_file)
    reset();
    const cleanupDbLog=path.join(root,".autopilot","cleanup-db.log");
    const cfgEnvSnap=makeCfg({
      prepare_command:`echo "prepare:$DB_NAME:$AP_MIGRATIONS_DIGEST" >> "${cleanupDbLog}"; echo prepare >> "$EVENTS"`,
      health_command:`echo "health:$DB_NAME" >> "${cleanupDbLog}"; exit 0`,
      cleanup_command:`echo "cleanup:$DB_NAME:$AP_MIGRATIONS_DIGEST" >> "${cleanupDbLog}"; echo cleanup >> "$EVENTS"`,
    });
    fs.writeFileSync(path.join(root,".env.verifier"),"TEST_VAL=1\nDB_NAME=old_db\n");
    await relay("verify",cfgEnvSnap,state,baseOpts,async()=>capped);
    // Edit env_file to point to a replacement DB and change migrations too.
    fs.writeFileSync(path.join(root,".env.verifier"),"TEST_VAL=2\nDB_NAME=new_db\n");
    await relay("verify",cfgEnvSnap,state,baseOpts,async()=>pass);
    const dbLines=fs.readFileSync(cleanupDbLog,"utf8").trim().split("\n");
    assert.ok(dbLines[0].startsWith("prepare:old_db:"),dbLines);
    const oldDigest=dbLines[0].split(":")[2];
    // health_command MUST NOT have run against new_db when env changed!
    assert.equal(dbLines.some((l)=>l.startsWith("health:")),false,dbLines);
    // First cleanup (tearing down old stack) MUST target old_db with old digest!
    assert.equal(dbLines[1],`cleanup:old_db:${oldDigest}`,dbLines);
    assert.ok(dbLines[2].startsWith("prepare:new_db:"),dbLines);
    assert.equal(dbLines[3],`cleanup:new_db:${oldDigest}`,dbLines);
    fs.writeFileSync(path.join(root,".env.verifier"),"TEST_VAL=1\n");

    // 7b. Editing env_file DURING the async readiness probe MUST NOT run health_command against the new DB!
    reset();
    const probeEnvLog=path.join(root,".autopilot","probe-env.log");
    const delayFlag=path.join(root,".autopilot","delay-ready");
    const slowServer=path.join(root,"slow-probe-server.mjs");
    fs.writeFileSync(slowServer,`
import http from "node:http";
import fs from "node:fs";
const delayFlag=process.env.DELAY_FLAG;
http.createServer((req,res)=>{
  if(delayFlag && fs.existsSync(delayFlag)){
    setTimeout(()=>{ res.statusCode=200; res.end("ok"); }, 400);
    return;
  }
  res.statusCode=200; res.end("ok");
}).listen(Number(process.env.PORT),"127.0.0.1",()=>console.log("ready"));
`);
    const cfgProbeRace=makeCfg({
      start_command:`echo start >> "$EVENTS"; exec "${process.execPath}" "${slowServer}"`,
      env:{EVENTS:events,DELAY_FLAG:delayFlag},
      prepare_command:`echo "prepare:$DB_NAME" >> "${probeEnvLog}"; echo prepare >> "$EVENTS"`,
      health_command:`echo "health:$DB_NAME" >> "${probeEnvLog}"; exit 0`,
      cleanup_command:`echo "cleanup:$DB_NAME" >> "${probeEnvLog}"; echo cleanup >> "$EVENTS"`,
    });
    fs.writeFileSync(path.join(root,".env.verifier"),"TEST_VAL=1\nDB_NAME=race_old_db\n");
    await relay("verify",cfgProbeRace,state,baseOpts,async()=>capped);
    fs.writeFileSync(delayFlag,"1");
    // Schedule env_file mutation while verifierStackReady is awaiting the 400ms /login response.
    const mutateTimer=setTimeout(()=>{
      fs.writeFileSync(path.join(root,".env.verifier"),"TEST_VAL=2\nDB_NAME=race_new_db\n");
    },100);
    const raceLog=await captureLogs(()=>relay("verify",cfgProbeRace,state,baseOpts,async()=>pass));
    clearTimeout(mutateTimer);
    fs.rmSync(delayFlag,{force:true});
    const raceLines=fs.readFileSync(probeEnvLog,"utf8").trim().split("\n");
    assert.equal(raceLines.some((l)=>l.startsWith("health:")),false,`health_command must NOT run when env_file drifted during probe: ${JSON.stringify(raceLines)}`);
    assert.equal(raceLines.includes("cleanup:race_old_db"),true,JSON.stringify(raceLines));
    assert.match(raceLog,/tearing down verifier stack before retry \(env file changed or unreadable|effective env changed\)/);
    fs.writeFileSync(path.join(root,".env.verifier"),"TEST_VAL=1\n");

    // 8. verifierStackReady exception path does not leak raw error message
    const badSession={
      mode:"host",
      port:12345,
      get baseUrl(){ return "http://127.0.0.1:12345"; },
      liveness(){ throw new Error("opaque-secret-exception-message"); },
      alive(){ return true; },
    };
    const excRes=await api.verifierStackReadyForTests(badSession,{ready_url:"/ready?signature=opaque-test-value"});
    assert.equal(excRes.ok,false);
    assert.equal(excRes.phase,"exception");
    assert.doesNotMatch(JSON.stringify(excRes),/opaque-secret-exception-message|opaque-test-value|signature/);

    // 9. Configured prepare_command + health_command with skipped prepare (no migrations) STILL reuses cleanly
    reset();
    const cfgSkipPrep=makeCfg({
      prepare_command:`echo prepare >> "$EVENTS"`,
      health_command:`echo health >> "$EVENTS"; exit 0`,
      cleanup_command:`echo cleanup >> "$EVENTS"`,
    });
    const skipPrompts=[];
    await relay("verify",cfgSkipPrep,state,{...baseOpts,deltaPaths:[]},async(_r,t)=>{skipPrompts.push(t);return capped;});
    await relay("verify",cfgSkipPrep,state,{...baseOpts,deltaPaths:[]},async(_r,t)=>{skipPrompts.push(t);return pass;});
    assert.match(skipPrompts[1],/Retained verifier stack:.*app server.*was REUSED/);
    assert.doesNotMatch(skipPrompts[1],/database\/fixture/);
    assert.deepEqual(read(),["start","health"]);

    // 10. Mission/phaseIndex/attempt mismatch forces teardown + rebuild
    reset();
    await relay("verify",cfg,state,baseOpts,async()=>capped);
    const attemptLog=await captureLogs(()=>relay("verify",cfg,{...state,attempt:2},baseOpts,async()=>pass));
    assert.match(attemptLog,/verifier attempt changed/);
    assert.deepEqual(read(),["prepare","start","cleanup","prepare","start","cleanup"]);

    // 11. Non-DB project reuses cleanly with non-DB continuation note
    reset();
    const nonDbCfg=makeCfg({prepare_command:"",health_command:"",cleanup_command:"",migration_paths:[]});
    const nonDbPrompts=[];
    await relay("verify",nonDbCfg,state,{...baseOpts,deltaPaths:[]},async(_r,t)=>{nonDbPrompts.push(t);return capped;});
    await relay("verify",nonDbCfg,state,{...baseOpts,deltaPaths:[]},async(_r,t)=>{nonDbPrompts.push(t);return pass;});
    assert.match(nonDbPrompts[1],/Retained verifier stack:.*app server.*was REUSED/);
    assert.doesNotMatch(nonDbPrompts[1],/database\/fixture/);
    assert.deepEqual(read(),["start"]);
  }finally{
    console.log=origLog;
    fs.rmSync(failFlag,{force:true});
    fs.rmSync(healthFlag,{force:true});
    fs.rmSync(prepareFailFlag,{force:true});
    await release(state);
    fs.rmSync(root,{recursive:true,force:true});
  }
});
