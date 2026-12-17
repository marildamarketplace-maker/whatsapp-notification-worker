import { createServer, type Server } from 'node:http';
import { afterEach,beforeEach,describe,it,expect } from 'vitest';
import { EvolutionClient } from '../src/clients/evolution.client.js';
import { config } from './helpers.js';
let requestPath: string | undefined;
let server:Server;let url:string;let status=201;let body:unknown;let hang=false;let requestBody='';let apiKey:unknown;let origin:unknown;
let lookupStatus=200;let lookupBody:unknown;let lookupHang=false;
let requests:Array<{method:string;path:string;body:string}>=[];
const brazilDigits='5537988031061',brazilShortDigits='553788031061';
const brazilJid=brazilDigits+'@s.whatsapp.net',brazilShortJid=brazilShortDigits+'@s.whatsapp.net';
beforeEach(async()=>{
 status=201;hang=false;requestBody='';body={key:{id:'abc',remoteJid:'123@g.us',fromMe:true},status:'PENDING'};
 lookupStatus=200;lookupHang=false;lookupBody=[{exists:true,number:brazilDigits,jid:brazilShortJid}];requests=[];
 server=createServer((req,res)=>{
  requestPath=req.url;
  apiKey=req.headers.apikey;
  origin=req.headers.origin;
  const lookup=req.url==='/chat/whatsappNumbers/test';let raw='';
  req.on('data',chunk=>raw+=chunk);
  req.on('end',()=>{
   requests.push({method:req.method??'',path:req.url??'',body:raw});
   if(!lookup)requestBody=raw;
   if(hang||(lookup&&lookupHang))return;
   res.writeHead(lookup?lookupStatus:status,{'Content-Type':'application/json'});res.end(JSON.stringify(lookup?lookupBody:body));
  });
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const address=server.address();if (!address || typeof address==='string')throw new Error();url=`http://127.0.0.1:${address.port}`;
});
afterEach(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
const client=()=>new EvolutionClient({...config,EVOLUTION_API_URL:url,REQUEST_TIMEOUT_MS:50});
describe('real HTTP against mock Evolution',()=>{
 it('validates acceptance and authenticates',async()=>{
  expect(await client().send('123@g.us','✅ ação\n\n texto')).toEqual({messageId:'abc'});
  expect(JSON.parse(requestBody)).toEqual({number:'123@g.us',text:'✅ ação\n\n texto'});expect(apiKey).toBe('test-key');
  expect(origin).toBe(url);
 });
 it.each([400,401,403,404,413,422])('handles rejection %s',async code=>{status=code;await expect(client().send('123@g.us','test')).rejects.toMatchObject({kind:'permanent'});});
 it.each([408,429,500,502,503])('treats ambiguous HTTP %s conservatively',async code=>{status=code;await expect(client().send('123@g.us','test')).rejects.toMatchObject({kind:'uncertain'});});
 it('quarantines timeout',async()=>{hang=true;await expect(client().send('123@g.us','test')).rejects.toMatchObject({kind:'uncertain',code:'TRANSPORT_UNCERTAIN'});});
 it.each([{}, {key:{id:'x',remoteJid:'wrong',fromMe:true},status:'PENDING'},{key:{id:'x',remoteJid:'123@g.us',fromMe:true},status:'ERROR'}])('rejects invalid 2xx response',async value=>{body=value;await expect(client().send('123@g.us','test')).rejects.toMatchObject({kind:'uncertain'});});
 it('checks nested connection contract',async()=>{body={instance:{instanceName:'test',state:'open'}};expect(await client().connected()).toBe(true);});
 it('detects disconnected instance',async()=>{body={instance:{state:'close'}};expect(await client().connected()).toBe(false);});
 it('does not accept undocumented connection shapes',async()=>{body={state:'open'};await expect(client().connected()).rejects.toMatchObject({kind:'safe-retry'});});
 it('GET timeout is safe for retry',async()=>{hang=true;await expect(client().connected()).rejects.toMatchObject({kind:'safe-retry'});});
 it('does not follow a redirect with API key',async()=>{status=302;await expect(client().send('123@g.us','test')).rejects.toMatchObject({kind:'uncertain'});});
});

describe('image delivery',()=>{
 const image={media:'iVBORw0KGgo=',mimetype:'image/png' as const};
 it('posts media and caption using the same acceptance contract',async()=>{
  expect(await client().send('123@g.us','Foto',image)).toEqual({messageId:'abc'});
  expect(requestPath).toBe('/message/sendMedia/test');
  expect(JSON.parse(requestBody)).toEqual({number:'123@g.us',mediatype:'image',...image,caption:'Foto'});
 });
 it('rejects URLs before sending',async()=>{
  await expect(client().send('123@g.us','Foto',{...image,media:'https://localhost/a.png'})).rejects.toMatchObject({kind:'permanent'});
  expect(requestBody).toBe('');
 });
 it.each([429,500])('does not retry ambiguous media response %s',async code=>{
  status=code;await expect(client().send('123@g.us','Foto',image)).rejects.toMatchObject({kind:'uncertain'});
 });
});


describe('recipient resolution before the send POST',()=>{
 const image={media:'iVBORw0KGgo=',mimetype:'image/png' as const};
 const receipt=(remoteJid:string)=>({key:{id:'resolved-receipt',remoteJid,fromMe:true},status:'PENDING'});
 const sends=()=>requests.filter(r=>r.path.startsWith('/message/'));
 it.each(['text','image'] as const)('resolves the reported BR regression before sending %s',async kind=>{
  const phone='5531997953893',jid='553197953893@s.whatsapp.net';
  lookupBody=[{number:phone,exists:true,jid}];body=receipt(jid);
  expect(await client().send(phone+'@s.whatsapp.net','test',kind==='image'?image:undefined)).toEqual({messageId:'resolved-receipt'});
  expect(requests.map(r=>r.path)).toEqual(['/chat/whatsappNumbers/test',kind==='image'?'/message/sendMedia/test':'/message/sendText/test']);
  expect(JSON.parse(requests[0]!.body)).toEqual({numbers:[phone]});
  expect(JSON.parse(sends()[0]!.body).number).toBe(jid);
 });
 it.each([brazilDigits,brazilJid])('queries digits for %s and sends only the confirmed JID',async number=>{
  body=receipt(brazilShortJid);
  expect(await client().send(number,'test')).toEqual({messageId:'resolved-receipt'});
  expect(JSON.parse(requests[0]!.body)).toEqual({numbers:[brazilDigits]});
  expect(JSON.parse(sends()[0]!.body).number).toBe(brazilShortJid);
 });
 it('supports a provider-confirmed LID',async()=>{
  const jid='123456789012345@lid';lookupBody=[{number:brazilDigits,exists:true,jid}];body=receipt(jid);
  expect(await client().send(brazilJid,'test')).toEqual({messageId:'resolved-receipt'});
 });
 it.each([
  [],[{number:brazilDigits,exists:true,jid:brazilShortJid},{number:brazilDigits,exists:true,jid:brazilShortJid}],
  [{number:brazilShortDigits,exists:true,jid:brazilShortJid}],
  [{number:brazilDigits,exists:true,jid:'123@g.us'}],
  [{number:brazilDigits,exists:true,jid:'123@lid.evil'}],
  [{number:brazilDigits,exists:'true',jid:brazilShortJid}],
  {number:brazilDigits,exists:true,jid:brazilShortJid},
 ])('does not send for an invalid/ambiguous lookup %j',async value=>{
  lookupBody=value;
  await expect(client().send(brazilJid,'test')).rejects.toMatchObject({kind:'permanent',code:'RECIPIENT_LOOKUP_INVALID'});
  expect(sends()).toHaveLength(0);
 });
 it('does not send when the provider cannot confirm the contact',async()=>{
  lookupBody=[{number:brazilDigits,exists:false,jid:brazilJid}];
  await expect(client().send(brazilJid,'test')).rejects.toMatchObject({kind:'permanent',code:'RECIPIENT_NOT_CONFIRMED'});
  expect(sends()).toHaveLength(0);
 });
 it.each([400,401,403,422,429,500])('lookup HTTP %s is a pre-send failure',async code=>{
  lookupStatus=code;
  await expect(client().send(brazilJid,'test')).rejects.toMatchObject({kind:'safe-retry',code:'RECIPIENT_LOOKUP_FAILED'});
  expect(sends()).toHaveLength(0);
 });
 it('lookup timeout never sends',async()=>{
  lookupHang=true;
  await expect(client().send(brazilJid,'test')).rejects.toMatchObject({kind:'safe-retry',code:'RECIPIENT_LOOKUP_FAILED'});
  expect(sends()).toHaveLength(0);
 });
 it.each([429,500])('does not resend after ambiguous send HTTP %s',async code=>{
  status=code;
  await expect(client().send(brazilJid,'test')).rejects.toMatchObject({kind:'uncertain'});
  expect(sends()).toHaveLength(1);
 });
 it('keeps a divergent receipt uncertain without another lookup or send',async()=>{
  body=receipt(brazilJid);
  await expect(client().send(brazilJid,'test')).rejects.toMatchObject({kind:'uncertain',code:'SEND_RESPONSE_INVALID'});
  expect(requests).toHaveLength(2);expect(sends()).toHaveLength(1);
 });
 it('authorizes after resolution and before the only message POST',async()=>{
  body=receipt(brazilShortJid);let authorized=false;
  await client().send(brazilJid,'test',undefined,async()=>{
    expect(requests.map(r=>r.path)).toEqual(['/chat/whatsappNumbers/test']);authorized=true;
  });
  expect(authorized).toBe(true);expect(sends()).toHaveLength(1);
 });
 it('never sends when final authorization fails after lookup',async()=>{
  const denied=new Error('authorization denied');
  await expect(client().send(brazilJid,'test',undefined,async()=>{throw denied;})).rejects.toMatchObject({kind:'permanent',code:'PRE_SEND_AUTHORIZATION_FAILED'});
  expect(sends()).toHaveLength(0);expect(requests).toHaveLength(1);
 });
 it('does not resolve groups as contacts',async()=>{
  expect(await client().send('123@g.us','test')).toEqual({messageId:'abc'});
  expect(requests).toHaveLength(1);
 });
});
