# Runtime do módulo WhatsApp

Este checkout implementa dois modos explícitos. Sem WORKER_MODE, o worker legado continua com o contrato atual. WORKER_MODE=module usa exclusivamente whatsapp.mensagem e whatsapp.comando; não lê public.notification nem envia pela outbox. O relay HTTP fica no sistema de produção. Nenhum modo aplica migration no startup.

## Ativação controlada

1. Aplicar, somente na homologação inicialmente, a migration aditiva do ERP `202612160100_whatsapp_module`. Provisionar credencial PostgreSQL com role whatsapp_runtime, schema whatsapp e lookup mínimo de usuário. Não usar o dono do banco no runtime. O teste local valida a role real com RLS.
2. Configurar o aplicativo/usuários/permissões no ERP e importar administrativamente a instância atual. A Evolution permanece privada na mesma VPS/rede; preservar a CA, resolução evolution.internal e Origin. Confirmar a versão efetiva na homologação (contratos desenvolvidos sobre a tag 2.3.7).
3. Copiar `.env.module.example` para `.env.module` e cadastrar segredos pelo mecanismo operacional seguro. O QR usa AES-256-GCM (v1.iv.tag.cipher, Base64url); WHATSAPP_QR_ENCRYPTION_KEY é compartilhada com a API. O runtime publica apenas ciphertext e expiração curta, nunca QR/tokens em logs. Storage usa o bucket privado whatsapp-private, paths gerados por instância e limites de 5 MiB.
4. Antes de habilitar, desligar/drenar TODOS os emissores diretos antigos, inclusive cron Z-API do ERP e réplicas do worker legado. Classificar reservas/quarentenas, não limpar por idade. Confirmar ausência de POST ativo. Não colocar serviços novos e antigos consumindo a mesma intenção.
5. Somente então definir WHATSAPP_MODULE_ENABLED=true e WHATSAPP_CUTOVER_ACK=legacy-senders-stopped, e executar a composição standalone `docker compose -f docker-compose.module.yml up -d --build`. Configurar mounts de CA e rede conforme o deployment existente; o arquivo não presume nomes/paths da VPS. A configuração padrão permanece desabilitada e falha de forma segura sem confirmação do corte.
6. Ativar a API/relay no ERP e homologar texto/imagem para contato/grupo com autorização explícita de envio. Um 202 significa criado e um 200 de replay significa recuperação, nunca entrega. ACEITO_EVOLUTION não comprova entrega/leitura.

## Política de execução

O emissor e o controle usam loops independentes e reservas PostgreSQL por número. Uma consulta de grupos não bloqueia envio de outros números. Uma operação de controle serializa com envio do próprio número; ator ativo e permissões são revalidados antes do efeito, exceto validação de mídia já autorizada cuja execução requer o proprietário ativo. Claims selecionam com SKIP LOCKED; só um envio por número e intervalo mínimo SQL de 1,5 s. Após trabalho, o loop busca a próxima intenção imediatamente; ociosidade usa backoff 10–60 s. Essa espera pode acrescentar até 60 s à detecção após ociosidade, como configuração atual; não é garantia de latência de entrega.

Antes do POST de mensagem, conferir identidade real retornada pela Evolution, geração, proprietário ativo, lease e conteúdo/mídia válidos. O adaptador resolve contatos por `POST /chat/whatsappNumbers/<instância>` usando somente os dígitos do telefone original, mesmo que o contrato interno use JID. Só aceita uma resposta única com eco exato do telefone, `exists=true` e JID individual válido. O envio usa esse JID confirmado; o recibo deve trazer exatamente o mesmo destino. Não há remoção manual de nono dígito, tentativa de destinos alternativos ou segunda consulta após o envio. O destinatário persistido no histórico permanece original. `RECIPIENT_NOT_CONFIRMED` significa que a Evolution não confirmou o contato, não prova que ele inexiste; resposta inválida gera `RECIPIENT_LOOKUP_INVALID`, falha HTTP/timeout de consulta gera `RECIPIENT_LOOKUP_FAILED`. Todos falham antes do POST de mensagem, sem envio ou reenvio automático no módulo. Resposta de envio inválida/divergente continua INCERTO. Grupos mantêm igualdade exata do JID, sem consulta de contato. Alteração de telefone desabilita a instância e invalida grupos; não redireciona pedidos antigos. Há uma consulta HTTP adicional por envio individual, limitada pelo timeout e tamanho da resposta; nenhuma coluna ou consulta de conteúdo foi adicionada ao banco.

Falha de GET antes do efeito tem até 3 tentativas limitadas. Desconexão confirmada antes do POST termina FALHA, sem esperar reconectar. Timeout, HTTP ambíguo ou recibo inválido após POST terminam INCERTO, sem repetir envio. Uma falha ao persistir resultado deixa a posse como contenção; logs exibem somente ID/código. Não existe reenvio automático por idade.

CREATE reconcilia um timeout consultando a instância pelo identificador estável antes de concluir; nunca faz um segundo POST de criação no mesmo processamento. DELETE só libera a instância após consulta confirmar ausência. Comandos obsoletos/leases vencidas não reexecutam automaticamente. QR precisa ser solicitado novamente após TTL; STATUS atualiza a conexão com identidade verificada.

VALIDATE_MEDIA lê somente objeto privado gerado e confirma tamanho, SHA-256 e assinatura JPEG/PNG antes de READY. Download acontece apenas para validar upload solicitado ou enviar pedido elegível; payload binário não sai do banco em listagens. Grupos usam getParticipants=false, DTO id/nome, limite de bytes/itens, snapshot atômico e geração; a chamada upstream ainda tem custo próprio e não tem paginação.

## Retenção, contenção e recuperação

Manutenção terminaliza atomicamente até 100 intenções PENDENTE vencidas por ciclo, sem envio iniciado ou posse ativa, como FALHA/CONTENT_EXPIRED antes de limpar conteúdo; isso libera a cota sem depender de claims ociosos. O restante das pendentes aguarda o próximo lote com conteúdo preservado. A manutenção em lotes remove QR vencido, snapshots expirados, texto/legenda/referência após 7 dias e histórico após 30 dias, sem apagar conteúdo sob POST com lease válida. Storage é removido pela API e confirmado ausente antes de marcar DELETED; falha mantém o tombstone pendente, com código e próximo instante de tentativa/backoff, e alerta para retry; o estado da mídia só muda para DELETED na confirmação. O ledger técnico da origem não é removido por limpeza de histórico. Custos não foram medidos; a fila e limpeza usam projeções/lotes e grupos não consultam a Evolution a cada pesquisa/página.

Lease expirada em PROCESSANDO vira INCERTO observável e preserva token de coordenação. Um lease SQL não impede POST tardio de processo congelado. Antes de liberar a contenção de um número, o operador precisa parar/identificar a execução antiga e reconciliar o efeito externo. Não definir lease_token=NULL nem repor PENDENTE apenas por tempo. A intervenção do painel não autoriza ignorar contenção física.

Rollback pausa admissões/relay, drena/paralisa o runtime e preserva sessão, vínculos e fila. Não reativar o emissor direto para linhas possivelmente já admitidas. Corrigir o pipeline unificado e retomar as mesmas intenções; reenvio humano é novo pedido vinculado e explicitamente autorizado.

## Verificações locais

- `npm run build` gera somente o cliente Prisma de projeção e compila.
- `npm exec -- tsc -p tsconfig.tests.json` verifica fontes/testes.
- `npm test` usa unitários e HTTPmock, sem PostgreSQL ou Evolution reais.
- `TEST_DATABASE_URL=postgresql://worker_test:...@127.0.0.1:PORT/worker_test npm run test:module:integration` exige fixture local descartável. O teste aplica a migration do checkout ERP irmão; WHATSAPP_MIGRATION_TEST_FILE pode apontar a uma cópia local revisada da migration base; WHATSAPP_CLEANUP_MIGRATION_TEST_FILE permite indicar a terceira migration de coleta. Ambas são aplicadas na fixture antes dos testes. NUNCA usar banco compartilhado ou de produção: o harness destrói o schema whatsapp e tabelas fixture.

O harness legado `npm run test:integration` continua separado. Mocks/build não comprovam rede, implantação, grants Supabase, pareamento ou entrega real.


## Coleta de uploads que concluem tarde

Aplicar também a migration ERP 202612170020_whatsapp_media_cleanup antes deste runtime. A migração cria tombstone técnico mínimo independente da linha de mídia e um trigger de sinalização em storage.objects, sem alterar registros do Storage por SQL. Ele precisa estar instalado/ativo na homologação Supabase; fixtures sem esse schema omitem o hook.

Só caminhos previamente registrados no bucket whatsapp-private entram na coleta. A chegada de um objeto já expirado reabre a pendência e incrementa a revisão, mesmo após remoção da mídia. O runtime usa lease e CAS de token/revisão na confirmação, removendo bytes pela API e confirmando ausência. Evento entre a confirmação de ausência e o commit exige outra coleta. Falhas usam next_attempt/backoff até uma hora; tombstones concluídos não geram novas consultas ao Storage. Não apagar o registro para reaproveitar nomes. A API continua sem conteúdo após sete dias; a fila física de remoção não estende autorização.

TLS com verificação é obrigatório também em development; só NODE_ENV=test com banco localhost usa conexão sem TLS. Configure PG_CA_FILE para CA autorizada quando necessário.

Regressão local de GC, com PostgreSQL descartável na porta 55448 e Storage falso: NODE_ENV=test WHATSAPP_TEST_EMBEDDED_PACKAGE=/private/tmp/whatsapp-postgres-tools/node_modules/embedded-postgres node node_modules/vitest/vitest.mjs run tests/module-media-cleanup.integration.test.ts --pool=forks --maxWorkers=1. A ferramenta precisa já estar preparada; não apontar para produção. O teste verifica PUT tardio, CAS, tombstone sem mídia, nomes não registrados, duas réplicas, backoff e role restrita.


A confirmação após DELETE usa GET /storage/v1/object/info/<bucket>/<path>, com resposta JSON limitada a 16 KiB. Ausência exige code=NoSuchKey e statusCode=404, em HTTP 400 ou 404; não aceitar qualquer erro 400, NoSuchBucket ou AccessDenied. Falhas mantêm o tombstone pendente com backoff. Essa verificação não baixa a imagem.

A API/relay do ERP também requer a migration 202612170030_whatsapp_outbox_admission antes da ativação: aprovação, geração e elegibilidade da origem são validadas atomicamente no aceite. O runtime de envio mantém sua role separada, sem executar essa função nem acessar diretamente public.notification.
