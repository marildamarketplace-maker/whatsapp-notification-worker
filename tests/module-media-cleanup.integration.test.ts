import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {beforeAll,beforeEach,afterAll,describe,it,expect} from 'vitest';
import {Pool} from 'pg';
import {PostgresModuleRepository} from '../src/module/repository.js';
import {ModuleService} from '../src/module/service.js';
import {loadModuleConfig} from '../src/module/config.js';
import {createLogger} from '../src/utils/logger.js';
import type {ModuleGateway} from '../src/module/gateway.js';
import type {ModuleStorage} from '../src/module/storage.js';
import type {CleanupObject} from '../src/module/contracts.js';

const tools=process.env.WHATSAPP_TEST_EMBEDDED_PACKAGE;
describe.skipIf(!tools)('PostgreSQL/Storage fake: tombstone de mídia tardia',()=>{
 let directory:string,postgres:{initialise():Promise<void>;start():Promise<void>;stop():Promise<void>};let owner:Pool,runtime:Pool,writer:Pool,repo:PostgresModuleRepository,service:ModuleService;
 const app=randomUUID(),user=randomUUID(),instance=randomUUID();const objects=new Set<string>();let removals=0,failRemove=false;
 const storage:ModuleStorage={download:async()=>{throw new Error('UNEXPECTED_DOWNLOAD');},remove:async object=>{removals++;if(failRemove)throw new Error('SYNTHETIC_STORAGE_UNAVAILABLE');objects.delete('whatsapp-private:'+object.object_path);await writer.query('DELETE FROM storage.objects WHERE bucket_id=$1 AND name=$2',['whatsapp-private',object.object_path]);}};
 const gateway:ModuleGateway={identity:async()=>null,create:async()=>{throw new Error('UNEXPECTED_EVOLUTION');},connect:async()=>null,disconnect:async()=>{},remove:async()=>{},groups:async()=>[],send:async()=>{throw new Error('UNEXPECTED_SEND');}};
 beforeAll(async()=>{
  expect(process.env.NODE_ENV).toBe('test');const load=createRequire(join(tools!,'package.json'));const Embedded=load(join(tools!,'dist/index.js')).default;directory=await mkdtemp(join(tmpdir(),'whatsapp-gc-'));postgres=new Embedded({databaseDir:join(directory,'data'),port:55448,user:'postgres',password:'fixture-only',persistent:false,createPostgresUser:false,autoRehydrateSymlinks:true,postgresFlags:['-h','127.0.0.1'],onLog:()=>{},onError:()=>{}});await postgres.initialise();await postgres.start();
  const local='postgresql://postgres:fixture-only@127.0.0.1:55448/postgres';owner=new Pool({connectionString:local});
  await owner.query('CREATE TABLE public.aplicativo(id uuid PRIMARY KEY);CREATE TABLE public.usuario(id uuid PRIMARY KEY,aplicativo_id uuid NOT NULL REFERENCES public.aplicativo(id),ativo boolean NOT NULL DEFAULT true);ALTER TABLE public.usuario ENABLE ROW LEVEL SECURITY;CREATE SCHEMA storage;CREATE TABLE storage.objects(bucket_id text NOT NULL,name text NOT NULL,PRIMARY KEY(bucket_id,name));');
  const migrations=resolve('../sistema-producao-olist/prisma/migrations');await owner.query(await readFile(join(migrations,'202612160100_whatsapp_module/migration.sql'),'utf8'));await owner.query(await readFile(join(migrations,'202612170020_whatsapp_media_cleanup/migration.sql'),'utf8'));
  runtime=new Pool({connectionString:local,options:'-c role=whatsapp_runtime'});repo=new PostgresModuleRepository(runtime);
  await owner.query("CREATE ROLE storage_writer_fixture LOGIN PASSWORD 'fixture-storage' INHERIT;GRANT USAGE ON SCHEMA storage TO storage_writer_fixture;GRANT SELECT(bucket_id,name),INSERT,UPDATE,DELETE ON storage.objects TO storage_writer_fixture");writer=new Pool({connectionString:'postgresql://storage_writer_fixture:fixture-storage@127.0.0.1:55448/postgres'});
  const config=loadModuleConfig({NODE_ENV:'test',WHATSAPP_MODULE_ENABLED:'true',WHATSAPP_CUTOVER_ACK:'legacy-senders-stopped',WHATSAPP_DATABASE_URL:local,WHATSAPP_QR_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('base64'),EVOLUTION_API_URL:'http://127.0.0.1:8080',EVOLUTION_API_KEY:'fixture',WHATSAPP_STORAGE_URL:'http://127.0.0.1:8000',WHATSAPP_STORAGE_SERVICE_KEY:'fixture'});service=new ModuleService(repo,gateway,storage,config,createLogger('silent'),async()=>{});
 });
 beforeEach(async()=>{await owner.query('TRUNCATE public.aplicativo CASCADE;TRUNCATE whatsapp.media_cleanup;TRUNCATE storage.objects');objects.clear();removals=0;failRemove=false;await owner.query('INSERT INTO public.aplicativo VALUES($1)',[app]);await owner.query('INSERT INTO public.usuario(id,aplicativo_id) VALUES($1,$2)',[user,app]);await owner.query("INSERT INTO whatsapp.instancia(id,aplicativo_id,usuario_id,nome,evolution_name,estado) VALUES($1,$2,$3,'Fixture','gc-fixture','CONNECTED')",[instance,app,user]);await owner.query('INSERT INTO whatsapp.coordenacao(instancia_id) VALUES($1)',[instance]);});
 afterAll(async()=>{await writer?.end();await runtime?.end();await owner?.end();await postgres?.stop();if(directory)await rm(directory,{recursive:true,force:true});});
 async function seed(){const id=randomUUID(),path=instance+'/'+id+'/image.jpg';await owner.query("INSERT INTO whatsapp.media(id,instancia_id,aplicativo_id,usuario_id,object_path,mimetype,bytes,sha256,expires_at) VALUES($1,$2,$3,$4,$5,'image/jpeg',6,$6,clock_timestamp()-interval '1 second')",[id,instance,app,user,path,'a'.repeat(64)]);return{id,path};}
 async function put(path:string,bucket='whatsapp-private'){objects.add(bucket+':'+path);try{await writer.query('INSERT INTO storage.objects(bucket_id,name) VALUES($1,$2) ON CONFLICT(bucket_id,name) DO UPDATE SET name=EXCLUDED.name',[bucket,path]);}catch(error){objects.delete(bucket+':'+path);throw error;}}
 async function claimed():Promise<CleanupObject>{const item=await repo.expiredMedia();expect(item).not.toBeNull();return item!;}
 it('token antigo/PUT em voo após DELETED volta à fila e não vira órfão',async()=>{
  const m=await seed();await service.maintenance();expect(removals).toBe(1);expect((await owner.query('SELECT estado FROM whatsapp.media WHERE id=$1',[m.id])).rows[0].estado).toBe('DELETED');expect(await repo.expiredMedia()).toBeNull();
  await put(m.path);expect(objects.has('whatsapp-private:'+m.path)).toBe(true);await service.maintenance();expect(objects.has('whatsapp-private:'+m.path)).toBe(false);expect(removals).toBe(2);expect(await repo.expiredMedia()).toBeNull();
  await service.maintenance();expect(removals).toBe(2);
 });
 it('evento entre confirmação de ausência e finish impede limpar revisão nova',async()=>{
  const m=await seed(),old=await claimed();await storage.remove(old);await put(m.path);expect(await repo.finishCleanup(old)).toBe(false);const newer=await claimed();expect(newer.revision).not.toBe(old.revision);await storage.remove(newer);expect(await repo.finishCleanup(newer)).toBe(true);expect(objects.size).toBe(0);
 });
 it('tombstone mínimo sobrevive à remoção da mídia e nunca libera o nome para reuso',async()=>{
  const m=await seed();await service.maintenance();await owner.query('DELETE FROM whatsapp.media WHERE id=$1',[m.id]);await put(m.path);await service.maintenance();expect(objects.size).toBe(0);expect((await owner.query('SELECT id FROM whatsapp.media WHERE id=$1',[m.id])).rowCount).toBe(0);expect((await owner.query('SELECT id FROM whatsapp.media_cleanup WHERE id=$1',[m.id])).rowCount).toBe(1);
  await expect(owner.query("INSERT INTO whatsapp.media(instancia_id,aplicativo_id,usuario_id,object_path,mimetype,bytes,sha256) VALUES($1,$2,$3,$4,'image/jpeg',6,$5)",[instance,app,user,m.path,'a'.repeat(64)])).rejects.toThrow(/duplicate key/);
 });
 it('não coleta outro bucket nem caminhos sem registro de propriedade',async()=>{
  const m=await seed();await service.maintenance();const unknown=instance+'/'+randomUUID()+'/image.jpg';await put(unknown);await put(m.path,'outro-bucket');await service.maintenance();expect(objects.has('whatsapp-private:'+unknown)).toBe(true);expect(objects.has('outro-bucket:'+m.path)).toBe(true);expect(removals).toBe(1);expect(await repo.expiredMedia()).toBeNull();
 });
 it('duas réplicas e lease obsoleta não finalizam a reserva atual',async()=>{
  await seed();const [a,b]=await Promise.all([repo.expiredMedia(),repo.expiredMedia()]);expect([a,b].filter(Boolean)).toHaveLength(1);const old=(a??b)!;await owner.query("UPDATE whatsapp.media_cleanup SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[old.id]);const newer=await claimed();expect(newer.lease_token).not.toBe(old.lease_token);expect(await repo.finishCleanup(old)).toBe(false);await repo.retryCleanup(old);expect((await owner.query('SELECT lease_token FROM whatsapp.media_cleanup WHERE id=$1',[old.id])).rows[0].lease_token).toBe(newer.lease_token);await storage.remove(newer);expect(await repo.finishCleanup(newer)).toBe(true);
 });
 it('falha Storage usa backoff sem varrer novamente antes do prazo',async()=>{
  const m=await seed();failRemove=true;await service.maintenance();const row=(await owner.query('SELECT pendente,lease_token,next_attempt_at>clock_timestamp() AS delayed,codigo FROM whatsapp.media_cleanup WHERE id=$1',[m.id])).rows[0];expect(row).toMatchObject({pendente:true,lease_token:null,delayed:true,codigo:'STORAGE_CLEANUP_FAILED'});await service.maintenance();expect(removals).toBe(1);failRemove=false;await owner.query("UPDATE whatsapp.media_cleanup SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE id=$1",[m.id]);await service.maintenance();expect(removals).toBe(2);expect(await repo.expiredMedia()).toBeNull();
 });
 it('role runtime não pode trocar caminho nem apagar os registros de propriedade',async()=>{
  await seed();await expect(runtime.query("UPDATE whatsapp.media_cleanup SET object_path='unowned'")).rejects.toThrow(/permission denied/);await expect(runtime.query('DELETE FROM whatsapp.media_cleanup')).rejects.toThrow(/permission denied/);await expect(writer.query('SELECT * FROM whatsapp.media_cleanup')).rejects.toThrow(/permission denied/);
 });
});
