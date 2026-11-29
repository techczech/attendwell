import {mkdtempSync,realpathSync} from 'node:fs';
import type {ListenOptions,Server} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Reserve room for mkdtemp's suffix and the longest socket name the fixture will use. The runtime uses its
// private run directory below 100 bytes, so use that budget here too. Keep other fixtures in the inherited temp root.
export function socketFixtureDir(prefix:string,relativeSocket:string):string{
 if(process.platform==='win32')return mkdtempSync(join(tmpdir(),prefix));
 const fits=(root:string)=>Buffer.byteLength(join(root,prefix+'000000',relativeSocket))<100;
 const inherited=realpathSync(tmpdir());
 if(fits(inherited))return mkdtempSync(join(inherited,prefix));
 const short=realpathSync(process.env.ATTENDWELL_TEST_SOCKET_ROOT||'/tmp');
 if(!fits(short))throw new Error(`Fixture socket path is too long even under ${short}`);
 return mkdtempSync(join(short,prefix));
}

// Resolve when the fixture is listening. A failed bind should report its original error to the test.
export function bindFixture(server:Server,options:ListenOptions):Promise<void>{
 return new Promise((resolve,reject)=>{
  const ready=()=>{server.off('error',failed);resolve();};
  const failed=(error:unknown)=>{server.off('listening',ready);reject(error);};
  server.once('error',failed);
  server.once('listening',ready);
  try{server.listen(options);}
  catch(error){server.off('error',failed);failed(error);}
 });
}
