import { z } from 'zod';
import type { Logger } from 'pino';
import type { ModuleConfig } from './config.js';
import { normalizeModuleRecipient, type Command, type FinalState, type Message, type RuntimeRepository } from './contracts.js';
import type { ModuleGateway, Identity } from './gateway.js';
import type { ModuleStorage } from './storage.js';
import { DeliveryError } from '../types/notification.js';
import { encryptQr } from './qr.js';
import { sleep } from '../utils/retry.js';
export class ModuleService {
  constructor(private readonly repo:RuntimeRepository,private readonly gateway:ModuleGateway,private readonly storage:ModuleStorage,
    private readonly config:ModuleConfig,private readonly log:Logger,private readonly wait:(ms:number)=>Promise<void>=sleep){}
  private async finish(m:Message,state:FinalState,code:string|null,receipt:string|null=null):Promise<void>{
    try {if(!await this.repo.finish(m,state,code,receipt))this.log.warn({id:m.id,code:'LEASE_OR_RESULT_CONFLICT'},'module_reconciliation_required');}
    catch{this.log.error({id:m.id,code:'RESULT_PERSIST_FAILED'},'module_reconciliation_required');}
  }
  private async identity(name:string):Promise<Identity|null>{
    for(let attempt=0;attempt<3;attempt++){
      try{return await this.gateway.identity(name);}catch{if(attempt===2)throw new Error('CONNECTION_CHECK_FAILED');await this.wait(500*2**attempt);}
    }
    return null;
  }
  async processMessage(m:Message):Promise<void>{
    let sending=false;
    try{
      if(m.content_expires_at.getTime()<=Date.now()){await this.finish(m,'FALHA','CONTENT_EXPIRED');return;}
      const recipient=normalizeModuleRecipient(m.destinatario);
      const i=await this.repo.instance(m.instancia_id);
      if(!i||!i.habilitada||i.geracao!==m.geracao||i.aplicativo_id!==m.aplicativo_id||i.usuario_id!==m.usuario_id){await this.finish(m,'FALHA','INSTANCE_IDENTITY_CHANGED');return;}
      const identity=await this.identity(i.evolution_name);
      if(!identity||identity.state!=='CONNECTED'){
        if(identity)await this.repo.updateIdentity(i,identity.phone,identity.state);
        await this.finish(m,'FALHA','INSTANCE_DISCONNECTED');return;
      }
      if(!await this.repo.updateIdentity(i,identity.phone,identity.state)){await this.finish(m,'FALHA','INSTANCE_IDENTITY_CHANGED');return;}
      let image;
      if(m.tipo==='image'){
        const media=m.media_id?await this.repo.media(m.media_id,m.instancia_id):null;
        if(!media||media.estado!=='READY'){await this.finish(m,'FALHA','MEDIA_NOT_READY');return;}
        image=await this.storage.download(media);
      }
      // Resolve the contact first; authorize immediately before the message POST.
      const receipt=await this.gateway.send(i.evolution_name,recipient,m.texto??'',image,async()=>{
        if(!await this.repo.markSending(m))throw new DeliveryError('permanent','PRE_SEND_AUTHORIZATION_FAILED');
        sending=true;
      });
      await this.finish(m,'ACEITO_EVOLUTION',null,receipt.messageId);
    }catch(error){
      const state=(error instanceof DeliveryError?error.kind==='uncertain':sending)?'INCERTO':'FALHA';
      const code=error instanceof DeliveryError?error.code:sending?'SEND_UNCERTAIN':'PRE_SEND_FAILED';
      await this.finish(m,state,code);
    }
  }
  async processCommand(c:Command):Promise<void>{
    let externalMutation=false;
    try{
      const i=await this.repo.instance(c.instancia_id);
      if(!i||i.geracao!==c.geracao){await this.repo.finishCommand(c,'FALHA','STALE_INSTANCE_GENERATION');return;}
      if(!await this.repo.ownsCommand(c))throw new Error('CONTROL_LEASE_LOST');
      const authorizeEffect=async()=>{if(!await this.repo.ownsCommand(c))throw new Error('CONTROL_LEASE_LOST');};
      let result:Record<string,unknown>={};
      if(c.tipo==='CREATE'){
        let identity=await this.gateway.identity(i.evolution_name);
        if(!identity){
          await authorizeEffect();externalMutation=true;
          try {await this.gateway.create(i.evolution_name);}catch{
            identity=await this.gateway.identity(i.evolution_name);
            if(!identity)throw new Error('PROVISIONING_UNCERTAIN');
          }
          identity=identity??await this.gateway.identity(i.evolution_name);
        }
        if(!identity||!await this.repo.updateIdentity(i,identity.phone,identity.state))throw new Error('INSTANCE_IDENTITY_UNVERIFIED');
      }else if(c.tipo==='CONNECT'){
        await authorizeEffect();externalMutation=true;
        const qr=await this.gateway.connect(i.evolution_name);
        if(qr){
          result={qr:encryptQr(qr,this.config.WHATSAPP_QR_ENCRYPTION_KEY),expiresAt:new Date(Date.now()+this.config.MODULE_QR_TTL_SECONDS*1000).toISOString()};
          if(!await this.repo.updateIdentity(i,null,'CONNECTING'))throw new Error('INSTANCE_IDENTITY_CHANGED');
        }else{
          const identity=await this.gateway.identity(i.evolution_name);
          if(!identity||!await this.repo.updateIdentity(i,identity.phone,identity.state))throw new Error('INSTANCE_IDENTITY_UNVERIFIED');
        }
      }else if(c.tipo==='STATUS'){
        const identity=await this.gateway.identity(i.evolution_name);
        if(!identity||!await this.repo.updateIdentity(i,identity.phone,identity.state))throw new Error('INSTANCE_IDENTITY_UNVERIFIED');
        result={state:identity.state};
      }else if(c.tipo==='DISCONNECT'||c.tipo==='DELETE'){
        const before=await this.gateway.identity(i.evolution_name);
        if(c.tipo==='DELETE'&&before){await authorizeEffect();externalMutation=true;await this.gateway.remove(i.evolution_name);}
        if(c.tipo==='DISCONNECT'&&before?.state!=='DISCONNECTED'){await authorizeEffect();externalMutation=true;await this.gateway.disconnect(i.evolution_name);}
        let after=await this.gateway.identity(i.evolution_name);
        for(let tries=0;tries<2&&(c.tipo==='DELETE'?after!==null:after?.state==='CONNECTED');tries++){
          await this.wait(300);after=await this.gateway.identity(i.evolution_name);
        }
        if(c.tipo==='DELETE'&&after!==null)throw new Error('DELETE_NOT_CONFIRMED');
        if(c.tipo==='DISCONNECT'&&after&&after.state!=='DISCONNECTED')throw new Error('DISCONNECT_NOT_CONFIRMED');
        if(!await this.repo.updateIdentity(i,null,c.tipo==='DELETE'?'DELETED':'DISCONNECTED'))throw new Error('INSTANCE_IDENTITY_CHANGED');
      }else if(c.tipo==='SINCRONIZAR_GRUPOS'){
        const identity=await this.gateway.identity(i.evolution_name);
        if(!identity||identity.state!=='CONNECTED'||!await this.repo.updateIdentity(i,identity.phone,identity.state))throw new Error('INSTANCE_DISCONNECTED');
        const groups=await this.gateway.groups(i.evolution_name);
        if(!await this.repo.publishGroups(c,groups))throw new Error('STALE_INSTANCE_GENERATION');
        result={count:groups.length};
      }else{
        const mediaId=z.object({mediaId:z.uuid()}).parse(c.resultado).mediaId;
        const media=await this.repo.media(mediaId,c.instancia_id);
        if(!media||media.estado!=='UPLOADING')throw new Error('UPLOAD_NOT_PENDING');
        try{await this.storage.download(media);await authorizeEffect();await this.repo.mediaState(media,'READY');result={mediaId};}
        catch{await this.repo.mediaState(media,'REJECTED');throw new Error('MEDIA_VALIDATION_FAILED');}
      }
      if(!await this.repo.finishCommand(c,'CONCLUIDO',null,result))this.log.warn({id:c.id,code:'CONTROL_LEASE_LOST'},'module_reconciliation_required');
    }catch{
      try{await this.repo.finishCommand(c,externalMutation?'INCERTO':'FALHA',externalMutation?'CONTROL_RESULT_UNCERTAIN':'CONTROL_FAILED');}
      catch{this.log.error({id:c.id,code:'CONTROL_RESULT_PERSIST_FAILED'},'module_reconciliation_required');}
    }
  }
  async maintenance():Promise<void>{
    await this.repo.maintenance();
    for(let n=0;n<10;n++){
      const media=await this.repo.expiredMedia();if(!media)break;
      try{await this.storage.remove(media);if(!await this.repo.finishCleanup(media))this.log.warn({code:'STORAGE_CLEANUP_REVISED'},'module_cleanup_pending');}
      catch{await this.repo.retryCleanup(media);this.log.warn({code:'STORAGE_CLEANUP_FAILED'},'module_cleanup_pending');break;}
    }
  }
}
