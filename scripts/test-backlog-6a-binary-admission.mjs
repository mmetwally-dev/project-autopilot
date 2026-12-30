import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {classifyBinary, executionEnvelopeContext, buildExecutionEnvelope} from "./execution-envelope.mjs";
import {resolveAdapterTransport} from "./adapter-transport.mjs";
import {assembleAdapterLaunchPlan} from "./launch-plan.mjs";

const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ap-6a-"));
try {
  const file=path.join(dir,"tool");
  fs.writeFileSync(file,Buffer.alloc(1100000,65));
  const first=classifyBinary(file);
  assert.equal(first.contentDigest,classifyBinary(file).contentDigest);
  const replacement=Buffer.alloc(1100000,65); replacement[replacement.length-1]=66;
  fs.writeFileSync(file,replacement);
  assert.notEqual(first.contentDigest,classifyBinary(file).contentDigest);
  const originalRead=fs.readFileSync;
  fs.readFileSync=function(p,...args) { if (String(p)===file) throw Error("full binary read"); return originalRead.call(this,p,...args); };
  try {
    assert.equal(classifyBinary(file,{includeDigest:false}).contentDigest,null);
    const result=resolveAdapterTransport({request:{binary:file,args:["a b","--x"],stdin:"hello"}});
    assert.equal(result.identity.contentDigest,null);
    assert.deepEqual(result.invocation.args,["a b","--x"]); assert.equal(result.stdin,"hello");
    const driver={resolveBinary:()=>file,buildInvocation:()=>({binary:file,args:["x"],settingsPath:"special"})};
    assert.equal(resolveAdapterTransport({driver,request:{binary:file,mode:"run"}}).invocation.settingsPath,"special");
    executionEnvelopeContext({repo:dir,config:{},binaryPath:file});
    assert.ok(buildExecutionEnvelope({repo:dir,config:{},binary:file,args:["a b"]}).context);
  } finally { fs.readFileSync=originalRead; }
  const pe=Buffer.alloc(256); pe.write('MZ'); pe.writeUInt32LE(128,60); pe.write('PE\0\0',128,'binary'); pe.writeUInt16LE(0x20b,152);
  const fixtures=[["pe",pe],["bad",Buffer.from("MZ")],["elf.exe",Buffer.from([127,69,76,70])],["shim.cmd","x"],["shim.bat","x"]];
  for(const [name,data] of fixtures) { const p=path.join(dir,name); fs.writeFileSync(p,data); const full=classifyBinary(p), fast=classifyBinary(p,{includeDigest:false}); assert.deepEqual(fast,{...full,contentDigest:null}); }
  const broken=path.join(dir,"broken"), cycle=path.join(dir,"cycle"); fs.symlinkSync("missing",broken); fs.symlinkSync("cycle",cycle);
  for(const p of [path.join(dir,"missing"),broken,cycle,dir]) assert.deepEqual(classifyBinary(p,{includeDigest:false}),classifyBinary(p));
  const link=path.join(dir,"link"); fs.symlinkSync(file,link);
  assert.equal(resolveAdapterTransport({request:{binary:link}}).available,true);
  fs.unlinkSync(link); fs.symlinkSync(path.join(dir,"pe"),link);
  if(process.platform!=="win32") {
    const plan=assembleAdapterLaunchPlan({launchRequest:{binary:link},config:{},repo:dir});
    assert.equal(plan.available,false); assert.equal(plan.reason,"windows_interop_not_contained");
    const envelope=buildExecutionEnvelope({repo:dir,config:{},binary:link});
    assert.equal(envelope.available,false);
    assert.equal(envelope.reason,envelope.context.mechanism.available ? "windows_interop_not_contained" : envelope.context.mechanism.reason);
  }
  console.log("PASS backlog 6a binary admission");
} finally { fs.rmSync(dir,{recursive:true,force:true}); }
