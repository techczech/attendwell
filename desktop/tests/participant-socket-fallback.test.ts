import {expect,test} from 'bun:test';
import {lstatSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {fixtureRegisterCommand} from '../../tests/desktop-fixture-tools.ts';
import {removeTempDir} from '../../tests/service-spawn.ts';
import {socketFixtureDir} from '../../tests/socket-fixture.ts';
import {createRuntime,type RuntimeSnapshot} from '../runtime/index.ts';
import {loopbackJson,loopbackStatus,nodeProcessHost} from '../runtime/process-control.ts';

const PUBLIC_ORIGIN='https://gentle-example-river-test.trycloudflare.com';
const PUBLIC_HOST=new URL(PUBLIC_ORIGIN).host;
const PARTICIPANT_NAMES='/api/participant-names';
const SOCKET_NAME='p-000000000000.sock';

function openRuntime(root:string,dataRoot:string){
 const [bun,register]=fixtureRegisterCommand();
 const stub=path.join(root,'stub-tunnel.ts');
 writeFileSync(stub,`
console.error('INF |  ${PUBLIC_ORIGIN}   |');
console.error('INF Registered tunnel connection connIndex=0 event=0 ip=198.51.100.1 location=test protocol=quic');
setInterval(()=>{},1000);
`,{mode:0o600});
 let gatewayPort:number|undefined;
 const rt=createRuntime({
  dataRoot,resourcesRoot:root,assets:root,sidecar:register,cloudflared:stub,
  settings:{tunnel:{mode:'quick'}},
  host:{...nodeProcessHost,spawn(request){
   if(request.command===register)return nodeProcessHost.spawn({...request,command:bun,args:[register,...request.args]});
   if(request.command!==stub)throw new Error('Unexpected fixture executable');
   const target=request.args[request.args.indexOf('--url')+1]??'';
   const match=/^http:\/\/127\.0\.0\.1:(\d+)$/.exec(target);
   if(!match)throw new Error('The stub requires a loopback gateway');
   gatewayPort=Number(match[1]);
   return nodeProcessHost.spawn({...request,command:bun,args:[stub,...request.args]});
  }},
 });
 return {rt,gatewayPort(){
  if(gatewayPort===undefined)throw new Error('The tunnel stub was not given a gateway port');
  return gatewayPort;
 }};
}

type Fixture=ReturnType<typeof openRuntime>;

async function withFallbackFixture(run:(fixture:Fixture,root:string,runDir:string)=>Promise<void>){
 // Allow room for the directory and socket names the production fallback will create.
 const root=socketFixtureDir('sf-','attendwell-00000000/'+SOCKET_NAME);
 const dataRoot=path.join(root,'long-data-root-'.repeat(6));
 const previousTmp=process.env.TMPDIR;
 process.env.TMPDIR=root;
 try{
  const fixture=openRuntime(root,dataRoot);
  try{await run(fixture,root,path.join(dataRoot,'run'));}
  finally{await fixture.rt.shutdown();}
 }finally{
  if(previousTmp===undefined)delete process.env.TMPDIR;
  else process.env.TMPDIR=previousTmp;
  removeTempDir(root);
 }
}

function runningSocket(snapshot:RuntimeSnapshot){
 const service=snapshot.service;
 if(snapshot.session!=='running'||service.state!=='running'||!service.participant||!('socketPath' in service.participant)){
  throw new Error(`Expected a running Unix-socket participant listener, got ${JSON.stringify(snapshot)}`);
 }
 return service.participant.socketPath;
}

test.skipIf(process.platform==='win32')('a long run path uses the runtime-owned private Unix socket through the real gateway',async()=>{
 await withFallbackFixture(async({rt,gatewayPort},root,runDir)=>{
  const workshop=rt.workshops.create({title:'Fictional Socket Workshop',date:'2031-04-02'});
  rt.openWorkshop(workshop.id);
  expect(Buffer.byteLength(path.join(runDir,SOCKET_NAME))).toBeGreaterThanOrEqual(104);
  const snapshot=await rt.startSession();
  expect(snapshot.tunnel).toMatchObject({state:'online',url:PUBLIC_ORIGIN});
  const socket=runningSocket(snapshot);
  const dir=path.dirname(socket);
  expect(path.dirname(dir)).toBe(root);
  expect(path.basename(dir)).toMatch(/^attendwell-[0-9a-f]{8}$/);
  expect(Buffer.byteLength(socket)).toBeLessThan(104);
  const folderInfo=lstatSync(dir);
  expect(folderInfo.isDirectory()).toBe(true);
  expect(folderInfo.uid).toBe(process.getuid!());
  expect(folderInfo.mode&0o777).toBe(0o700);
  const socketInfo=lstatSync(socket);
  expect(socketInfo.isSocket()).toBe(true);
  expect(socketInfo.uid).toBe(folderInfo.uid);

  expect(await loopbackJson(gatewayPort(),PARTICIPANT_NAMES,PUBLIC_HOST)).toMatchObject({participants:[]});
  expect(await loopbackStatus(gatewayPort(),'/api/roster',PUBLIC_HOST)).toBe(404);
 });
},25000);
