import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { commandSchema, instanceSchema, mediaSchema, messageSchema, type CleanupObject, type Command, type FinalState, type Group, type Instance, type Media, type Message, type RuntimeRepository } from './contracts.js';
export class PostgresModuleRepository implements RuntimeRepository {
  constructor(private readonly pool:Pool){}
  private async transaction<T>(fn:(db:PoolClient)=>Promise<T>):Promise<T>{
    const db=await this.pool.connect();
    try {await db.query('BEGIN'); const value=await fn(db);await db.query('COMMIT');return value;}
    catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;} finally{db.release();}
  }
  async claimMessage(worker:string,lease:number):Promise<Message|null>{
    const r=await this.pool.query('SELECT * FROM whatsapp.claim_message($1::uuid,$2::integer)',[worker,lease]);
    return r.rows[0]?messageSchema.parse(r.rows[0]):null;
  }
  async instance(id:string):Promise<Instance|null>{
    const r=await this.pool.query('SELECT id,aplicativo_id,usuario_id,evolution_name,telefone,estado,geracao,habilitada FROM whatsapp.instancia i WHERE i.id=$1::uuid AND EXISTS(SELECT 1 FROM public.usuario u WHERE u.id=i.usuario_id AND u.aplicativo_id=i.aplicativo_id AND u.ativo)',[id]);
    return r.rows[0]?instanceSchema.parse(r.rows[0]):null;
  }
  async markSending(item:Message):Promise<boolean>{
    const r=await this.pool.query<{ok:boolean}>('SELECT whatsapp.mark_sending($1::uuid,$2::uuid) AS ok',[item.id,item.lease_token]);return r.rows[0]?.ok===true;
  }
  async finish(item:Message,state:FinalState,code:string|null,receipt:string|null):Promise<boolean>{
    const r=await this.pool.query<{ok:boolean}>('SELECT whatsapp.finish_message($1::uuid,$2::uuid,$3::text,$4::text,$5::text) AS ok',[item.id,item.lease_token,state,code,receipt]);return r.rows[0]?.ok===true;
  }
  async claimCommand(worker:string,lease:number):Promise<Command|null>{
    return this.transaction(async db=>{
      const co=await db.query<{instancia_id:string}>(`SELECT co.instancia_id FROM whatsapp.coordenacao co
        WHERE co.active_message_id IS NULL AND co.lease_token IS NULL
        AND EXISTS(SELECT 1 FROM whatsapp.comando c JOIN whatsapp.instancia i ON i.id=c.instancia_id WHERE c.instancia_id=co.instancia_id AND c.geracao=i.geracao AND c.estado='PENDENTE' AND (c.tipo='VALIDATE_MEDIA' OR EXISTS(SELECT 1 FROM public.usuario a WHERE a.id=c.ator_id AND a.aplicativo_id=i.aplicativo_id AND a.ativo AND (a.pode_gerenciar_whatsapp OR a.pode_administrar_whatsapp))) AND EXISTS(SELECT 1 FROM public.usuario u WHERE u.id=i.usuario_id AND u.aplicativo_id=i.aplicativo_id AND u.ativo))
        ORDER BY co.next_send_at,co.instancia_id FOR UPDATE OF co SKIP LOCKED LIMIT 1`);
      const instance=co.rows[0]?.instancia_id;if(!instance)return null;
      const q=await db.query(`SELECT c.* FROM whatsapp.comando c JOIN whatsapp.instancia i ON i.id=c.instancia_id
        WHERE c.instancia_id=$1::uuid AND c.geracao=i.geracao AND c.estado='PENDENTE' AND (c.tipo='VALIDATE_MEDIA' OR EXISTS(SELECT 1 FROM public.usuario a WHERE a.id=c.ator_id AND a.aplicativo_id=i.aplicativo_id AND a.ativo AND (a.pode_gerenciar_whatsapp OR a.pode_administrar_whatsapp))) AND EXISTS(SELECT 1 FROM public.usuario u WHERE u.id=i.usuario_id AND u.aplicativo_id=i.aplicativo_id AND u.ativo)
        ORDER BY c.created_at,c.id FOR UPDATE OF c SKIP LOCKED LIMIT 1`,[instance]);
      if(!q.rows[0])return null;
      const id=q.rows[0].id as unknown;
      const token=randomUUID();
      const claimed=await db.query(`UPDATE whatsapp.comando SET estado='PROCESSANDO',worker_id=$2::uuid,lease_token=$3::uuid,lease_until=clock_timestamp()+make_interval(secs=>$4),updated_at=clock_timestamp() WHERE id=$1::uuid RETURNING *`,[id,worker,token,lease]);
      await db.query('UPDATE whatsapp.coordenacao SET worker_id=$2::uuid,lease_token=$3::uuid,lease_until=clock_timestamp()+make_interval(secs=>$4) WHERE instancia_id=$1::uuid',[instance,worker,token,lease]);
      return commandSchema.parse(claimed.rows[0]);
    });
  }
  async ownsCommand(c:Command):Promise<boolean>{
    const r=await this.pool.query(`SELECT c.id FROM whatsapp.comando c JOIN whatsapp.instancia i ON i.id=c.instancia_id
      JOIN whatsapp.coordenacao co ON co.instancia_id=i.id JOIN public.usuario u ON u.id=i.usuario_id AND u.aplicativo_id=i.aplicativo_id
      WHERE c.id=$1::uuid AND c.lease_token=$2::uuid AND c.estado='PROCESSANDO' AND c.lease_until>clock_timestamp()
      AND co.lease_token=c.lease_token AND co.lease_until>clock_timestamp() AND co.active_message_id IS NULL AND i.geracao=c.geracao AND u.ativo AND (c.tipo='VALIDATE_MEDIA' OR EXISTS(SELECT 1 FROM public.usuario a WHERE a.id=c.ator_id AND a.aplicativo_id=i.aplicativo_id AND a.ativo AND (a.pode_gerenciar_whatsapp OR a.pode_administrar_whatsapp)))`,[c.id,c.lease_token]);
    return r.rowCount===1;
  }
  async finishCommand(item:Command,state:'CONCLUIDO'|'FALHA'|'INCERTO',code:string|null,result:Record<string,unknown>={}):Promise<boolean>{
    return this.transaction(async db=>{
      await db.query('SELECT instancia_id FROM whatsapp.coordenacao WHERE instancia_id=$1::uuid FOR UPDATE',[item.instancia_id]);
      const r=await db.query(`UPDATE whatsapp.comando SET estado=$3,codigo=$4,resultado=$5::jsonb,expires_at=CASE WHEN $5::jsonb ? 'expiresAt' THEN ($5::jsonb->>'expiresAt')::timestamptz ELSE expires_at END,updated_at=clock_timestamp()
        WHERE id=$1::uuid AND lease_token=$2::uuid AND estado='PROCESSANDO' AND lease_until>clock_timestamp() AND geracao=(SELECT geracao FROM whatsapp.instancia WHERE id=$6::uuid) RETURNING id`,[item.id,item.lease_token,state,code,JSON.stringify(result),item.instancia_id]);
      if(!r.rowCount)return false;
      await db.query('UPDATE whatsapp.coordenacao SET worker_id=NULL,lease_token=NULL,lease_until=NULL WHERE instancia_id=$1::uuid AND lease_token=$2::uuid AND active_message_id IS NULL',[item.instancia_id,item.lease_token]);
      return true;
    });
  }
  async updateIdentity(i:Instance,phone:string|null,state:Instance['estado']):Promise<boolean>{
    return this.transaction(async db=>{
      const row=await db.query('SELECT telefone,geracao FROM whatsapp.instancia i WHERE i.id=$1::uuid AND EXISTS(SELECT 1 FROM public.usuario u WHERE u.id=i.usuario_id AND u.aplicativo_id=i.aplicativo_id AND u.ativo) FOR UPDATE',[i.id]);
      if(!row.rows[0]||String(row.rows[0].geracao)!==i.geracao)return false;
      if(phone&&i.telefone&&phone!==i.telefone){
        await db.query("UPDATE whatsapp.instancia SET habilitada=false,estado='DISCONNECTED',geracao=geracao+1,snapshot_id=NULL,grupos_fetched_at=NULL WHERE id=$1::uuid",[i.id]);
        await db.query('DELETE FROM whatsapp.grupo_cache WHERE instancia_id=$1::uuid',[i.id]);
        await db.query("UPDATE whatsapp.comando SET resultado=NULL WHERE instancia_id=$1::uuid AND tipo='CONNECT'",[i.id]);
        return false;
      }
      await db.query('UPDATE whatsapp.instancia SET telefone=COALESCE($2,telefone),estado=$3 WHERE id=$1::uuid',[i.id,phone,state]);
      if(state==='CONNECTED')await db.query("UPDATE whatsapp.comando SET resultado=NULL WHERE instancia_id=$1::uuid AND tipo='CONNECT'",[i.id]);
      return true;
    });
  }
  async publishGroups(c:Command,groups:Group[]):Promise<boolean>{
    return this.transaction(async db=>{
      const check=await db.query(`SELECT i.id FROM whatsapp.instancia i JOIN whatsapp.comando c ON c.instancia_id=i.id
        WHERE c.id=$1::uuid AND c.lease_token=$2::uuid AND c.estado='PROCESSANDO' AND c.lease_until>clock_timestamp()
        AND i.geracao=$3::bigint AND i.estado='CONNECTED' AND i.habilitada FOR UPDATE OF i,c`,[c.id,c.lease_token,c.geracao]);
      if(!check.rowCount)return false;
      const snapshot=randomUUID();
      await db.query(`INSERT INTO whatsapp.grupo_cache(instancia_id,geracao,snapshot_id,id,nome)
        SELECT $1::uuid,$2::bigint,$3::uuid,g.id,g.nome FROM jsonb_to_recordset($4::jsonb) g(id text,nome text)`,[c.instancia_id,c.geracao,snapshot,JSON.stringify(groups)]);
      await db.query('UPDATE whatsapp.instancia SET snapshot_id=$2::uuid,grupos_fetched_at=clock_timestamp() WHERE id=$1::uuid',[c.instancia_id,snapshot]);
      return true;
    });
  }
  async media(id:string,instance:string):Promise<Media|null>{
    const r=await this.pool.query('SELECT id,instancia_id,object_path,mimetype,bytes,sha256,estado,expires_at FROM whatsapp.media WHERE id=$1::uuid AND instancia_id=$2::uuid',[id,instance]);
    return r.rows[0]?mediaSchema.parse(r.rows[0]):null;
  }
  async mediaState(m:Media,state:'READY'|'REJECTED'|'DELETED'):Promise<void>{
    await this.pool.query("UPDATE whatsapp.media SET estado=$2 WHERE id=$1::uuid AND estado=ANY($3::text[])",[m.id,state,state==='DELETED'?['DELETING']:['UPLOADING']]);
  }
  async expiredMedia():Promise<CleanupObject|null>{
    const r=await this.pool.query(`WITH due AS(
      SELECT c.id FROM whatsapp.media_cleanup c WHERE c.pendente AND c.expires_at<=clock_timestamp()
      AND c.next_attempt_at<=clock_timestamp() AND (c.lease_until IS NULL OR c.lease_until<=clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM whatsapp.mensagem m WHERE m.media_id=c.id AND m.estado='PROCESSANDO' AND m.lease_until>clock_timestamp())
      ORDER BY c.next_attempt_at,c.id FOR UPDATE OF c SKIP LOCKED LIMIT 1)
      UPDATE whatsapp.media_cleanup c SET lease_token=gen_random_uuid(),lease_until=clock_timestamp()+interval '2 minutes',attempts=attempts+1
      FROM due d WHERE c.id=d.id RETURNING c.id,c.instancia_id,c.object_path,c.revision,c.lease_token`);
    return r.rows[0]?z.object({id:z.uuid(),instancia_id:z.uuid(),object_path:z.string(),revision:z.coerce.string(),lease_token:z.uuid()}).parse(r.rows[0]):null;
  }
  async finishCleanup(item:CleanupObject):Promise<boolean>{
    return this.transaction(async db=>{
      // Mesmo lock order da alteração de expiração: mídia antes do tombstone.
      await db.query('SELECT id FROM whatsapp.media WHERE id=$1::uuid FOR UPDATE',[item.id]);
      const r=await db.query(`UPDATE whatsapp.media_cleanup SET pendente=false,lease_token=NULL,lease_until=NULL,codigo=NULL
        WHERE id=$1::uuid AND revision=$2::bigint AND lease_token=$3::uuid AND lease_until>clock_timestamp() RETURNING id`,[item.id,item.revision,item.lease_token]);
      if(!r.rowCount){
        await db.query('UPDATE whatsapp.media_cleanup SET lease_token=NULL,lease_until=NULL WHERE id=$1::uuid AND lease_token=$2::uuid',[item.id,item.lease_token]);
        return false;
      }
      await db.query("UPDATE whatsapp.media SET estado='DELETED' WHERE id=$1::uuid AND expires_at<=clock_timestamp()",[item.id]);
      return true;
    });
  }
  async retryCleanup(item:CleanupObject):Promise<void>{
    await this.pool.query(`UPDATE whatsapp.media_cleanup SET lease_token=NULL,lease_until=NULL,codigo='STORAGE_CLEANUP_FAILED',
      next_attempt_at=clock_timestamp()+make_interval(secs=>least(3600,30*power(2,least(attempts,7))::integer))
      WHERE id=$1::uuid AND lease_token=$2::uuid`,[item.id,item.lease_token]);
  }
  async maintenance():Promise<void>{
    // Terminalize in a bounded atomic batch before removing content or counting queue quota.
    await this.pool.query(`WITH expired AS(
      SELECT m.id FROM whatsapp.mensagem m WHERE m.estado='PENDENTE' AND m.content_expires_at<=clock_timestamp()
      AND m.send_started_at IS NULL AND m.lease_token IS NULL
      AND NOT EXISTS(SELECT 1 FROM whatsapp.coordenacao co WHERE co.active_message_id=m.id)
      ORDER BY m.content_expires_at,m.id FOR UPDATE OF m SKIP LOCKED LIMIT 100)
      UPDATE whatsapp.mensagem m SET estado='FALHA',codigo='CONTENT_EXPIRED',versao=versao+1,result_sequence=nextval('whatsapp.mensagem_result_sequence_seq')
      FROM expired e WHERE m.id=e.id AND m.estado='PENDENTE' AND m.send_started_at IS NULL AND m.lease_token IS NULL`);
    // Expired leases retain their coordination token: SQL leases cannot fence an old external sender.
    await this.pool.query(`WITH expired AS(SELECT id FROM whatsapp.mensagem WHERE estado='PROCESSANDO' AND lease_until<=clock_timestamp() ORDER BY lease_until LIMIT 100 FOR UPDATE SKIP LOCKED)
      UPDATE whatsapp.mensagem SET estado='INCERTO',codigo='LEASE_EXPIRED_RECONCILIATION_REQUIRED',versao=versao+1,result_sequence=nextval('whatsapp.mensagem_result_sequence_seq') WHERE id IN(SELECT id FROM expired)`);
    await this.pool.query(`UPDATE whatsapp.tentativa SET fase='INCERTO',codigo='LEASE_EXPIRED_RECONCILIATION_REQUIRED',updated_at=clock_timestamp() WHERE mensagem_id IN(SELECT id FROM whatsapp.mensagem WHERE codigo='LEASE_EXPIRED_RECONCILIATION_REQUIRED') AND fase IN('RESERVADA','SENDING')`);
    await this.pool.query(`UPDATE whatsapp.comando SET estado='INCERTO',codigo='CONTROL_LEASE_EXPIRED',updated_at=clock_timestamp() WHERE id IN(SELECT id FROM whatsapp.comando WHERE estado='PROCESSANDO' AND lease_until<=clock_timestamp() LIMIT 100)`);
    await this.pool.query(`UPDATE whatsapp.comando SET estado='FALHA',codigo='CONTROL_AUTHORIZATION_OR_GENERATION_CHANGED',updated_at=clock_timestamp() WHERE id IN(
      SELECT c.id FROM whatsapp.comando c JOIN whatsapp.instancia i ON i.id=c.instancia_id WHERE c.estado='PENDENTE' AND (
      c.geracao<>i.geracao OR NOT EXISTS(SELECT 1 FROM public.usuario u WHERE u.id=i.usuario_id AND u.aplicativo_id=i.aplicativo_id AND u.ativo)
      OR (c.tipo<>'VALIDATE_MEDIA' AND NOT EXISTS(SELECT 1 FROM public.usuario a WHERE a.id=c.ator_id AND a.aplicativo_id=i.aplicativo_id AND a.ativo AND (a.pode_gerenciar_whatsapp OR a.pode_administrar_whatsapp)))) ORDER BY c.created_at LIMIT 100)`);
    await this.pool.query(`UPDATE whatsapp.comando SET resultado=NULL WHERE id IN(SELECT id FROM whatsapp.comando WHERE expires_at<=clock_timestamp() AND resultado IS NOT NULL LIMIT 100)`);
    await this.pool.query(`DELETE FROM whatsapp.grupo_cache WHERE ctid IN(SELECT ctid FROM whatsapp.grupo_cache WHERE expires_at<=clock_timestamp() LIMIT 1000)`);
    await this.pool.query(`UPDATE whatsapp.mensagem SET texto=NULL,media_id=NULL WHERE id IN(SELECT id FROM whatsapp.mensagem WHERE content_expires_at<=clock_timestamp() AND estado<>'PENDENTE' AND (texto IS NOT NULL OR media_id IS NOT NULL) AND NOT(estado='PROCESSANDO' AND lease_until>clock_timestamp()) LIMIT 100)`);
    await this.pool.query(`DELETE FROM whatsapp.mensagem WHERE id IN(SELECT id FROM whatsapp.mensagem WHERE metadata_expires_at<=clock_timestamp() AND NOT(estado='PROCESSANDO' AND lease_until>clock_timestamp()) LIMIT 100)`);
    await this.pool.query(`DELETE FROM whatsapp.auditoria WHERE id IN(SELECT id FROM whatsapp.auditoria WHERE created_at<clock_timestamp()-interval '30 days' LIMIT 100)`);
  }
}
