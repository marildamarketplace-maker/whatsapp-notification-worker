import {createServer,type Server} from 'node:http';
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,beforeEach,describe,it,expect,vi} from 'vitest';
import {PrivateModuleStorage} from '../src/module/storage.js';
import {ModuleService} from '../src/module/service.js';
import {loadModuleConfig} from '../src/module/config.js';
import {createLogger} from '../src/utils/logger.js';
import type {CleanupObject,RuntimeRepository} from '../src/module/contracts.js';
import type {ModuleGateway} from '../src/module/gateway.js';
let server:Server,url:string,infoStatus=400,deleteStatus=200,hang=false,raw:string|null=null;
let info:unknown,requests:Array<{method:string;path:string;body:string}>=[];
const object:CleanupObject={id:randomUUID(),instancia_id:randomUUID(),object_path:'',revision:'1',lease_token:randomUUID()};
object.object_path=object.instancia_id+'/'+object.id+'/image.png';
beforeAll(async()=>{
 server=createServer((req,res)=>{
  let body='';req.on('data',chunk=>{body+=chunk;});req.on('end',()=>{
   requests.push({method:req.method??'',path:req.url??'',body});
   if(req.method==='DELETE'){res.writeHead(deleteStatus,{'Content-Type':'application/json'});res.end('[]');return;}
   if(hang)return;
   res.writeHead(infoStatus,{'Content-Type':'application/json'});res.end(raw??JSON.stringify(info));
  });
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const a=server.address();if(!a||typeof a==='string')throw new Error('NO_LOCAL_ADDRESS');url='http://127.0.0.1:'+a.port;
});
beforeEach(()=>{infoStatus=400;deleteStatus=200;hang=false;raw=null;info={statusCode:'404',code:'NoSuchKey',error:'not_found',message:'Object not found'};requests=[];});
afterAll(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
const config=()=>loadModuleConfig({NODE_ENV:'test',WHATSAPP_MODULE_ENABLED:'true',WHATSAPP_CUTOVER_ACK:'legacy-senders-stopped',WHATSAPP_DATABASE_URL:'postgresql://worker_test:local@localhost/worker_test',WHATSAPP_QR_ENCRYPTION_KEY:Buffer.alloc(32,1).toString('base64'),EVOLUTION_API_URL:url,EVOLUTION_API_KEY:'fixture-evolution',WHATSAPP_STORAGE_URL:url,WHATSAPP_STORAGE_SERVICE_KEY:'fixture-storage',REQUEST_TIMEOUT_MS:'100'});
function cleanup(){
 let pending=true;
 const repo={claimMessage:vi.fn(),instance:vi.fn(),markSending:vi.fn(),finish:vi.fn(),claimCommand:vi.fn(),ownsCommand:vi.fn(),finishCommand:vi.fn(),updateIdentity:vi.fn(),publishGroups:vi.fn(),media:vi.fn(),mediaState:vi.fn(),
  expiredMedia:vi.fn().mockResolvedValueOnce(object).mockResolvedValue(null),maintenance:vi.fn(),finishCleanup:vi.fn().mockImplementation(async()=>{pending=false;return true;}),retryCleanup:vi.fn()} satisfies RuntimeRepository;
 const gateway={identity:vi.fn(),create:vi.fn(),connect:vi.fn(),disconnect:vi.fn(),remove:vi.fn(),groups:vi.fn(),send:vi.fn()} satisfies ModuleGateway;
 return{repo,pending:()=>pending,service:new ModuleService(repo,gateway,new PrivateModuleStorage(config()),config(),createLogger('silent'))};
}
describe('real Storage adapter against faithful bounded HTTP metadata responses',()=>{
 it.each([400,404])('confirms structured NoSuchKey404 over HTTP%s and completes GC',async status=>{
  infoStatus=status;const c=cleanup();await c.service.maintenance();expect(c.pending()).toBe(false);expect(c.repo.finishCleanup).toHaveBeenCalledWith(object);expect(c.repo.retryCleanup).not.toHaveBeenCalled();
  expect(requests.map(r=>[r.method,r.path])).toEqual([['DELETE','/storage/v1/object/whatsapp-private'],['GET','/storage/v1/object/info/whatsapp-private/'+object.object_path]]);
  expect(JSON.parse(requests[0]!.body)).toEqual({prefixes:[object.object_path]});
 });
 it('accepts numeric404 metadata without accepting a success response as absence',async()=>{
  info={statusCode:404,code:'NoSuchKey'};await expect(new PrivateModuleStorage(config()).remove(object)).resolves.toBeUndefined();
  infoStatus=200;await expect(new PrivateModuleStorage(config()).remove(object)).rejects.toThrow('STORAGE_DELETE_UNCONFIRMED');
 });
 it.each([
  [200,{id:'recreated',name:'image.png'}],
  [400,{statusCode:'404',code:'NoSuchBucket'}],
  [400,{statusCode:'403',code:'AccessDenied'}],
  [400,{statusCode:'404',code:'InvalidJWT'}],
  [400,{statusCode:'400',code:'NoSuchKey'}],
  [404,{message:'Not Found'}],
  [500,{statusCode:'404',code:'NoSuchKey'}],
 ] as const)('keeps GC pending for HTTP%s with non-confirming metadata%j',async(status,value)=>{
  infoStatus=status;info=value;const c=cleanup();await c.service.maintenance();expect(c.pending()).toBe(true);expect(c.repo.finishCleanup).not.toHaveBeenCalled();expect(c.repo.retryCleanup).toHaveBeenCalledWith(object);
 });
 it('keeps GC pending on timeout rather than treating it as absence',async()=>{
  hang=true;const c=cleanup();await c.service.maintenance();expect(c.pending()).toBe(true);expect(c.repo.finishCleanup).not.toHaveBeenCalled();expect(c.repo.retryCleanup).toHaveBeenCalledOnce();server.closeAllConnections();
 });
 it.each(['not-json',JSON.stringify({code:'NoSuchKey',statusCode:'404',padding:'x'.repeat(32768)})])('rejects malformed or oversized metadata without downloading file content',async value=>{
  raw=value;const c=cleanup();await c.service.maintenance();expect(c.pending()).toBe(true);expect(c.repo.finishCleanup).not.toHaveBeenCalled();expect(c.repo.retryCleanup).toHaveBeenCalledOnce();expect(requests.at(-1)?.path).toContain('/object/info/');
 });
 it('does not acknowledge cleanup when DELETE fails',async()=>{
  deleteStatus=500;const c=cleanup();await c.service.maintenance();expect(c.pending()).toBe(true);expect(c.repo.finishCleanup).not.toHaveBeenCalled();expect(requests).toHaveLength(1);
 });
 it('rejects foreign or traversing object paths before any HTTP request',async()=>{
  const storage=new PrivateModuleStorage(config());for(const path of ['../private',randomUUID()+'/'+object.id+'/image.png',object.instancia_id+'/../image.png'])await expect(storage.remove({...object,object_path:path})).rejects.toThrow('INVALID_OBJECT_PATH');expect(requests).toHaveLength(0);
 });
});
