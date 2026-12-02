import {test,expect} from 'bun:test';
import {AttendanceStore} from '../server/store-attendance';
import {parseWorkshopConfig} from '../server/workshop-config';
import {copyFileSync,existsSync,mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
const python=Bun.which('python3');
const hostedWindows=process.platform==='win32'&&process.env.GITHUB_ACTIONS==='true';
const skipCoSy=!python&&!hostedWindows;
const adapter=resolve(import.meta.dir,'../scripts/convert-cosy-roster.py');
// One invented worksheet with a date serial in C3. Preparing it costs no Python processes during the test.
const fixture=resolve(import.meta.dir,'../desktop/tests/fixtures/cosy-fictional.xlsx');
const cosyWorkshop={sessionId:'example-session-001',title:'Example Hands-On Workshop',date:'2030-01-15',startTime:'13:00',sourceStatuses:{Booked:'confirmed',Cancelled:'cancelled','Waiting List':'waiting'}};

async function convert(xlsx:string,destination:string,config:string,trace:(event:string)=>void){
 if(!python)throw new Error('CoSy adapter qualification: python3 is unavailable on PATH');
 // Wait for the child exit without making its completion depend on pipe drainage.
 const stdout=Bun.file(`${destination}.stdout`);
 const stderr=Bun.file(`${destination}.stderr`);
 trace('launching Python');
 const child=Bun.spawn([python,adapter,xlsx,destination,'--workshop',config,'--exported-at','2030-01-10T09:00:00Z'],{stdout,stderr,windowsHide:true});
 trace(`Python process started (pid ${child.pid})`);
 const code=await child.exited;
 trace(`converter exited (code ${code}, signal ${child.signalCode??'none'})`);
 return {code,stdout:await stdout.text(),stderr:await stderr.text()};
}

function requireConversionSuccess(run:Awaited<ReturnType<typeof convert>>){
 if(run.code!==0)throw new Error(`CoSy conversion: converter exited with code ${run.code}\n${run.stderr.trim()}`);
}

test.skipIf(skipCoSy)('CoSy adapter output passes the service import checks for the configured workshop',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'cosy-adapter-'));const xlsx=join(dir,'fictional.xlsx'),out=join(dir,'roster.json'),config=join(dir,'workshop.json');
 const started=performance.now();
 const phase=(message:string)=>console.error(`CoSy adapter +${Math.round(performance.now()-started)} ms: ${message}`);
 try{
  writeFileSync(config,JSON.stringify(cosyWorkshop));
  copyFileSync(fixture,xlsx);
  phase('invented XLSX fixture ready');
  const run=await convert(xlsx,out,config,event=>phase(`conversion: ${event}`));
  requireConversionSuccess(run);
  expect(run.stderr).toBe('');expect(JSON.parse(run.stdout)).toMatchObject({records:3,status_counts:{confirmed:1,cancelled:1,waiting:1}});
  const roster=JSON.parse(readFileSync(out,'utf8'));
  expect(roster).toMatchObject({sessionId:'example-session-001',date:'2030-01-15',source:{filename:'fictional.xlsx'}});
  expect(roster.participants.map((p:any)=>[p.name,p.email,p.booking,p.sourceStatus])).toEqual([['Alex Example','alex@example.org','confirmed','Booked'],['Robin Example','robin@example.org','waiting','Waiting List'],['Taylor Example','','cancelled','Cancelled']]);
  phase('service import: starting');
  const store=new AttendanceStore(':memory:',parseWorkshopConfig(cosyWorkshop));
  try{expect(store.import(roster,'test').participants).toHaveLength(3);}
  finally{store.close();}
  phase('service import: complete');
  // A different workshop date stops the conversion rather than producing a mismatched roster.
  writeFileSync(config,JSON.stringify({...cosyWorkshop,date:'2030-01-16'}));
  const wrongOut=join(dir,'other.json');
  const wrong=await convert(xlsx,wrongOut,config,event=>phase(`wrong-session refusal: ${event}`));
  expect(wrong.code).not.toBe(0);
  expect(wrong.stderr).toContain('Wrong session date');
  expect(existsSync(wrongOut)).toBe(false);
 }finally{rmSync(dir,{recursive:true});}
});

test.skipIf(skipCoSy)('CoSy adapter reports a failed conversion before service import',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'cosy-adapter-'));
 const config=join(dir,'workshop.json'),out=join(dir,'roster.json');
 try{
  writeFileSync(config,JSON.stringify(cosyWorkshop));
  const trace=(event:string)=>console.error(`CoSy missing-XLSX control: ${event}`);
  const run=await convert(join(dir,'missing.xlsx'),out,config,trace);
  expect(()=>requireConversionSuccess(run)).toThrow(/CoSy conversion: converter exited with code [1-9]\d*[\s\S]*FileNotFoundError/);
  expect(existsSync(out)).toBe(false);
 }finally{rmSync(dir,{recursive:true});}
});
