import { z } from 'zod';
const positive = (fallback: number, max: number) => z.coerce.number().int().positive().max(max).default(fallback);
function parseUrl(value:string):URL|null {try{return new URL(value);}catch{return null;}}
const httpUrl = z.url().refine(v => { const u = parseUrl(v); return u!==null && ['https:','http:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash; });
export const moduleConfigSchema = z.object({
  NODE_ENV: z.enum(['test','development','production']).default('production'),
  WHATSAPP_MODULE_ENABLED: z.literal('true'),
  WHATSAPP_CUTOVER_ACK: z.literal('legacy-senders-stopped'),
  WHATSAPP_DATABASE_URL: z.url().refine(v => {const u=parseUrl(v);return u!==null&&['postgres:','postgresql:'].includes(u.protocol);}),
  WHATSAPP_QR_ENCRYPTION_KEY: z.string().refine(v => Buffer.from(v,'base64').length === 32 && Buffer.from(v,'base64').toString('base64') === v),
  EVOLUTION_API_URL: httpUrl, EVOLUTION_API_KEY: z.string().min(1),
  PG_CA_FILE: z.string().min(1).optional(),
  WHATSAPP_STORAGE_URL: httpUrl,
  WHATSAPP_STORAGE_SERVICE_KEY: z.string().min(1),
  WHATSAPP_STORAGE_BUCKET: z.string().regex(/^[a-z0-9-]+$/).default('whatsapp-private'),
  POLL_INTERVAL_MS: positive(10000,300000), POLL_MAX_INTERVAL_MS: positive(60000,300000),
  REQUEST_TIMEOUT_MS: positive(15000,30000), MODULE_LEASE_SECONDS: positive(180,600),
  MODULE_MAINTENANCE_MS: positive(60000,3600000),
  MODULE_GROUP_MAX_BYTES: positive(8388608,33554432), MODULE_GROUP_MAX_ITEMS: positive(2000,10000),
  MODULE_QR_TTL_SECONDS: positive(45,60),
  LOG_LEVEL: z.enum(['fatal','error','warn','info','debug','trace','silent']).default('info'),
}).superRefine((v,c)=>{
  if (v.NODE_ENV === 'production') for (const key of ['EVOLUTION_API_URL','WHATSAPP_STORAGE_URL'] as const)
    if (!v[key].startsWith('https://')) c.addIssue({code:'custom',path:[key],message:'HTTPS obrigatório'});
  if (v.POLL_MAX_INTERVAL_MS < v.POLL_INTERVAL_MS) c.addIssue({code:'custom',path:['POLL_MAX_INTERVAL_MS'],message:'Intervalo inválido'});
  if (v.MODULE_LEASE_SECONDS*1000 < v.REQUEST_TIMEOUT_MS*6+45000) c.addIssue({code:'custom',path:['MODULE_LEASE_SECONDS'],message:'Lease insuficiente'});
});
export type ModuleConfig = z.infer<typeof moduleConfigSchema>;
export function loadModuleConfig(source: NodeJS.ProcessEnv = process.env): ModuleConfig {
  const r=moduleConfigSchema.safeParse(source);
  if (!r.success) throw new Error('Configuração do módulo inválida: '+[...new Set(r.error.issues.map(i=>i.path.join('.')))].join(', '));
  return r.data;
}
export function runtimeMode(source: NodeJS.ProcessEnv = process.env): 'legacy'|'module' {
  const value=source.WORKER_MODE ?? 'legacy';
  if (value !== 'legacy' && value !== 'module') throw new Error('WORKER_MODE inválido');
  return value;
}
