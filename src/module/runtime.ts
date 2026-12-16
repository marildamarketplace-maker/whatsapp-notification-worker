import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import type { Logger } from 'pino';
import { loadModuleConfig, type ModuleConfig } from './config.js';
import { PostgresModuleRepository } from './repository.js';
import { ModuleEvolutionGateway } from './gateway.js';
import { PrivateModuleStorage } from './storage.js';
import { ModuleService } from './service.js';
import { createLogger } from '../utils/logger.js';
import { createAggregateProgress, reportProgress } from '../utils/health.js';
import { sleep } from '../utils/retry.js';
export function createModulePool(config:ModuleConfig):Pool {
  const url=new URL(config.WHATSAPP_DATABASE_URL);
  for(const k of ['ssl','sslmode','sslcert','sslkey','sslrootcert','sslpassword','uselibpqcompat'])url.searchParams.delete(k);
  url.searchParams.set('application_name','whatsapp-module-runtime');
  const local=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if(config.NODE_ENV==='test'&&!local)throw new Error('TEST_DATABASE_MUST_BE_LOCAL');
  const localFixture=config.NODE_ENV==='test'&&local;
  return new Pool({connectionString:url.toString(),max:4,connectionTimeoutMillis:10000,idleTimeoutMillis:120000,
    statement_timeout:10000,query_timeout:12000,ssl:localFixture?false:{rejectUnauthorized:true,...(config.PG_CA_FILE?{ca:readFileSync(config.PG_CA_FILE,'utf8')}:{})}});
}
async function loop(work:()=>Promise<boolean>,signal:AbortSignal,config:ModuleConfig,log:Logger,progress:(budgetMs:number,healthy?:boolean)=>void):Promise<void>{
  let idle=config.POLL_INTERVAL_MS,wasActive=false;
  while(!signal.aborted){
    let worked=false,healthy=true;
    progress(config.MODULE_LEASE_SECONDS*1000);
    try{worked=await work();}catch{healthy=false;log.error({code:'MODULE_CYCLE_FAILED'},'module_cycle_failed');}
    const delay=worked?0:wasActive?Math.min(1500,config.POLL_INTERVAL_MS):idle;
    wasActive=worked;
    idle=worked||!healthy?config.POLL_INTERVAL_MS:Math.min(idle*2,config.POLL_MAX_INTERVAL_MS);
    progress(delay,healthy);
    await sleep(delay,signal);
  }
}
export async function runModule(source:NodeJS.ProcessEnv=process.env):Promise<void>{
  const config=loadModuleConfig(source), log=createLogger(config.LOG_LEVEL),pool=createModulePool(config),worker=randomUUID();
  const controller=new AbortController();let timer:NodeJS.Timeout|undefined;
  const shutdown=()=>{if(controller.signal.aborted)return;controller.abort();timer=setTimeout(()=>process.exit(1),config.MODULE_LEASE_SECONDS*1000+30000);timer.unref();};
  process.once('SIGINT',shutdown);process.once('SIGTERM',shutdown);
  const repo=new PostgresModuleRepository(pool),service=new ModuleService(repo,new ModuleEvolutionGateway(config),new PrivateModuleStorage(config),config,log);
  const progress=createAggregateProgress(['messages','commands']);
  try{
    await pool.query('SELECT 1');
    log.info({worker},'module_runtime_started');
    await Promise.all([
      loop(async()=>{const m=await repo.claimMessage(worker,config.MODULE_LEASE_SECONDS);if(!m)return false;await service.processMessage(m);return true;},controller.signal,config,log,(budget,healthy)=>progress('messages',budget,healthy)),
      loop(async()=>{const c=await repo.claimCommand(worker,config.MODULE_LEASE_SECONDS);if(!c)return false;await service.processCommand(c);return true;},controller.signal,config,log,(budget,healthy)=>progress('commands',budget,healthy)),
      (async()=>{while(!controller.signal.aborted){try{await service.maintenance();}catch{log.warn({code:'MAINTENANCE_FAILED'},'module_cleanup_pending');}await sleep(config.MODULE_MAINTENANCE_MS,controller.signal);}})(),
    ]);
  }finally{controller.abort();await pool.end();if(timer)clearTimeout(timer);process.removeListener('SIGINT',shutdown);process.removeListener('SIGTERM',shutdown);reportProgress(0,false);}
}
