import axios, { AxiosError } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { EvolutionClient } from '../src/clients/evolution.client.js';
import { config } from './helpers.js';

const phone='5531997953893';
const recipient=phone+'@s.whatsapp.net';
const absent={exists:false,number:phone,jid:recipient};
const envelope=(reason:unknown)=>({status:400,error:'Bad Request',response:{message:[reason]}});
async function reject(status:number,body:unknown,to=recipient,image=false) {
  const adapter=vi.fn(async request=>{
    if (request.url?.startsWith('/chat/whatsappNumbers/')) return {
      status:200,statusText:'OK',headers:{},config:request,
      data:[{number:phone,exists:true,jid:recipient}],
    };
    throw new AxiosError('private provider error','ERR_BAD_REQUEST',request,undefined,
      {status,statusText:'Rejected',data:body,headers:{},config:request});
  });
  const client=new EvolutionClient(config,axios.create({adapter}));
  let failure:unknown;
  try {await client.send(to,'test',image?{media:'iVBORw0KGgo=',mimetype:'image/png'}:undefined);}
  catch(error) {failure=error;}
  expect(adapter).toHaveBeenCalledTimes(to.endsWith('@g.us')?1:2);
  return failure;
}
describe('safe provider rejection diagnostics',()=>{
  it.each([false,true])('keeps the missing recipient reason for media=%s without repeating the POST',async image=>{
    expect(await reject(400,envelope(absent),recipient,image)).toMatchObject({kind:'permanent',code:'HTTP_REJECTED_400_RECIPIENT_NOT_ON_WHATSAPP'});
  });
  it('supports the original number echoed with a JID suffix',async()=>{
    expect(await reject(400,envelope({...absent,number:recipient}))).toMatchObject({code:'HTTP_REJECTED_400_RECIPIENT_NOT_ON_WHATSAPP'});
  });
  it('identifies the exact known text validation error',async()=>{
    expect(await reject(400,envelope('Text is required'))).toMatchObject({code:'HTTP_REJECTED_400_TEXT_REQUIRED'});
  });
  it.each([
    null,'private token and SQL',{},
    {message:[absent]},envelope({exists:'false',number:phone,jid:recipient}),
    envelope({...absent,exists:true}),envelope({...absent,number:'5511999999999'}),
    envelope({...absent,jid:'123@g.us'}),envelope({...absent,jid:'invalid'}),
    envelope('Text is required secret-token'),
    {response:{message:[absent,'private token']}},
    {response:{message:absent}},
  ])('keeps unknown or contradictory response %j generic and private',async body=>{
    const error=await reject(400,body);
    expect(error).toMatchObject({kind:'permanent',code:'HTTP_REJECTED_400',message:'HTTP_REJECTED_400'});
    expect(JSON.stringify(error)).not.toContain('private');
  });
  it('does not attribute a contact error to a group',async()=>{
    expect(await reject(400,envelope(absent),'123@g.us')).toMatchObject({code:'HTTP_REJECTED_400'});
  });
  it.each([401,403,422,429,500])('preserves classification for HTTP %s despite a matching body',async status=>{
    expect(await reject(status,envelope(absent))).toMatchObject({
      kind:status===429||status===500?'uncertain':'permanent',
      code:status===401||status===403?'AUTHENTICATION':status===429||status===500?`HTTP_UNCERTAIN_${status}`:`HTTP_REJECTED_${status}`,
    });
  });
});
