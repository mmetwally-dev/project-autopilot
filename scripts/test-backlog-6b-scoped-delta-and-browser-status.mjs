import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {ensureBaseline, scopedDeltaChunks} from "./implementation-baseline.mjs";
import {buildBrowserStatus} from "./browser-status.mjs";

const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ap-6b-"));
const repo=path.join(dir,"repo"); fs.mkdirSync(repo);
function git(...args) { const r=spawnSync("git",args,{cwd:repo,encoding:"utf8"}); assert.equal(r.status,0,r.stderr); }
try {
  let reads=0; const lazy=()=>{reads++; return ["old/migrations/001.sql"];};
  for(const args of [{dbPrepare:{state:"skipped"},appCfg:{}},{dbPrepare:{state:"prepared"},appCfg:{}},{dbPrepare:{state:"failed"},appCfg:{}},{},{appCfg:{prepare_command:"prepare"}}]) { buildBrowserStatus({...args,deltaPaths:lazy}); assert.equal(reads,0); }
  assert.equal(buildBrowserStatus({appCfg:{},deltaPaths:lazy}).state,"db-blocked"); assert.equal(reads,1);
  assert.equal(buildBrowserStatus({appCfg:{},deltaPaths:["old/migrations/001.sql"]}).state,"db-blocked");
  const source=fs.readFileSync(new URL("./autopilot.mjs",import.meta.url),"utf8");
  assert.match(source,/deltaPaths:\(\)=>\[\.\.\.verifierDeltaPathsForStatus,\.\.\.missionDeltaPathsBestEffort\(s\)\]/);
  for(const marker of ["phaseChangedFiles","speckitChangedFiles"]) {
    const i=source.indexOf(`let ${marker}=[]`); const end=source.indexOf(`const precheck=runPhasePrecheck`,i); const portion=source.slice(i,end);
    assert.equal((portion.match(/scopedDeltaChunksForState\(repo,phaseBaselineKey/g)||[]).length,1);
    assert.match(portion,/GIT_INVISIBLE_PHASE/);
  }
  console.log("PASS lazy browser status and phase-end source checks");
  git("init","-q"); git("config","user.email","test@example.invalid"); git("config","user.name","test");
  fs.writeFileSync(path.join(repo,"tracked"),"base\n"); fs.writeFileSync(path.join(repo,"dirty"),"base\n"); git("add","."); git("commit","-qm","init");
  fs.writeFileSync(path.join(repo,"dirty"),"baseline dirty\n");
  const file=path.join(repo,"large"); const bytes=Buffer.alloc(400000,65); fs.writeFileSync(file,bytes); ensureBaseline(repo,"phase");
  fs.writeFileSync(path.join(repo,"dirty"),"baseline dirty\r\n"); assert.deepEqual(scopedDeltaChunks(repo,"phase"),[]);
  fs.writeFileSync(path.join(repo,"dirty"),"real edit\r\n"); assert.equal(scopedDeltaChunks(repo,"phase")[0].path,"dirty");
  fs.writeFileSync(path.join(repo,"dirty"),"baseline dirty\n");
  if(process.platform!=="win32") {
  const bin=path.join(dir,"bin"), log=path.join(dir,"git.log"); fs.mkdirSync(bin);
  const actual=spawnSync("which",["git"],{encoding:"utf8"}).stdout.trim();
  fs.writeFileSync(path.join(bin,"git"),`#!/bin/sh\ncase " $* " in *" --no-index "*) echo diff >> '${log}' ;; esac\nexec '${actual}' "$@"\n`,{mode:0o755});
  const oldPath=process.env.PATH; process.env.PATH=bin+path.delimiter+oldPath;
  try {
    assert.deepEqual(scopedDeltaChunks(repo,"phase"),[]); assert.equal(fs.existsSync(log),false);
    const originalRead=fs.readSync; let largeReads=0;
    fs.readSync=function(fd,buffer,offset,length,position) {
      const result=originalRead.call(this,fd,buffer,offset,length,position);
      if (length===65536 && ++largeReads===2) {
        const edit=fs.openSync(file,"r+");
        try { fs.writeSync(edit,Buffer.from("B"),0,1,0); } finally { fs.closeSync(edit); }
        const future=new Date(Date.now()+5000); fs.utimesSync(file,future,future);
      }
      return result;
    };
    try { assert.equal(scopedDeltaChunks(repo,"phase")[0].path,"large"); assert.equal(largeReads>=2,true); }
    finally { fs.readSync=originalRead; fs.writeFileSync(file,bytes); }
    fs.chmodSync(file,0o755); assert.match(scopedDeltaChunks(repo,"phase")[0].text,/mode/); fs.chmodSync(file,0o644);
    fs.chmodSync(file,0o744); ensureBaseline(repo,"mode-phase"); fs.chmodSync(file,0o654);
    assert.match(scopedDeltaChunks(repo,"mode-phase")[0].text,/mode/); fs.chmodSync(file,0o644);
    bytes[bytes.length-1]=66; fs.writeFileSync(file,bytes); assert.equal(scopedDeltaChunks(repo,"phase")[0].path,"large");
    bytes[bytes.length-1]=65; fs.writeFileSync(file,bytes); assert.deepEqual(scopedDeltaChunks(repo,"phase"),[]);
    fs.writeFileSync(path.join(repo,"tracked"),"base\r\n"); assert.deepEqual(scopedDeltaChunks(repo,"phase"),[]);
    fs.writeFileSync(path.join(repo,"tracked"),"edit\r\n"); assert.equal(scopedDeltaChunks(repo,"phase")[0].path,"tracked");
  } finally { process.env.PATH=oldPath; }
  }
  console.log("PASS backlog 6b scoped delta and browser status");
} finally { fs.rmSync(dir,{recursive:true,force:true}); }
