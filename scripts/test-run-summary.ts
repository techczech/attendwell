import {readFileSync} from 'node:fs';

type CaseState='pass'|'fail'|'skip'|'todo';
type FixtureProblem={kind:'missing prerequisite'|'failed child';detail:string};
export type ReportedCase={name:string;state:CaseState;fixture?:FixtureProblem};
type BaselineCase={
 file:string;
 name:string;
 before:'failed'|'unreproduced';
 cause:'fixture'|'environment'|'product'|'unknown';
};

export function reportedCases(log:string):ReportedCase[] {
 const cases:ReportedCase[]=[];
 let fixture:FixtureProblem|undefined;
 for(const line of log.split(/\r?\n/)){
  // Bun repeats failures and skips in a footer after reporting each case.
  if(/^\d+ tests? (?:failed|skipped|todo):$/.test(line.trim()))break;
  const issue=/^error: \[AttendWell fixture (missing|child failed)\] (.+)$/.exec(line);
  if(issue)fixture={kind:issue[1]==='missing'?'missing prerequisite':'failed child',detail:issue[2]};
  const result=/^\((pass|fail|skip|todo)\) (.+?)(?: \[[\d.]+m?s\])?$/.exec(line.trimEnd());
  if(!result)continue;
  const state=result[1] as CaseState;
  cases.push({state,name:result[2],...(state==='fail'&&fixture?{fixture}:{})});
  fixture=undefined;
 }
 return cases;
}

export function readBaseline(file:string):BaselineCase[]{
 const rows:unknown=JSON.parse(readFileSync(file,'utf8'));
 if(!Array.isArray(rows)||!rows.every(row=>row&&typeof row.file==='string'&&typeof row.name==='string'
  &&['failed','unreproduced'].includes(row.before)&&['fixture','environment','product','unknown'].includes(row.cause))){
  throw new Error(`Invalid baseline inventory: ${file}`);
 }
 return rows;
}

type FileCases={file:string;usableReport:boolean;cases:ReportedCase[]};
export function compareBaseline(baseline:BaselineCase[],reports:FileCases[]){
 const files=new Map(reports.map(report=>[report.file,report]));
 return baseline.map(row=>{
  const report=files.get(row.file);
  const current=report?.usableReport?report.cases.find(test=>test.name===row.name):undefined;
  const verdict=baselineVerdict(row,current);
  return {...row,current:current?.state??'not reported',verdict};
 });
}

function baselineVerdict(row:BaselineCase,current:ReportedCase|undefined){
 if(row.before==='unreproduced')return 'unreproduced';
 if(!current||current.state==='skip'||current.state==='todo')return 'not exercised in this run';
 if(current.fixture)return current.fixture.kind;
 if(current.state==='fail')return row.cause==='product'?'remaining product failure':'still failing';
 if(row.cause==='fixture')return 'reproduced and fixed';
 if(row.cause==='environment')return 'independently environmental';
 return 'passing in this run';
}
