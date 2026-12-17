import { createDecipheriv,randomUUID } from 'node:crypto';
import { describe,it,expect,vi } from 'vitest';
import {Client} from 'pg';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createModulePool} from '../src/module/runtime.js';
import {loadModuleConfig,runtimeMode} from '../src/module/config.js';
import {instanceSchema,messageSchema,normalizeModuleRecipient, type Command, type Message, type RuntimeRepository} from '../src/module/contracts.js';
import {ModuleService} from '../src/module/service.js';
import {ModuleEvolutionGateway} from '../src/module/gateway.js';
import {PrivateModuleStorage} from '../src/module/storage.js';
import {encryptQr} from '../src/module/qr.js';
import {DeliveryError} from '../src/types/notification.js';
import {createLogger} from '../src/utils/logger.js';
import type {AxiosInstance} from 'axios';
const key=Buffer.alloc(32,7).toString('base64');
const source={NODE_ENV:'test',WHATSAPP_MODULE_ENABLED:'true',WHATSAPP_CUTOVER_ACK:'legacy-senders-stopped',WHATSAPP_DATABASE_URL:'postgresql://worker_test:local@localhost/worker_test',WHATSAPP_QR_ENCRYPTION_KEY:key,EVOLUTION_API_URL:'http://localhost:8080',EVOLUTION_API_KEY:'test-key',WHATSAPP_STORAGE_URL:'http://localhost:8000',WHATSAPP_STORAGE_SERVICE_KEY:'test-storage-key'};
const config=loadModuleConfig(source);
const inst={id:randomUUID(),aplicativo_id:randomUUID(),usuario_id:randomUUID(),evolution_name:'wa_fixture',telefone:'5537988031061',estado:'CONNECTED' as const,geracao:'1',habilitada:true};
const message:Message={id:randomUUID(),instancia_id:inst.id,aplicativo_id:inst.aplicativo_id,usuario_id:inst.usuario_id,namespace:'cliente',geracao:'1',tipo:'text',destinatario:'5537988031061',texto:'Teste fictício',media_id:null,worker_id:randomUUID(),lease_token:randomUUID(),content_expires_at:new Date(Date.now()+60000)};
const command:Command={id:randomUUID(),instancia_id:inst.id,tipo:'STATUS',geracao:'1',worker_id:randomUUID(),lease_token:randomUUID()};
function mocks(){
  const repo={claimMessage:vi.fn(),instance:vi.fn().mockResolvedValue(inst),markSending:vi.fn().mockResolvedValue(true),finish:vi.fn().mockResolvedValue(true),claimCommand:vi.fn(),ownsCommand:vi.fn().mockResolvedValue(true),finishCommand:vi.fn().mockResolvedValue(true),updateIdentity:vi.fn().mockResolvedValue(true),publishGroups:vi.fn().mockResolvedValue(true),media:vi.fn(),mediaState:vi.fn(),expiredMedia:vi.fn().mockResolvedValue(null),finishCleanup:vi.fn().mockResolvedValue(true),retryCleanup:vi.fn(),maintenance:vi.fn()} satisfies RuntimeRepository;
  const gateway={identity:vi.fn().mockResolvedValue({phone:inst.telefone,state:'CONNECTED'}),send:vi.fn(async(_name:string,_to:string,_text:string,_image?:unknown,beforeSend?:()=>Promise<void>)=>{await beforeSend?.();return {messageId:'provider-fixture'};}),create:vi.fn(),connect:vi.fn(),disconnect:vi.fn(),remove:vi.fn(),groups:vi.fn().mockResolvedValue([{id:'120363412284116447@g.us',nome:'Grupo fictício'}])};
  const storage={download:vi.fn(),remove:vi.fn()};
  const service=new ModuleService(repo,gateway,storage,config,createLogger('silent'),async()=>{});
  return {repo,gateway,storage,service};
}
describe('legacy PostgreSQL identity references',()=>{
 const legacyApp='00000000-0000-0000-0000-000000000001';
 it('provisions an existing application without rejecting its UUID before the provider call',async()=>{
  const {repo,gateway,service}=mocks();
  const legacy={...inst,aplicativo_id:legacyApp,telefone:null,estado:'CREATING' as const};
  repo.instance.mockImplementation(async()=>instanceSchema.parse(legacy));
  gateway.identity.mockResolvedValueOnce(null).mockResolvedValueOnce({phone:null,state:'DISCONNECTED'});
  const create={...command,tipo:'CREATE' as const};
  await service.processCommand(create);
  expect(gateway.create).toHaveBeenCalledOnce();
  expect(repo.updateIdentity).toHaveBeenCalledWith(legacy,null,'DISCONNECTED');
  expect(repo.finishCommand).toHaveBeenCalledWith(create,'CONCLUIDO',null,{});
 });
 it('delivers a claimed message whose application has a legacy PostgreSQL UUID',async()=>{
  const {repo,gateway,service}=mocks();
  const legacy={...inst,aplicativo_id:legacyApp};
  repo.instance.mockImplementation(async()=>instanceSchema.parse(legacy));
  const claimed=messageSchema.parse({...message,aplicativo_id:legacyApp});
  await service.processMessage(claimed);
  expect(repo.markSending).toHaveBeenCalledWith(claimed);
  expect(gateway.send).toHaveBeenCalledOnce();
  expect(repo.finish).toHaveBeenCalledWith(claimed,'ACEITO_EVOLUTION',null,'provider-fixture');
 });
 it('rejects malformed references and keeps generated resource identifiers strict',()=>{
  expect(instanceSchema.safeParse({...inst,aplicativo_id:'invalid-app'}).success).toBe(false);
  expect(instanceSchema.safeParse({...inst,id:legacyApp}).success).toBe(false);
  expect(messageSchema.safeParse({...message,instancia_id:legacyApp}).success).toBe(false);
 });
});
describe('module gates and recipient contract',()=>{
 it('keeps legacy default and requires explicit cutover',()=>{
  expect(runtimeMode({})).toBe('legacy');expect(()=>runtimeMode({WORKER_MODE:'typo'})).toThrow();
  expect(()=>loadModuleConfig({...source,WHATSAPP_MODULE_ENABLED:undefined})).toThrow();
  expect(()=>loadModuleConfig({...source,WHATSAPP_CUTOVER_ACK:'not-confirmed'})).toThrow();
 });
 it('normalizes connection string options without overriding verified TLS',async()=>{
  const production=loadModuleConfig({...source,NODE_ENV:'production',EVOLUTION_API_URL:'https://evolution.example.invalid',WHATSAPP_STORAGE_URL:'https://storage.example.invalid',WHATSAPP_DATABASE_URL:'postgresql://fixture:fake@db.example.invalid/test?ssl=true&sslmode=no-verify&application_name=unknown'});
  const pool=createModulePool(production);
  expect(new URL(pool.options.connectionString!).searchParams.has('ssl')).toBe(false);
  expect(new URL(pool.options.connectionString!).searchParams.has('sslmode')).toBe(false);
  expect(pool.options.ssl).toMatchObject({rejectUnauthorized:true});await pool.end();
 });
 it.each(['development','production'])('uses verified TLS for remote PostgreSQL in %s',async mode=>{
  for(const query of ['ssl=no-verify','ssl=false','sslmode=disable&sslpassword=synthetic']){
   const cfg=loadModuleConfig({...source,NODE_ENV:mode,EVOLUTION_API_URL:'https://evolution.example.invalid',WHATSAPP_STORAGE_URL:'https://storage.example.invalid',WHATSAPP_DATABASE_URL:'postgresql://fixture:fake@db.example.invalid/test?'+query});
   const pool=createModulePool(cfg);
   try {
    const effective:unknown=Reflect.get(new Client(pool.options),'connectionParameters');
    expect(effective).toMatchObject({ssl:{rejectUnauthorized:true}});
    expect(new URL(pool.options.connectionString!).searchParams.has('sslpassword')).toBe(false);
   }finally{await pool.end();}
  }
 });
 it('preserves the configured PostgreSQL CA in development without connecting',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'whatsapp-tls-'));let pool:ReturnType<typeof createModulePool>|undefined;
  try {
   const path=join(directory,'fixture-ca.pem');await writeFile(path,'SYNTHETIC_CA');
   pool=createModulePool(loadModuleConfig({...source,NODE_ENV:'development',WHATSAPP_DATABASE_URL:'postgresql://fixture:fake@db.example.invalid/test?ssl=no-verify',PG_CA_FILE:path}));
   expect(Reflect.get(new Client(pool.options),'connectionParameters')).toMatchObject({ssl:{rejectUnauthorized:true,ca:'SYNTHETIC_CA'}});
  }finally{await pool?.end();await rm(directory,{recursive:true,force:true});}
 });
 it('limits plaintext PostgreSQL to local test fixtures and rejects remote test databases',async()=>{
  for(const host of ['localhost','127.0.0.1','[::1]']){
   const pool=createModulePool(loadModuleConfig({...source,WHATSAPP_DATABASE_URL:'postgresql://fixture:fake@'+host+'/fixture'}));
   try{expect(Reflect.get(new Client(pool.options),'connectionParameters')).toMatchObject({ssl:false});}finally{await pool.end();}
  }
  expect(()=>createModulePool(loadModuleConfig({...source,WHATSAPP_DATABASE_URL:'postgresql://fixture:fake@db.example.invalid/fixture'}))).toThrow('TEST_DATABASE_MUST_BE_LOCAL');
  const dev=createModulePool(loadModuleConfig({...source,NODE_ENV:'development'}));
  try{expect(Reflect.get(new Client(dev.options),'connectionParameters')).toMatchObject({ssl:{rejectUnauthorized:true}});}finally{await dev.end();}
 });
 it('invalid URL input produces safe field names rather than escaping Zod refinement',()=>{
  expect(()=>loadModuleConfig({...source,EVOLUTION_API_URL:'not-a-url-with-private-input'})).toThrow('EVOLUTION_API_URL');
  expect(()=>loadModuleConfig({...source,WHATSAPP_DATABASE_URL:'not-a-url-with-private-input'})).toThrow('WHATSAPP_DATABASE_URL');
 });
 it('requires verified HTTPS in production and does not expose invalid secrets',()=>{
  expect(()=>loadModuleConfig({...source,NODE_ENV:'production'})).toThrow('EVOLUTION_API_URL');
  try{loadModuleConfig({...source,WHATSAPP_QR_ENCRYPTION_KEY:'never-print-this-secret'});}catch(e){expect(String(e)).not.toContain('never-print-this-secret');}
 });
 it.each(['120363412284116447@g.us','12345-67890@g.us'])('preserves exact group JID %s',to=>expect(normalizeModuleRecipient(to)).toBe(to));
 it('accepts a 21-digit opaque group ID and canonical plus contact',()=>{expect(normalizeModuleRecipient('123456789012345678901@g.us')).toBe('123456789012345678901@g.us');expect(normalizeModuleRecipient('+5537988031061')).toBe('5537988031061@s.whatsapp.net');});
 it('normalizes a contact without guessing Brazil aliases',()=>expect(normalizeModuleRecipient('5537988031061')).toBe('5537988031061@s.whatsapp.net'));
 it.each(['','1@lid','abc','5537988031061@s.whatsapp.net.evil','http://127.0.0.1','123@g.us','00000000000','1234567890123456789012@g.us'])('rejects invalid recipient %s',to=>expect(()=>normalizeModuleRecipient(to)).toThrow());
});
describe('module delivery policy',()=>{
 it('passes exact instance and canonical contact to one POST after markSending',async()=>{
  const {service,repo,gateway}=mocks();await service.processMessage(message);
  expect(gateway.send).toHaveBeenCalledOnce();expect(gateway.send).toHaveBeenCalledWith(inst.evolution_name,'5537988031061@s.whatsapp.net','Teste fictício',undefined,expect.any(Function));
  expect(repo.markSending).toHaveBeenCalledOnce();
  expect(repo.finish).toHaveBeenCalledWith(message,'ACEITO_EVOLUTION',null,'provider-fixture');
 });
 it('disconnected instance ends as failure without POST',async()=>{
  const {service,repo,gateway}=mocks();gateway.identity.mockResolvedValue({phone:inst.telefone,state:'DISCONNECTED'});await service.processMessage(message);
  expect(gateway.send).not.toHaveBeenCalled();expect(repo.finish).toHaveBeenCalledWith(message,'FALHA','INSTANCE_DISCONNECTED',null);
 });
 it('lease/permission loss before POST produces no side effect',async()=>{
  const {service,repo,gateway}=mocks();repo.markSending.mockResolvedValue(false);await service.processMessage(message);expect(repo.finish).toHaveBeenCalledWith(message,'FALHA','PRE_SEND_AUTHORIZATION_FAILED',null);
 });
 it.each(['TRANSPORT_UNCERTAIN','HTTP_UNCERTAIN_500','SEND_RESPONSE_INVALID'])('does not retry %s after POST',async code=>{
  const {service,repo,gateway}=mocks();gateway.send.mockRejectedValue(new DeliveryError('uncertain',code));await service.processMessage(message);
  expect(gateway.send).toHaveBeenCalledOnce();expect(repo.finish).toHaveBeenCalledWith(message,'INCERTO',code,null);
 });
 it.each(['HTTP_REJECTED_400','HTTP_REJECTED_400_RECIPIENT_NOT_ON_WHATSAPP','HTTP_REJECTED_400_TEXT_REQUIRED'])('persists provider rejection %s without retry',async code=>{
  const {service,repo,gateway}=mocks();gateway.send.mockRejectedValue(new DeliveryError('permanent',code));await service.processMessage(message);expect(gateway.send).toHaveBeenCalledOnce();expect(repo.finish).toHaveBeenCalledWith(message,'FALHA',code,null);
 });
 it('records lookup transport failure as a pre-send failure rather than uncertain delivery',async()=>{
  const {service,repo,gateway}=mocks();gateway.send.mockRejectedValue(new DeliveryError('safe-retry','RECIPIENT_LOOKUP_FAILED'));
  await service.processMessage(message);
  expect(gateway.send).toHaveBeenCalledOnce();expect(repo.finish).toHaveBeenCalledWith(message,'FALHA','RECIPIENT_LOOKUP_FAILED',null);
 });
 it('persist failure after accepted POST never resends',async()=>{
  const {service,repo,gateway}=mocks();repo.finish.mockRejectedValue(new Error('database unavailable'));await service.processMessage(message);expect(gateway.send).toHaveBeenCalledOnce();
 });
 it('bounds retry of safe identity checks before sending',async()=>{
  const {service,repo,gateway}=mocks();gateway.identity.mockRejectedValue(new Error('network'));await service.processMessage(message);expect(gateway.identity).toHaveBeenCalledTimes(3);expect(gateway.send).not.toHaveBeenCalled();expect(repo.finish).toHaveBeenCalledWith(message,'FALHA','PRE_SEND_FAILED',null);
 });
 it.each([{geracao:'2'},{habilitada:false},{usuario_id:randomUUID()}])('rejects stale or unauthorized identity before provider',async value=>{
  const {service,repo,gateway}=mocks();repo.instance.mockResolvedValue({...inst,...value});await service.processMessage(message);expect(gateway.identity).not.toHaveBeenCalled();expect(gateway.send).not.toHaveBeenCalled();
 });
 it('rejects expired content before provider',async()=>{
  const {service,gateway}=mocks();await service.processMessage({...message,content_expires_at:new Date(0)});expect(gateway.identity).not.toHaveBeenCalled();
 });
 it('does not download image without own READY media',async()=>{
  const {service,storage,gateway}=mocks();await service.processMessage({...message,tipo:'image',media_id:randomUUID()});expect(storage.download).not.toHaveBeenCalled();expect(gateway.send).not.toHaveBeenCalled();
 });
});
describe('control, QR and group isolation',()=>{
 it('encrypts QR and roundtrips with AEAD',()=>{
  const value='data:image/png;base64,iVBORw0KGgo=';const a=encryptQr(value,key),b=encryptQr(value,key);expect(a).not.toBe(b);expect(a).not.toContain(value);
  const [v,iv,tag,data]=a.split('.');expect(v).toBe('v1');const decipher=createDecipheriv('aes-256-gcm',Buffer.from(key,'base64'),Buffer.from(iv!,'base64url'));decipher.setAuthTag(Buffer.from(tag!,'base64url'));
  expect(Buffer.concat([decipher.update(Buffer.from(data!,'base64url')),decipher.final()]).toString()).toBe(value);
 });
 it('stale command lease cannot start an external control operation',async()=>{
  const {service,repo,gateway}=mocks();repo.ownsCommand.mockResolvedValue(false);await service.processCommand({...command,tipo:'CONNECT'});expect(gateway.connect).not.toHaveBeenCalled();
 });
 it('lease lost after initial lookup prevents create POST',async()=>{
  const {service,repo,gateway}=mocks();repo.ownsCommand.mockResolvedValueOnce(true).mockResolvedValue(false);gateway.identity.mockResolvedValue(null);await service.processCommand({...command,tipo:'CREATE'});expect(gateway.create).not.toHaveBeenCalled();
 });
 it('stores only encrypted QR with bounded expiry',async()=>{
  const {service,repo,gateway}=mocks();gateway.connect.mockResolvedValue('data:image/png;base64,iVBORw0KGgo=');await service.processCommand({...command,tipo:'CONNECT'});
  const result=repo.finishCommand.mock.calls[0]?.[3] as {qr:string;expiresAt:string};expect(result.qr).toMatch(/^v1\./);expect(new Date(result.expiresAt).getTime()-Date.now()).toBeLessThanOrEqual(45000);
 });
 it('discards stale generation without provider access',async()=>{
  const {service,repo,gateway}=mocks();await service.processCommand({...command,geracao:'2'});expect(gateway.identity).not.toHaveBeenCalled();expect(repo.finishCommand).toHaveBeenCalledWith(expect.anything(),'FALHA','STALE_INSTANCE_GENERATION');
 });
 it('publishes minimal groups only if generation still matches',async()=>{
  const {service,repo}=mocks();repo.publishGroups.mockResolvedValue(false);await service.processCommand({...command,tipo:'SINCRONIZAR_GRUPOS'});expect(repo.finishCommand).toHaveBeenCalledWith(expect.anything(),'FALHA','CONTROL_FAILED');
 });
 it('reconciles a create timeout by GET, without second POST',async()=>{
  const {service,gateway,repo}=mocks();gateway.identity.mockResolvedValueOnce(null).mockResolvedValue({phone:inst.telefone,state:'CONNECTED'});gateway.create.mockRejectedValue(new Error('timeout'));await service.processCommand({...command,tipo:'CREATE'});expect(gateway.create).toHaveBeenCalledOnce();expect(repo.finishCommand).toHaveBeenCalledWith(expect.anything(),'CONCLUIDO',null,{});
 });
 it('rejects corrupt upload and keeps it unavailable',async()=>{
  const {service,repo,storage}=mocks();const media={id:randomUUID(),estado:'UPLOADING'};repo.media.mockResolvedValue(media);storage.download.mockRejectedValue(new Error('integrity'));await service.processCommand({...command,tipo:'VALIDATE_MEDIA',resultado:{mediaId:media.id}});expect(repo.mediaState).toHaveBeenCalledWith(media,'REJECTED');
 });
});
describe('provider adapters with simulated HTTP transport',()=>{
 const http=()=>({get:vi.fn(),post:vi.fn(),delete:vi.fn()});
 it('strips participant data and requests no participants',async()=>{
  const transport=http();transport.get.mockResolvedValue({data:[{id:'120363412284116447@g.us',subject:'Grupo',participants:[{id:'private'}],profilePicUrl:'secret'}]});
  const g=new ModuleEvolutionGateway(config,transport as unknown as AxiosInstance);expect(await g.groups('wa_one')).toEqual([{id:'120363412284116447@g.us',nome:'Grupo'}]);expect(transport.get).toHaveBeenCalledWith('/group/fetchAllGroups/wa_one',{params:{getParticipants:false}});
 });
 it('rejects partial or invalid group list',async()=>{
  const transport=http();transport.get.mockResolvedValue({data:[{id:'invalid'}]});await expect(new ModuleEvolutionGateway(config,transport as unknown as AxiosInstance).groups('one')).rejects.toThrow();
 });
 it('requires identity name and verified owner JID',async()=>{
  const transport=http();transport.get.mockResolvedValue({data:[{name:'different',ownerJid:'5537988031061@s.whatsapp.net',connectionStatus:'open'}]});await expect(new ModuleEvolutionGateway(config,transport as unknown as AxiosInstance).identity('one')).rejects.toThrow();
 });
 it('preserves strict receipt validation for individual contact',async()=>{
  const transport=http();const lookup={data:[{number:'5537988031061',exists:true,jid:'5537988031061@s.whatsapp.net'}]};
  transport.post.mockResolvedValueOnce(lookup).mockResolvedValueOnce({data:{key:{id:'receipt',remoteJid:'5537988031061@s.whatsapp.net',fromMe:true},status:'PENDING'}});
  const g=new ModuleEvolutionGateway(config,transport as unknown as AxiosInstance);expect(await g.send('wa_one','5537988031061@s.whatsapp.net','test')).toEqual({messageId:'receipt'});
  transport.post.mockResolvedValueOnce(lookup).mockResolvedValueOnce({data:{key:{id:'receipt',remoteJid:'different@s.whatsapp.net',fromMe:true},status:'PENDING'}});await expect(g.send('wa_one','5537988031061@s.whatsapp.net','test')).rejects.toMatchObject({kind:'uncertain'});
 });
 it('rejects storage path traversal before network',async()=>{
  const transport=http();const s=new PrivateModuleStorage(config,transport as unknown as AxiosInstance);
  await expect(s.remove({object_path:'../secret',instancia_id:inst.id} as never)).rejects.toThrow();expect(transport.delete).not.toHaveBeenCalled();
 });
});
