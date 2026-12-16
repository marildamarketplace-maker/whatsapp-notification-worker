import axios, {type AxiosInstance} from 'axios';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { ModuleConfig } from './config.js';
import type { Media, StoredObject } from './contracts.js';
import {validateImage} from '../services/message.service.js';
import type { ImageAttachment } from '../types/notification.js';
export interface ModuleStorage { download(media:Media):Promise<ImageAttachment>; remove(media:StoredObject):Promise<void> }
export class PrivateModuleStorage implements ModuleStorage {
  private readonly http:AxiosInstance;
  private readonly bucket:string;
  constructor(config:ModuleConfig,http?:AxiosInstance){
    this.bucket=config.WHATSAPP_STORAGE_BUCKET;
    this.http=http??axios.create({baseURL:config.WHATSAPP_STORAGE_URL.replace(/\/$/,''),timeout:config.REQUEST_TIMEOUT_MS,maxRedirects:0,maxContentLength:5242880,maxBodyLength:8192,
      headers:{Authorization:'Bearer '+config.WHATSAPP_STORAGE_SERVICE_KEY,apikey:config.WHATSAPP_STORAGE_SERVICE_KEY}});
  }
  private objectPath(media:StoredObject):string {
    const parts=media.object_path.split('/');
    if(parts.length!==3 || parts.some(p=>!p||p==='.'||p==='..'||! /^[a-zA-Z0-9._-]+$/.test(p)) || parts[0]!==media.instancia_id)throw new Error('INVALID_OBJECT_PATH');
    return parts.map(encodeURIComponent).join('/');
  }
  async download(media:Media):Promise<ImageAttachment>{
    if(media.expires_at.getTime()<=Date.now())throw new Error('CONTENT_EXPIRED');
    const r=await this.http.get<ArrayBuffer>('/storage/v1/object/'+this.bucket+'/'+this.objectPath(media),{responseType:'arraybuffer'});
    const bytes=Buffer.from(r.data);
    if(bytes.length!==media.bytes||createHash('sha256').update(bytes).digest('hex')!==media.sha256)throw new Error('MEDIA_INTEGRITY_INVALID');
    const image={media:bytes.toString('base64'),mimetype:media.mimetype}; validateImage(image);return image;
  }
  async remove(media:StoredObject):Promise<void>{
    const path=this.objectPath(media);
    const options={maxContentLength:16384,maxRedirects:0,responseType:'json' as const};
    try {
      await this.http.delete('/storage/v1/object/'+this.bucket,{...options,data:{prefixes:[media.object_path]}});
      // REST Storage can carry NoSuchKey/statusCode404 over HTTP400. A HEAD
      // cannot distinguish that response from other400 errors because it has no body.
      const info=await this.http.get<unknown>('/storage/v1/object/info/'+this.bucket+'/'+path,
        {...options,headers:{Accept:'application/json'},validateStatus:status=>status===200||status===400||status===404});
      const absent=z.object({code:z.literal('NoSuchKey'),statusCode:z.union([z.literal('404'),z.literal(404)])});
      if((info.status===400||info.status===404)&&absent.safeParse(info.data).success)return;
    }catch{throw new Error('STORAGE_DELETE_UNCONFIRMED');}
    throw new Error('STORAGE_DELETE_UNCONFIRMED');
  }
}
