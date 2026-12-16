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


describe('recipient confirmation after a valid divergent send receipt',()=>{
 const image={media:'iVBORw0KGgo=',mimetype:'image/png' as const};
 const receipt=(remoteJid:string)=>({key:{id:'receipt-verified',remoteJid,fromMe:true},status:'PENDING'});
 const sends=()=>requests.filter(r=>r.path.startsWith('/message/'));
 const lookups=()=>requests.filter(r=>r.path.startsWith('/chat/whatsappNumbers/'));
 function expectOneLookup(originalDigits:string){
  expect(sends()).toHaveLength(1);expect(lookups()).toHaveLength(1);
  expect(lookups()[0]).toEqual({method:'POST',path:'/chat/whatsappNumbers/test',body:JSON.stringify({numbers:[originalDigits]})});
 }
 it.each(['text','image'] as const)('keeps canonical %s acceptance on the fast path without a lookup',async kind=>{
  body=receipt(brazilJid);
  expect(await client().send(brazilJid,'canonical',kind==='image'?image:undefined)).toEqual({messageId:'receipt-verified'});
  expect(sends()).toHaveLength(1);expect(lookups()).toHaveLength(0);
 });
 it.each([
  ['text',brazilDigits,brazilShortJid],['image',brazilDigits,brazilShortJid],
  ['text',brazilShortDigits,brazilJid],['image',brazilShortDigits,brazilJid],
 ] as const)('accepts %s BR normalization only when lookup confirms %s maps to %s',async(kind,originalDigits,resolvedJid)=>{
  body=receipt(resolvedJid);lookupBody=[{exists:true,number:originalDigits,jid:resolvedJid}];
  expect(await client().send(originalDigits+'@s.whatsapp.net','verified',kind==='image'?image:undefined)).toEqual({messageId:'receipt-verified'});
  expectOneLookup(originalDigits);
  expect(sends()[0]!.path).toBe(kind==='image'?'/message/sendMedia/test':'/message/sendText/test');
  expect(JSON.parse(sends()[0]!.body).number).toBe(originalDigits+'@s.whatsapp.net');
 });
 it('accepts a LID receipt only through explicit confirmation of the original phone number',async()=>{
  const lid='123456789012345@lid';body=receipt(lid);lookupBody=[{exists:true,number:brazilDigits,jid:lid}];
  expect(await client().send(brazilJid,'verified lid')).toEqual({messageId:'receipt-verified'});expectOneLookup(brazilDigits);
 });
 it('does not accept an unrelated receipt JID merely because the lookup exists',async()=>{
  body=receipt('5511999999999@s.whatsapp.net');
  await expect(client().send(brazilJid,'wrong recipient')).rejects.toMatchObject({kind:'uncertain'});expectOneLookup(brazilDigits);
 });
 it.each([
  ['empty array',[]],
  ['ambiguous array',[{exists:true,number:brazilDigits,jid:brazilShortJid},{exists:true,number:brazilDigits,jid:brazilShortJid}]],
  ['not on WhatsApp',[{exists:false,number:brazilDigits,jid:brazilShortJid}]],
  ['missing existence',[{number:brazilDigits,jid:brazilShortJid}]],
  ['missing number',[{exists:true,jid:brazilShortJid}]],
  ['missing jid',[{exists:true,number:brazilDigits}]],
  ['different number',[{exists:true,number:'5537988031062',jid:brazilShortJid}]],
  ['normalized number echo',[{exists:true,number:brazilShortDigits,jid:brazilShortJid}]],
  ['different jid',[{exists:true,number:brazilDigits,jid:brazilJid}]],
  ['object instead of array',{exists:true,number:brazilDigits,jid:brazilShortJid}],
 ] as const)('keeps %s lookup uncertain after exactly one send',async(_name,value)=>{
  body=receipt(brazilShortJid);lookupBody=value;
  await expect(client().send(brazilJid,'unverified')).rejects.toMatchObject({kind:'uncertain'});expectOneLookup(brazilDigits);
 });
 it.each([
  {key:{id:'receipt',remoteJid:brazilShortJid,fromMe:false},status:'PENDING'},
  {key:{id:'receipt',remoteJid:brazilShortJid},status:'PENDING'},
  {key:{id:'',remoteJid:brazilShortJid,fromMe:true},status:'PENDING'},
  {key:{remoteJid:brazilShortJid,fromMe:true},status:'PENDING'},
  {key:{id:'receipt',remoteJid:brazilShortJid,fromMe:true},status:'ERROR'},
 ])('does not use lookup to rescue an invalid send receipt %j',async value=>{
  body=value;await expect(client().send(brazilJid,'invalid receipt')).rejects.toMatchObject({kind:'uncertain'});
  expect(sends()).toHaveLength(1);expect(lookups()).toHaveLength(0);
 });
 it.each([400,401,403,404,422,500])('keeps lookup HTTP%s uncertain rather than treating the accepted send as rejected',async code=>{
  body=receipt(brazilShortJid);lookupStatus=code;
  await expect(client().send(brazilJid,'lookup rejected')).rejects.toMatchObject({kind:'uncertain'});expectOneLookup(brazilDigits);
 });
 it('keeps lookup timeout uncertain without repeating the message POST',async()=>{
  body=receipt(brazilShortJid);lookupHang=true;
  await expect(client().send(brazilJid,'lookup timeout')).rejects.toMatchObject({kind:'uncertain'});expectOneLookup(brazilDigits);
 });
 it.each(['120363222222222222@g.us','123456789012345@lid.evil',''])('does not look up a contact receipt with an unsupported recipient %s',async remoteJid=>{
  body=receipt(remoteJid);await expect(client().send(brazilJid,'invalid recipient type')).rejects.toMatchObject({kind:'uncertain'});
  expect(sends()).toHaveLength(1);expect(lookups()).toHaveLength(0);
 });
 it('never resolves a different group through the phone number lookup',async()=>{
  body=receipt('120363222222222222@g.us');
  await expect(client().send('120363111111111111@g.us','wrong group')).rejects.toMatchObject({kind:'uncertain'});
  expect(sends()).toHaveLength(1);expect(lookups()).toHaveLength(0);
 });
 it('does not accept a LID unless the lookup returns exactly that LID',async()=>{
  body=receipt('123456789012345@lid');lookupBody=[{exists:true,number:brazilDigits,jid:'123456789012346@lid'}];
  await expect(client().send(brazilJid,'different lid')).rejects.toMatchObject({kind:'uncertain'});expectOneLookup(brazilDigits);
 });
});
