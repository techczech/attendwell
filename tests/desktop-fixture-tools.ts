import {spawnSync} from 'node:child_process';
import {statSync} from 'node:fs';
import {resolve} from 'node:path';

const registerSidecar=resolve(import.meta.dir,'../server/start-attendance.ts');
const gatewayHost=resolve(import.meta.dir,'../desktop/tests/gateway-node-host.ts');

export function desktopFixturePaths(){
 // The override is an executable path, so a bad override cannot fall back to a different Node.
 const configured=process.env.ATTENDWELL_TEST_NODE;
 return {node:configured?resolve(configured):Bun.which('node'),gatewayHost,bun:process.execPath,registerSidecar};
}

function requireFixtureFile(label:string,file:string|null):string{
 if(!file||!statSync(file,{throwIfNoEntry:false})?.isFile()){
  throw new Error(`[AttendWell fixture missing] ${label}: ${file??'node was not found on PATH'}`);
 }
 return file;
}

export const fixtureNode=()=>requireFixtureFile('Node executable',desktopFixturePaths().node);
export const fixtureGatewayHost=()=>requireFixtureFile('gateway host script',gatewayHost);
// These integration tests run tracked service source under Bun. The packaged sidecar is used by
// a separate desktop check, and must never silently substitute for this fixture.
export const fixtureRegister=()=>requireFixtureFile('register sidecar fixture',registerSidecar);
export const fixtureRegisterCommand=():[string,string]=>[process.execPath,fixtureRegister()];

type ChildResult={status:number|null;signal:string|null;stderr:string;error?:Error};
export function fixtureChildFailure(label:string,{status,signal,stderr,error}:ChildResult):Error{
 const outcome=signal?`signal ${signal}`:status===null?'no exit status':`exit ${status}`;
 return new Error(`[AttendWell fixture child failed] ${label}: ${outcome}${error?` (${error.message})`:''}\nstderr: ${stderr.trim()||'(empty)'}`);
}

export function runFixtureNode(label:string,args:string[],timeout?:number){
 const executable=fixtureNode();
 const result=spawnSync(executable,args,{encoding:'utf8',timeout,windowsHide:true});
 if(result.error||result.status!==0)throw fixtureChildFailure(`${label} (${executable})`,{...result,stderr:result.stderr??''});
 return result;
}
