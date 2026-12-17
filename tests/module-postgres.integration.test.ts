import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {beforeAll,beforeEach,afterAll,it,expect,vi} from 'vitest';
import {Pool} from 'pg';
import {PostgresModuleRepository} from '../src/module/repository.js';
import {ModuleService} from '../src/module/service.js';
import {loadModuleConfig} from '../src/module/config.js';
import {createLogger} from '../src/utils/logger.js';
import type {ModuleGateway} from '../src/module/gateway.js';
const connectionString=process.env.TEST_DATABASE_URL;
if(!connectionString)throw new Error('TEST_DATABASE_URL local worker_test obrigatório.');
const url=new URL(connectionString);
if(!['127.0.0.1','localhost'].includes(url.hostname)||url.pathname!=='/worker_test'||url.username!=='worker_test')throw new Error('Somente fixture worker_test@localhost/worker_test; nunca produção.');
const admin=new Pool({connectionString,ssl:false});
const runtime=new Pool({connectionString,ssl:false,options:'-c role=whatsapp_runtime'});
const repo=new PostgresModuleRepository(runtime);
const app=randomUUID(),user=randomUUID(),instance=randomUUID(),worker=randomUUID();
beforeAll(async()=>{
 await admin.query('DROP SCHEMA IF EXISTS whatsapp CASCADE; DROP TABLE IF EXISTS public.usuario CASCADE; DROP TABLE IF EXISTS public.aplicativo CASCADE; CREATE TABLE public.aplicativo(id uuid PRIMARY KEY); CREATE TABLE public.usuario(id uuid PRIMARY KEY,aplicativo_id uuid NOT NULL REFERENCES public.aplicativo(id),ativo boolean NOT NULL DEFAULT true); ALTER TABLE public.usuario ENABLE ROW LEVEL SECURITY;');
 const migration=process.env.WHATSAPP_MIGRATION_TEST_FILE??resolve('../sistema-producao-olist/prisma/migrations/202612160100_whatsapp_module/migration.sql');
 await admin.query(readFileSync(migration,'utf8'));
 const cleanupMigration=process.env.WHATSAPP_CLEANUP_MIGRATION_TEST_FILE??resolve('../sistema-producao-olist/prisma/migrations/202612170020_whatsapp_media_cleanup/migration.sql');
 await admin.query(readFileSync(cleanupMigration,'utf8'));
});
beforeEach(async()=>{
 await admin.query('TRUNCATE public.aplicativo CASCADE; TRUNCATE whatsapp.media_cleanup');
 await admin.query('INSERT INTO public.aplicativo(id) VALUES($1)',[app]);
 await admin.query('INSERT INTO public.usuario(id,aplicativo_id,pode_gerenciar_whatsapp) VALUES($1,$2,true)',[user,app]);
 await admin.query("INSERT INTO whatsapp.instancia(id,aplicativo_id,usuario_id,nome,evolution_name,telefone,estado) VALUES($1,$2,$3,'Fixture','wa_fixture','5537988031061','CONNECTED')",[instance,app,user]);
 await admin.query('INSERT INTO whatsapp.coordenacao(instancia_id) VALUES($1)',[instance]);
});
afterAll(async()=>{await runtime.end();await admin.end();});
async function insert(){const id=randomUUID();await admin.query("INSERT INTO whatsapp.mensagem(id,instancia_id,aplicativo_id,usuario_id,namespace,origem,idempotency_key,payload_hash,tipo,destinatario,texto,geracao) VALUES($1,$2,$3,$4,'cliente','API',$5,'hash','text','5537988031061','texto',1)",[id,instance,app,user,randomUUID()]);return id;}
async function command(){const id=randomUUID();await admin.query("INSERT INTO whatsapp.comando(id,instancia_id,tipo,geracao,ator_id) VALUES($1,$2,'STATUS',1,$3)",[id,instance,user]);return id;}
it('legacy PostgreSQL app and user references provision and deliver under the restricted role',async()=>{
 const legacyApp='00000000-0000-0000-0000-000000000001';
 const legacyUser='00000000-0000-0000-0000-000000000002';
 const legacyInstance=randomUUID(),createId=randomUUID(),messageId=randomUUID();
 await admin.query('INSERT INTO public.aplicativo(id) VALUES($1)',[legacyApp]);
 await admin.query('INSERT INTO public.usuario(id,aplicativo_id,pode_gerenciar_whatsapp) VALUES($1,$2,true)',[legacyUser,legacyApp]);
 await admin.query("INSERT INTO whatsapp.instancia(id,aplicativo_id,usuario_id,nome,evolution_name,estado) VALUES($1,$2,$3,'Legacy','legacy-fixture','CREATING')",[legacyInstance,legacyApp,legacyUser]);
 await admin.query('INSERT INTO whatsapp.coordenacao(instancia_id) VALUES($1)',[legacyInstance]);
 await admin.query("INSERT INTO whatsapp.comando(id,instancia_id,tipo,geracao,ator_id) VALUES($1,$2,'CREATE',1,$3)",[createId,legacyInstance,legacyUser]);
 const gateway:ModuleGateway={identity:vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({phone:null,state:'DISCONNECTED'}),
  create:vi.fn(),connect:vi.fn(),disconnect:vi.fn(),remove:vi.fn(),groups:vi.fn(),send:vi.fn(async(_name:string,_to:string,_text:string,_image?:unknown,beforeSend?:()=>Promise<void>)=>{await beforeSend?.();return {messageId:'fixture-receipt'};})};
 const config=loadModuleConfig({NODE_ENV:'test',WHATSAPP_MODULE_ENABLED:'true',WHATSAPP_CUTOVER_ACK:'legacy-senders-stopped',WHATSAPP_DATABASE_URL:connectionString,
  WHATSAPP_QR_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('base64'),EVOLUTION_API_URL:'http://localhost:1',EVOLUTION_API_KEY:'fixture',WHATSAPP_STORAGE_URL:'http://localhost:1',WHATSAPP_STORAGE_SERVICE_KEY:'fixture'});
 const service=new ModuleService(repo,gateway,{download:vi.fn(),remove:vi.fn()},config,createLogger('silent'),async()=>{});
 const claimed=await repo.claimCommand(worker,180);expect(claimed?.id).toBe(createId);
 await service.processCommand(claimed!);
 expect(gateway.create).toHaveBeenCalledOnce();
 expect((await admin.query('SELECT estado,codigo FROM whatsapp.comando WHERE id=$1',[createId])).rows[0]).toEqual({estado:'CONCLUIDO',codigo:null});
 const legacy=await repo.instance(legacyInstance);expect(legacy?.aplicativo_id).toBe(legacyApp);expect(legacy?.usuario_id).toBe(legacyUser);
 expect(await repo.updateIdentity(legacy!,'5511999999999','CONNECTED')).toBe(true);
 vi.mocked(gateway.identity).mockResolvedValue({phone:'5511999999999',state:'CONNECTED'});
 await admin.query("INSERT INTO whatsapp.mensagem(id,instancia_id,aplicativo_id,usuario_id,namespace,origem,idempotency_key,payload_hash,tipo,destinatario,texto) VALUES($1,$2,$3,$4,'cliente','API','legacy-event','fixture','text','5537988031061','Fixture')",[messageId,legacyInstance,legacyApp,legacyUser]);
 const message=await repo.claimMessage(worker,180);expect(message?.id).toBe(messageId);
 await service.processMessage(message!);expect(gateway.send).toHaveBeenCalledOnce();
 expect((await admin.query('SELECT estado FROM whatsapp.mensagem WHERE id=$1',[messageId])).rows[0].estado).toBe('ACEITO_EVOLUTION');
});
it('restricted runtime role can claim permitted message under real RLS',async()=>{
 await insert();const m=await repo.claimMessage(worker,180);expect(m?.instancia_id).toBe(instance);expect(await repo.markSending(m!)).toBe(true);expect(await repo.finish(m!,'ACEITO_EVOLUTION',null,'fixture-receipt')).toBe(true);
 const r=await admin.query('SELECT fase,recibo FROM whatsapp.tentativa');expect(r.rows).toEqual([{fase:'ACEITO_EVOLUTION',recibo:'fixture-receipt'}]);
});
it('two replicas reserve one message per number',async()=>{
 await insert();await insert();const [a,b]=await Promise.all([repo.claimMessage(worker,180),repo.claimMessage(randomUUID(),180)]);expect([a,b].filter(Boolean)).toHaveLength(1);
});
it('control command blocks sender and stale control lease is not stolen',async()=>{
 await command();const c=await repo.claimCommand(worker,180);expect(c).not.toBeNull();await insert();expect(await repo.claimMessage(worker,180)).toBeNull();
 await admin.query("UPDATE whatsapp.comando SET lease_until=now()-interval '1 hour'; UPDATE whatsapp.coordenacao SET lease_until=now()-interval '1 hour'");expect(await repo.claimMessage(worker,180)).toBeNull();expect(await repo.claimCommand(randomUUID(),180)).toBeNull();
});
it('sending blocks control operations and expired lease never authorizes another POST',async()=>{
 await insert();const m=await repo.claimMessage(worker,180);expect(await repo.markSending(m!)).toBe(true);await command();expect(await repo.claimCommand(worker,180)).toBeNull();
 await admin.query("UPDATE whatsapp.mensagem SET lease_until=now()-interval '1 hour'; UPDATE whatsapp.coordenacao SET lease_until=now()-interval '1 hour'");
 expect(await repo.markSending(m!)).toBe(false);expect(await repo.finish(m!,'FALHA','stale',null)).toBe(false);expect(await repo.claimCommand(worker,180)).toBeNull();expect(await repo.claimMessage(worker,180)).toBeNull();
});
it('generation change and owner deactivation prevent final POST marking',async()=>{
 await insert();const m=await repo.claimMessage(worker,180);await admin.query('UPDATE whatsapp.instancia SET geracao=2');expect(await repo.markSending(m!)).toBe(false);
 await admin.query('UPDATE whatsapp.instancia SET geracao=1');await admin.query('UPDATE public.usuario SET ativo=false');expect(await repo.markSending(m!)).toBe(false);
});
it('content expiring after claim is denied immediately before POST',async()=>{
 await insert();const m=await repo.claimMessage(worker,180);await admin.query("UPDATE whatsapp.mensagem SET content_expires_at=now()-interval '1 second'");expect(await repo.markSending(m!)).toBe(false);
});
it('expired pending content is terminal without lease or attempt',async()=>{
 const id=await insert();await admin.query("UPDATE whatsapp.mensagem SET content_expires_at=now()-interval '1 hour'");expect(await repo.claimMessage(worker,180)).toBeNull();const r=await admin.query('SELECT estado,codigo FROM whatsapp.mensagem WHERE id=$1',[id]);expect(r.rows[0]).toEqual({estado:'FALHA',codigo:'CONTENT_EXPIRED'});
});
it('stale worker cannot finalize another lease',async()=>{
 await insert();const m=await repo.claimMessage(worker,180);expect(await repo.finish({...m!,lease_token:randomUUID()},'ACEITO_EVOLUTION',null,'wrong')).toBe(false);expect(await repo.finish(m!,'FALHA','known',null)).toBe(true);
});
it('group snapshot cannot publish across a pairing generation',async()=>{
 await command();const c=await repo.claimCommand(worker,180);await admin.query('UPDATE whatsapp.instancia SET geracao=2');expect(await repo.publishGroups(c!,[{id:'12345@g.us',nome:'Private'}])).toBe(false);expect((await admin.query('SELECT id FROM whatsapp.grupo_cache')).rowCount).toBe(0);
});
it('empty group snapshot is still an atomic successful refresh',async()=>{
 await command();const c=await repo.claimCommand(worker,180);expect(await repo.publishGroups(c!,[])).toBe(true);const r=await admin.query('SELECT snapshot_id,grupos_fetched_at FROM whatsapp.instancia');expect(r.rows[0].snapshot_id).not.toBeNull();expect(r.rows[0].grupos_fetched_at).not.toBeNull();
});
it('changed phone disables sender and invalidates private snapshots',async()=>{
 const i=await repo.instance(instance);expect(await repo.updateIdentity(i!,'5511999999999','CONNECTED')).toBe(false);const r=await admin.query('SELECT habilitada,geracao,estado FROM whatsapp.instancia');expect(r.rows[0]).toMatchObject({habilitada:false,geracao:'2',estado:'DISCONNECTED'});
});
it('retention clears expired QR and message content without clearing coordination containment',async()=>{
 const id=await insert();const m=await repo.claimMessage(worker,180);await repo.markSending(m!);
 await admin.query("UPDATE whatsapp.mensagem SET lease_until=now()-interval '1 hour',content_expires_at=now()-interval '1 hour',metadata_expires_at=now()-interval '1 hour'");
 await repo.maintenance();expect((await admin.query('SELECT id FROM whatsapp.mensagem WHERE id=$1',[id])).rowCount).toBe(0);const r=await admin.query('SELECT active_message_id,lease_token FROM whatsapp.coordenacao');expect(r.rows[0].active_message_id).toBeNull();expect(r.rows[0].lease_token).not.toBeNull();expect(await repo.claimMessage(worker,180)).toBeNull();
});

it('command actor permission is revalidated before effect and revoked actor cannot be claimed',async()=>{
 await command();await admin.query('UPDATE public.usuario SET pode_gerenciar_whatsapp=false');expect(await repo.claimCommand(worker,180)).toBeNull();
 await admin.query('UPDATE public.usuario SET pode_gerenciar_whatsapp=true');const c=await repo.claimCommand(worker,180);expect(await repo.ownsCommand(c!)).toBe(true);
 await admin.query('UPDATE public.usuario SET pode_gerenciar_whatsapp=false');expect(await repo.ownsCommand(c!)).toBe(false);
});
it('expired command lease is visible as uncertain and retains coordination',async()=>{
 await command();const c=await repo.claimCommand(worker,180);await admin.query("UPDATE whatsapp.comando SET lease_until=now()-interval '1 hour'; UPDATE whatsapp.coordenacao SET lease_until=now()-interval '1 hour'");
 await repo.maintenance();const r=await admin.query('SELECT estado FROM whatsapp.comando WHERE id=$1',[c!.id]);expect(r.rows[0].estado).toBe('INCERTO');expect(await repo.claimCommand(worker,180)).toBeNull();expect(await repo.ownsCommand(c!)).toBe(false);
});

it('maintenance terminalizes100 expired pending intents atomically without touching active processing',async()=>{
 await insert();const active=await repo.claimMessage(worker,180);expect(await repo.markSending(active!)).toBe(true);
 await admin.query("UPDATE whatsapp.mensagem SET content_expires_at=now()-interval '1 hour' WHERE id=$1",[active!.id]);
 const before=(await admin.query('SELECT active_message_id,lease_token,lease_until FROM whatsapp.coordenacao')).rows[0];
 await admin.query(`INSERT INTO whatsapp.mensagem(instancia_id,aplicativo_id,usuario_id,namespace,origem,idempotency_key,payload_hash,tipo,destinatario,texto,geracao,content_expires_at)
 SELECT $1,$2,$3,'cliente','API','expired-batch-'||g,'fixture','text','5537988031061','expired content',1,clock_timestamp()-interval '1 day' FROM generate_series(1,120) g`,[instance,app,user]);
 await repo.maintenance();
 const states=(await admin.query("SELECT estado,count(*)::integer AS n FROM whatsapp.mensagem GROUP BY estado ORDER BY estado")).rows;
 expect(states).toEqual([{estado:'FALHA',n:100},{estado:'PENDENTE',n:20},{estado:'PROCESSANDO',n:1}]);
 expect((await admin.query("SELECT id FROM whatsapp.mensagem WHERE estado='FALHA' AND (codigo<>'CONTENT_EXPIRED' OR versao<>2 OR send_started_at IS NOT NULL OR lease_token IS NOT NULL)")).rowCount).toBe(0);
 expect((await admin.query("SELECT id FROM whatsapp.mensagem WHERE estado='PENDENTE' AND texto IS NULL")).rowCount).toBe(0);
 expect((await admin.query("SELECT id FROM whatsapp.mensagem WHERE id=$1 AND estado='PROCESSANDO' AND texto='texto'",[active!.id])).rowCount).toBe(1);
 expect((await admin.query('SELECT active_message_id,lease_token,lease_until FROM whatsapp.coordenacao')).rows[0]).toEqual(before);
 expect((await admin.query('SELECT lease_token FROM whatsapp.tentativa')).rowCount).toBe(1);
});
