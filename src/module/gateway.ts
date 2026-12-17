import axios, {type AxiosInstance} from 'axios';
import { z } from 'zod';
import type { ModuleConfig } from './config.js';
import type { Group } from './contracts.js';
import { EvolutionClient } from '../clients/evolution.client.js';
import type { ImageAttachment } from '../types/notification.js';
import { DeliveryError } from '../types/notification.js';
const info=z.array(z.object({name:z.string(),ownerJid:z.string().nullable(),connectionStatus:z.enum(['open','close','connecting'])})).max(1);
const state=z.object({instance:z.object({state:z.enum(['open','close','connecting'])})});
export type Identity={phone:string|null;state:'CONNECTED'|'CONNECTING'|'DISCONNECTED'};
export interface ModuleGateway {
  identity(name:string):Promise<Identity|null>;
  create(name:string):Promise<void>;
  connect(name:string):Promise<string|null>;
  disconnect(name:string):Promise<void>;
  remove(name:string):Promise<void>;
  groups(name:string):Promise<Group[]>;
  send(name:string,to:string,text:string,image?:ImageAttachment,beforeSend?:()=>Promise<void>):Promise<{messageId:string}>;
}
export class ModuleEvolutionGateway implements ModuleGateway {
  private readonly http:AxiosInstance;
  constructor(private readonly config:ModuleConfig,http?:AxiosInstance){
    this.http=http??axios.create({baseURL:config.EVOLUTION_API_URL.replace(/\/$/,''), timeout:config.REQUEST_TIMEOUT_MS,
      headers:{apikey:config.EVOLUTION_API_KEY,'Content-Type':'application/json',Origin:new URL(config.EVOLUTION_API_URL).origin},
      maxRedirects:0,maxContentLength:config.MODULE_GROUP_MAX_BYTES,maxBodyLength:8388608});
  }
  async identity(name:string):Promise<Identity|null>{
    try {
      const r=await this.http.get<unknown>('/instance/fetchInstances',{params:{instanceName:name}});
      const parsed=info.safeParse(r.data);
      if (!parsed.success) throw new Error('IDENTITY_CONTRACT_INVALID');
      const i=parsed.data[0]; if (!i) return null;
      if (i.name!==name) throw new Error('IDENTITY_MISMATCH');
      const live=state.parse((await this.http.get<unknown>('/instance/connectionState/'+encodeURIComponent(name))).data).instance.state;
      const phone=i.ownerJid?.match(/^([1-9]\d{9,14})@s\.whatsapp\.net$/)?.[1]??null;
      if (live==='open' && !phone) throw new Error('IDENTITY_UNVERIFIED');
      return {phone,state:live==='open'?'CONNECTED':live==='connecting'?'CONNECTING':'DISCONNECTED'};
    } catch(e) { if (axios.isAxiosError(e)&&e.response?.status===404)return null;throw new Error('IDENTITY_CHECK_FAILED'); }
  }
  async create(name:string):Promise<void>{
    await this.http.post('/instance/create',{instanceName:name,integration:'WHATSAPP-BAILEYS',qrcode:false,syncFullHistory:false,readMessages:false,readStatus:false});
  }
  async connect(name:string):Promise<string|null>{
    const r=await this.http.get<unknown>('/instance/connect/'+encodeURIComponent(name));
    const qr=z.object({base64:z.string().min(1).max(262144)}).safeParse(r.data);
    if (qr.success && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(qr.data.base64))return qr.data.base64;
    const s=state.safeParse(r.data); if(s.success&&s.data.instance.state==='open')return null;
    throw new Error('QR_NOT_READY');
  }
  async disconnect(name:string):Promise<void>{ await this.http.delete('/instance/logout/'+encodeURIComponent(name)); }
  async remove(name:string):Promise<void>{ await this.http.delete('/instance/delete/'+encodeURIComponent(name)); }
  async groups(name:string):Promise<Group[]>{
    const r=await this.http.get<unknown>('/group/fetchAllGroups/'+encodeURIComponent(name),{params:{getParticipants:false}});
    const schema=z.array(z.object({id:z.string().regex(/^[1-9]\d{4,20}(?:-\d{1,20})?@g\.us$/),subject:z.string().max(256).optional()})).max(this.config.MODULE_GROUP_MAX_ITEMS);
    const list=schema.parse(r.data);
    const unique=new Map(list.map(g=>[g.id,{id:g.id,nome:g.subject?.trim()||'Grupo sem nome'}]));
    return [...unique.values()];
  }
  async send(name:string,to:string,text:string,image?:ImageAttachment,beforeSend?:()=>Promise<void>):Promise<{messageId:string}>{
    const gateway=new EvolutionClient({...this.config,EVOLUTION_INSTANCE:name},this.http);
    try {return await gateway.send(to,text,image,beforeSend);} catch(e) {if(e instanceof DeliveryError)throw e;throw new DeliveryError('uncertain','SEND_FAILED');}
  }
}
