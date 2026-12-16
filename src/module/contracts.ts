import { z } from 'zod';
// Existing PostgreSQL app/user IDs may have no RFC version or variant bits.
const referenceUuid=z.guid();
export const instanceSchema=z.object({id:z.uuid(), aplicativo_id:referenceUuid, usuario_id:referenceUuid, evolution_name:z.string().regex(/^[A-Za-z0-9_-]+$/), telefone:z.string().nullable(), estado:z.enum(['CREATING','CONNECTING','CONNECTED','DISCONNECTED','DELETING','DELETED']), geracao:z.coerce.string(), habilitada:z.boolean()});
export type Instance = z.infer<typeof instanceSchema>;
export const messageSchema=z.object({id:z.uuid(), instancia_id:z.uuid(), aplicativo_id:referenceUuid, usuario_id:referenceUuid.nullable(), namespace:z.string(), geracao:z.coerce.string(), tipo:z.enum(['text','image']), destinatario:z.string(), texto:z.string().nullable(), media_id:z.uuid().nullable(), worker_id:z.uuid(), lease_token:z.uuid(), content_expires_at:z.coerce.date()});
export type Message = z.infer<typeof messageSchema>;
export const commandSchema=z.object({id:z.uuid(), instancia_id:z.uuid(), tipo:z.enum(['CREATE','CONNECT','STATUS','DISCONNECT','DELETE','SINCRONIZAR_GRUPOS','VALIDATE_MEDIA']), resultado:z.unknown().optional(), geracao:z.coerce.string(), worker_id:z.uuid(), lease_token:z.uuid()});
export type Command=z.infer<typeof commandSchema>;
export const mediaSchema=z.object({id:z.uuid(), instancia_id:z.uuid(), object_path:z.string(), mimetype:z.enum(['image/jpeg','image/png']), bytes:z.number().int().positive().max(5242880), sha256:z.string().regex(/^[a-f0-9]{64}$/), estado:z.enum(['UPLOADING','READY','REJECTED','DELETING','DELETED']), expires_at:z.coerce.date()});
export type Media=z.infer<typeof mediaSchema>;
export type StoredObject=Pick<Media,'instancia_id'|'object_path'>;
export type CleanupObject=StoredObject&{id:string;revision:string;lease_token:string};
export type FinalState='ACEITO_EVOLUTION'|'FALHA'|'INCERTO';
export interface RuntimeRepository {
  claimMessage(worker:string,lease:number):Promise<Message|null>;
  instance(id:string):Promise<Instance|null>;
  markSending(item:Message):Promise<boolean>;
  finish(item:Message,state:FinalState,code:string|null,receipt:string|null):Promise<boolean>;
  claimCommand(worker:string,lease:number):Promise<Command|null>;
  ownsCommand(item:Command):Promise<boolean>;
  finishCommand(item:Command,state:'CONCLUIDO'|'FALHA'|'INCERTO',code:string|null,result?:Record<string,unknown>):Promise<boolean>;
  updateIdentity(instance:Instance,phone:string|null,state:Instance['estado']):Promise<boolean>;
  publishGroups(command:Command,groups:Group[]):Promise<boolean>;
  media(id:string,instanceId:string):Promise<Media|null>;
  mediaState(media:Media,state:'READY'|'REJECTED'|'DELETED'):Promise<void>;
  expiredMedia():Promise<CleanupObject|null>;
  finishCleanup(item:CleanupObject):Promise<boolean>;
  retryCleanup(item:CleanupObject):Promise<void>;
  maintenance():Promise<void>;
}
export type Group={id:string;nome:string};
export function normalizeModuleRecipient(to:string):string {
  if (/^[1-9]\d{4,20}@g\.us$/.test(to) || /^[1-9]\d{4,20}-\d{1,20}@g\.us$/.test(to)) return to;
  if (/^[1-9]\d{4,20}-group$/.test(to)) return to.replace(/-group$/,'@g.us');
  if (/^\+?[1-9]\d{9,14}$/.test(to)) return to.replace(/^\+/,'')+'@s.whatsapp.net';
  if (/^[1-9]\d{9,14}@s\.whatsapp\.net$/.test(to)) return to;
  throw new Error('INVALID_RECIPIENT');
}
