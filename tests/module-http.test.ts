import {createServer,type Server} from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {beforeAll,beforeEach,afterAll,it,expect} from 'vitest';
import {loadModuleConfig} from '../src/module/config.js';
import {ModuleEvolutionGateway} from '../src/module/gateway.js';
import {PrivateModuleStorage} from '../src/module/storage.js';
import type {Media} from '../src/module/contracts.js';
let server:Server,url:string,body='',path='',apiKey='',origin='',method='';
let data:unknown,status=200,hang=false,liveState='open';
let paths:string[]=[];
const image=Buffer.from('iVBORw0KGgo=','base64');
beforeAll(async()=>{
 server=createServer((req,res)=>{body='';path=req.url??'';apiKey=String(req.headers.apikey??'');origin=String(req.headers.origin??'');method=req.method??'';paths.push(path);
 req.on('data',chunk=>body+=chunk);req.on('end',()=>{
 if(path.startsWith('/chat/whatsappNumbers/')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify([{number:'5537988031061',exists:true,jid:'5537988031061@s.whatsapp.net'}]));return;}
 if(hang)return;res.statusCode=status;
 if(data instanceof Buffer){res.setHeader('Content-Type','image/png');res.end(data);return;}
 res.setHeader('Content-Type','application/json');res.end(JSON.stringify(path.startsWith('/instance/connectionState/')?{instance:{state:liveState}}:data));});});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();if(!address||typeof address==='string')throw new Error();url='http://127.0.0.1:'+address.port;
});
beforeEach(()=>{status=200;hang=false;data={};body='';paths=[];liveState='open';});
afterAll(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
const config=()=>loadModuleConfig({NODE_ENV:'test',WHATSAPP_MODULE_ENABLED:'true',WHATSAPP_CUTOVER_ACK:'legacy-senders-stopped',WHATSAPP_DATABASE_URL:'postgresql://worker_test:local@localhost/worker_test',WHATSAPP_QR_ENCRYPTION_KEY:Buffer.alloc(32,1).toString('base64'),EVOLUTION_API_URL:url,EVOLUTION_API_KEY:'fixture-only',WHATSAPP_STORAGE_URL:url,WHATSAPP_STORAGE_SERVICE_KEY:'storage-fixture-only',REQUEST_TIMEOUT_MS:'80'});
it('looks up exact instance and strips returned secrets before identity leaves adapter',async()=>{
 data=[{name:'wa_fixture',ownerJid:'5537988031061@s.whatsapp.net',connectionStatus:'open',token:'must-never-leave-adapter',Proxy:{password:'secret'}}];
 expect(await new ModuleEvolutionGateway(config()).identity('wa_fixture')).toEqual({phone:'5537988031061',state:'CONNECTED'});
 expect(paths).toContain('/instance/fetchInstances?instanceName=wa_fixture');expect(paths).toContain('/instance/connectionState/wa_fixture');expect(apiKey).toBe('fixture-only');expect(origin).toBe(url);
});
it('sends one canonical individual contact and validates matching receipt',async()=>{
 data={key:{id:'fixture-message',remoteJid:'5537988031061@s.whatsapp.net',fromMe:true},status:'PENDING'};
 expect(await new ModuleEvolutionGateway(config()).send('wa_fixture','5537988031061@s.whatsapp.net','fictício')).toEqual({messageId:'fixture-message'});
 expect(paths).toEqual(['/chat/whatsappNumbers/wa_fixture','/message/sendText/wa_fixture']);expect(path).toBe('/message/sendText/wa_fixture');expect(method).toBe('POST');expect(JSON.parse(body)).toEqual({number:'5537988031061@s.whatsapp.net',text:'fictício'});
});
it('fetches groups without participants and returns only minimum DTO',async()=>{
 data=[{id:'120363412284116447@g.us',subject:'Fixture',participants:[{id:'private'}]}];
 expect(await new ModuleEvolutionGateway(config()).groups('wa_fixture')).toEqual([{id:'120363412284116447@g.us',nome:'Fixture'}]);expect(path).toBe('/group/fetchAllGroups/wa_fixture?getParticipants=false');
});
it('gets QR only from the bounded documented base64 field',async()=>{
 data={base64:'data:image/png;base64,iVBORw0KGgo=',code:'opaque',apikey:'must-not-propagate'};
 expect(await new ModuleEvolutionGateway(config()).connect('wa_fixture')).toBe('data:image/png;base64,iVBORw0KGgo=');expect(path).toBe('/instance/connect/wa_fixture');
});
it('does not follow redirect or expose provider error as success',async()=>{
 status=302;data={};await expect(new ModuleEvolutionGateway(config()).identity('wa_fixture')).rejects.toThrow('IDENTITY_CHECK_FAILED');
});
it('keeps POST timeout uncertain',async()=>{
 hang=true;await expect(new ModuleEvolutionGateway(config()).send('wa_fixture','5537988031061@s.whatsapp.net','fixture')).rejects.toMatchObject({kind:'uncertain'});
});
function media():Media{const id=randomUUID(),instance=randomUUID();return {id,instancia_id:instance,object_path:instance+'/'+id+'/image.png',mimetype:'image/png',bytes:image.length,sha256:createHash('sha256').update(image).digest('hex'),estado:'READY',expires_at:new Date(Date.now()+60000)};}
it('downloads only fixed private Storage origin and verifies hash/type/size',async()=>{
 data=image;const m=media();const result=await new PrivateModuleStorage(config()).download(m);expect(result).toEqual({media:image.toString('base64'),mimetype:'image/png'});expect(path).toBe('/storage/v1/object/whatsapp-private/'+m.object_path);
});
it('rejects incorrect object integrity before Evolution POST',async()=>{
 data=image;await expect(new PrivateModuleStorage(config()).download({...media(),sha256:'0'.repeat(64)})).rejects.toThrow('MEDIA_INTEGRITY_INVALID');
});

it('uses live connection state rather than stale connected database metadata',async()=>{
 data=[{name:'wa_fixture',ownerJid:'5537988031061@s.whatsapp.net',connectionStatus:'open'}];liveState='close';
 expect(await new ModuleEvolutionGateway(config()).identity('wa_fixture')).toEqual({phone:'5537988031061',state:'DISCONNECTED'});
});
