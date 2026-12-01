import {expect,test} from 'bun:test';
import {once} from 'node:events';
import {existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {fixtureRegisterCommand} from '../../tests/desktop-fixture-tools.ts';
import {removeTempDir} from '../../tests/service-spawn.ts';
import {socketFixtureDir} from '../../tests/socket-fixture.ts';
import {createRuntime,type Runtime,type RuntimeSnapshot} from '../runtime/index.ts';
import {loopbackJson,loopbackStatus,nodeProcessHost,portAcceptsConnections,socketAcceptsConnections,type ChildLike} from '../runtime/process-control.ts';
import {defaultServiceProbe} from '../runtime/service-supervisor.ts';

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
 let registerChild:ChildLike|undefined;
 let healthBarrier:Promise<void>|undefined;
 const rt=createRuntime({
  dataRoot,resourcesRoot:root,assets:root,sidecar:register,cloudflared:stub,
  settings:{tunnel:{mode:'quick'}},
  serviceProbe:async(launch,participant,bearer?:string)=>{
   if(healthBarrier)await healthBarrier;
   if(!bearer)throw new Error('The fixture health probe requires the organiser key');
   return defaultServiceProbe(launch,participant,bearer);
  },
  host:{...nodeProcessHost,spawn(request){
   if(request.command===register){
    registerChild=nodeProcessHost.spawn({...request,command:bun,args:[register,...request.args]});
    return registerChild;
   }
   if(request.command!==stub)throw new Error('Unexpected fixture executable');
   const target=request.args[request.args.indexOf('--url')+1]??'';
   const match=/^http:\/\/127\.0\.0\.1:(\d+)$/.exec(target);
   if(!match)throw new Error('The stub requires a loopback gateway');
   gatewayPort=Number(match[1]);
   return nodeProcessHost.spawn({...request,command:bun,args:[stub,...request.args]});
  }},
 });
 return {
  rt,
  gatewayPort(){
   if(gatewayPort===undefined)throw new Error('The tunnel stub was not given a gateway port');
   return gatewayPort;
  },
  crashRegister(){
   if(!registerChild?.kill('SIGKILL'))throw new Error('Could not stop the fixture register');
  },
  holdServiceHealth(){
   let release!:()=>void;
   healthBarrier=new Promise<void>(resolve=>{release=resolve;});
   return ()=>{healthBarrier=undefined;release();};
  },
 };
}

type Fixture=ReturnType<typeof openRuntime>;

async function withFallbackFixture(run:(fixture:Fixture,root:string,dataRoot:string)=>Promise<void>){
 // Allow room for the directory and socket names the production fallback will create.
 const root=socketFixtureDir('sf-','attendwell-00000000/'+SOCKET_NAME);
 const dataRoot=path.join(root,'long-data-root-'.repeat(6));
 const previousTmp=process.env.TMPDIR;
 process.env.TMPDIR=root;
 try{
  const fixture=openRuntime(root,dataRoot);
  try{await run(fixture,root,dataRoot);}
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
 await withFallbackFixture(async({rt,gatewayPort},root,dataRoot)=>{
  const workshop=rt.workshops.create({title:'Fictional Socket Workshop',date:'2031-04-02'});
  rt.openWorkshop(workshop.id);
  expect(Buffer.byteLength(path.join(dataRoot,'run',SOCKET_NAME))).toBeGreaterThanOrEqual(104);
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

async function waitForService(rt:Runtime,state:RuntimeSnapshot['service']['state']){
 const signal=AbortSignal.timeout(8000);
 let snapshot=rt.status.get();
 while(snapshot.service.state!==state){
  await once(rt.status,'change',{signal});
  snapshot=rt.status.get();
 }
 return snapshot;
}

const PERSON='Parker Socket Example';

async function seedRegister(rt:Runtime,snapshot:RuntimeSnapshot){
 if(snapshot.service.state!=='running')throw new Error('Expected the fixture register to be running');
 const url=snapshot.service.organiserUrl;
 const bearer=rt.organiserAuth(url);
 if(!bearer)throw new Error('The fixture register has no organiser key');
 const response=await fetch(url+'/api/add-participant',{
  method:'POST',signal:AbortSignal.timeout(3000),
  headers:{Authorization:`Bearer ${bearer}`,Origin:url,'Content-Type':'application/json','X-Attendance-Request':'1'},
  body:JSON.stringify({name:PERSON}),
 });
 expect(response.status).toBe(200);
 await response.body?.cancel();
}

async function expectFixturePerson(port:number){
 const result=await loopbackJson(port,PARTICIPANT_NAMES,PUBLIC_HOST) as {participants:{name:string}[]}|null;
 expect(result?.participants?.map(person=>person.name)).toEqual([PERSON]);
}

async function expectClosedSocket(socket:string){
 expect(await socketAcceptsConnections(socket)).toBe(false);
 expect(existsSync(socket)).toBe(false);
}

test.skipIf(process.platform==='win32')('a crashed, stopped and relaunched register uses fresh sockets and shutdown removes only its own fallback',async()=>{
 await withFallbackFixture(async(fixture,root,dataRoot)=>{
  const {rt,gatewayPort}=fixture;
  const workshop=rt.workshops.create({title:'Fictional Socket Lifecycle',date:'2031-04-02'});
  rt.openWorkshop(workshop.id);
  const first=await rt.startSession();
  const firstSocket=runningSocket(first),owned=path.dirname(firstSocket),firstGateway=gatewayPort();
  const neighbour=path.join(root,'attendwell-neighbour');
  mkdirSync(neighbour,{mode:0o700});
  const markers=[path.join(neighbour,'keep.txt'),path.join(dataRoot,'run','keep.txt')];
  for(const marker of markers)writeFileSync(marker,'Unrelated fixture entry',{mode:0o600});
  await seedRegister(rt,first);
  await expectFixturePerson(firstGateway);

  // Keep the replacement from becoming eligible until the real gateway has answered with no live upstream.
  const release=fixture.holdServiceHealth();
  try{
   fixture.crashRegister();
   await waitForService(rt,'restarting');
   expect(await loopbackStatus(firstGateway,PARTICIPANT_NAMES,PUBLIC_HOST)).toBe(503);
   await expectClosedSocket(firstSocket);
  }finally{release();}
  const restarted=runningSocket(await waitForService(rt,'running'));
  expect(restarted).not.toBe(firstSocket);
  expect(path.dirname(restarted)).toBe(owned);
  expect(gatewayPort()).toBe(firstGateway);
  await expectFixturePerson(firstGateway);

  expect(await rt.endSession()).toEqual({clean:true,leftovers:[]});
  await expectClosedSocket(restarted);
  expect(await portAcceptsConnections(firstGateway)).toBe(false);
  expect(lstatSync(owned).isDirectory()).toBe(true);

  const next=runningSocket(await rt.startSession());
  expect([firstSocket,restarted]).not.toContain(next);
  expect(path.dirname(next)).toBe(owned);
  const nextGateway=gatewayPort();
  await expectFixturePerson(nextGateway);
  expect(await rt.shutdown()).toEqual({clean:true,leftovers:[]});
  await expectClosedSocket(next);
  expect(await portAcceptsConnections(nextGateway)).toBe(false);
  expect(existsSync(owned)).toBe(false);

  const relaunch=openRuntime(root,dataRoot);
  let relaunchedSocket:string,relaunchedGateway:number;
  try{
   relaunch.rt.openWorkshop(workshop.id);
   relaunchedSocket=runningSocket(await relaunch.rt.startSession());
   expect(path.dirname(relaunchedSocket)).not.toBe(owned);
   relaunchedGateway=relaunch.gatewayPort();
   await expectFixturePerson(relaunchedGateway);
  }finally{expect(await relaunch.rt.shutdown()).toEqual({clean:true,leftovers:[]});}
  await expectClosedSocket(relaunchedSocket);
  expect(await portAcceptsConnections(relaunchedGateway)).toBe(false);
  expect(existsSync(path.dirname(relaunchedSocket))).toBe(false);
  for(const marker of markers)expect(readFileSync(marker,'utf8')).toBe('Unrelated fixture entry');
 });
},30000);

test.skipIf(process.platform==='win32')('refusing an oversize fallback path preserves unrelated entries and leaves no fallback directory',async()=>{
 await withFallbackFixture(async({rt,gatewayPort},root)=>{
  const refusalRoot=path.join(root,'too-long-for-a-unix-socket-'.repeat(3));
  mkdirSync(refusalRoot,{mode:0o700});
  const marker=path.join(refusalRoot,'keep.txt');
  writeFileSync(marker,'Unrelated refusal fixture entry',{mode:0o600});
  const before=readdirSync(refusalRoot);
  process.env.TMPDIR=refusalRoot;
  expect(Buffer.byteLength(path.join(refusalRoot,'attendwell-00000000',SOCKET_NAME))).toBeGreaterThanOrEqual(104);
  const workshop=rt.workshops.create({title:'Fictional Socket Refusal',date:'2031-04-02'});
  rt.openWorkshop(workshop.id);

  const snapshots:RuntimeSnapshot[]=[];
  rt.status.on('change',(snapshot:RuntimeSnapshot)=>snapshots.push(snapshot));
  await expect(rt.startSession()).rejects.toThrow('The register would not start for this workshop.');
  // Startup reports the failure before teardown returns the service to off.
  expect(snapshots.find(snapshot=>snapshot.service.state==='failed')?.service).toMatchObject({
   state:'failed',reason:'will-not-start',detail:'The temporary folder path is too long for a private socket.',
  });
  expect(rt.status.get()).toMatchObject({session:'idle',service:{state:'off'},tunnel:{state:'off'}});
  expect(rt.childPids()).toEqual({service:null,tunnel:null,lease:null});
  expect(await portAcceptsConnections(gatewayPort())).toBe(false);
  expect(await rt.shutdown()).toEqual({clean:true,leftovers:[]});
  expect(readFileSync(marker,'utf8')).toBe('Unrelated refusal fixture entry');

  // The refusal must leave the temporary parent as it was, even if startup never records an owned fallback.
  expect(readdirSync(refusalRoot)).toEqual(before);
 });
},25000);
