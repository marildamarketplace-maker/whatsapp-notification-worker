import { createCipheriv, randomBytes } from 'node:crypto';
export function encryptQr(qr:string,keyBase64:string):string {
  const key=Buffer.from(keyBase64,'base64');
  if (key.length!==32 || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(qr) || qr.length>262144) throw new Error('INVALID_QR');
  const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',key,iv);
  const data=Buffer.concat([cipher.update(qr,'utf8'),cipher.final()]);
  return ['v1',iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),data.toString('base64url')].join('.');
}
