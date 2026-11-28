# Chrome Web Store Listing — AGY Browser

> Last Updated: 2026-11-28

## Store Listing

**Extension Name** [REQUIRED]
AGY Browser

**Short Description** [REQUIRED]
Assistente de IA no painel lateral para ler paginas, automatizar tarefas com seguranca e analisar imagens.

**Detailed Description** [REQUIRED]
O AGY Browser coloca um assistente de inteligencia artificial no painel lateral do navegador para resumir conteudos, comparar informacoes entre abas, analisar trechos da tela e executar fluxos guiados em sites com aprovacao do usuario.

Principais recursos
Painel lateral sempre acessivel enquanto voce navega em qualquer pagina
Leitura inteligente do conteudo visivel para responder perguntas, extrair dados e gerar resumos estruturados
Selecao visual de area da tela e envio de arquivos ou imagens para analise contextual
Compartilhamento seletivo da aba ativa ou de outras guias abertas usando o atalho @ ou o menu de anexos
Habilidades personalizaveis e reutilizaveis acessiveis pelo atalho / para repetir fluxos frequentes
Gerenciamento organizado das abas da automacao em um unico grupo dedicado com limite automatico e reciclagem de abas
Controles rigorosos de seguranca com modos Somente Leitura, Assistido e Autonomo, aprovacao manual antes de interacoes sensiveis e bloqueio permanente de sites bancarios, pagamentos e campos de senha ou cartao

Como usar
1. Clique no icone do AGY Browser na barra do Chrome para abrir o painel lateral.
2. Informe seu token de acesso do Painel AGY nas configuracoes e escolha o modelo de preferencia.
3. Navegue para a pagina desejada, digite sua pergunta ou selecione uma area da tela pelo menu +.
4. Acompanhe cada acao passo a passo e aprove interacoes quando estiver no modo Assistido.

Privacidade e seguranca
Os dados da pagina so sao lidos quando voce inicia uma solicitacao ou envia um anexo explicitamente. Campos de senha, cartoes financeiros e dominios bancarios sao bloqueados por politica interna de protecao.

Suporte
Em caso de duvidas, sugestoes ou relato de falhas, entre em contato pelo suporte oficial do Painel AGY.

**Category** [REQUIRED]
Productivity

**Single Purpose** [REQUIRED]
Assistente de inteligencia artificial no painel lateral para ler paginas, analisar trechos da tela e auxiliar tarefas de navegacao com controle de seguranca do usuario.

**Primary Language** [REQUIRED]
Portugues (Brasil)

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon [REQUIRED] | 128x128 PNG | Temporario (substituir pela logo oficial antes de enviar) | apps/extension/icons/icon-128.png |
| Toolbar Icons | 16x16 / 48x48 PNG | Temporario (substituir antes de enviar) | apps/extension/icons/icon-16.png, icon-48.png |
| Screenshot 1 [REQUIRED] | 1280x800 ou 640x400 | Pendente (capturar antes do envio) | store-assets/screenshot-1-chat.png |
| Screenshot 2 [RECOMMENDED] | 1280x800 ou 640x400 | Pendente | store-assets/screenshot-2-menu-plus.png |
| Screenshot 3 [RECOMMENDED] | 1280x800 ou 640x400 | Pendente | store-assets/screenshot-3-selecao-tela.png |
| Screenshot 4 | 1280x800 ou 640x400 | Pendente | store-assets/screenshot-4-seguranca.png |
| Small Promo Tile [RECOMMENDED] | 440x280 PNG/JPEG | Pendente | store-assets/promo-440x280.png |
| Unlisted Demo Video (Review) [RECOMMENDED] | YouTube link | Pendente (recomendado para aprovar `debugger` e `<all_urls>`) | — |

### Screenshot Notes
- Screenshot 1: Painel lateral aberto exibindo resumo estruturado com fontes e cards visuais.
- Screenshot 2: Menu `+` aberto mostrando guias compartilhadas, Selecionar na tela e Enviar arquivos.
- Screenshot 3: Selecao interativa de area em uma pagina com previa em miniatura no compositor.
- Screenshot 4: Aba Seguranca mostrando os modos (Somente leitura / Assistido / Autonomo) e regras de dominio.

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| `sidePanel` | permissions | Exibe a interface principal do assistente de IA na barra lateral do Chrome junto as paginas abertas pelo usuario. |
| `tabs` | permissions | Permite identificar titulo/URL da guia ativa, listar guias abertas compartilhaveis escolhidas pelo usuario, navegar entre paginas e reutilizar ou fechar abas criadas em fluxos automatizados. |
| `tabGroups` | permissions | Agrupa e reutiliza as abas abertas pelo assistente em um unico grupo dedicado ("AGY Browser") com limite maximo de 3 abas, evitando desorganizar as guias pessoais do usuario. |
| `scripting` | permissions | Injeta sob demanda o script de leitura semantica e selecao visual de area apenas em paginas nao restritas quando o usuario inicia uma solicitacao. |
| `storage` | permissions | Salva localmente configuracoes, token de acesso configurado pelo usuario, historico recente de conversas, habilidades salvas e estado da sessao em `chrome.storage.local` e `chrome.storage.session`. |
| `alarms` | permissions | Agenda verificacoes periodicas leves de reconexao quando o usuario ativa opcionalmente a ponte local de integracao. |
| `debugger` | permissions | Permite simular cliques, digitacao, rolagem e capturar screenshots fiéis da aba autorizada quando o usuario aciona tarefas interativas ou inspecao visual no painel. Nunca e usado em paginas internas do navegador, bancos ou campos de senha. |
| `nativeMessaging` | permissions | Permite comunicacao opcional com cliente local instalado pelo proprio usuario desenvolvedor. (Nota de revisao: caso a versao publica da loja atenda apenas usuarios conectados via nuvem ao Painel AGY, considere remover `nativeMessaging` antes da submissao para agilizar a aprovacao.) |
| `<all_urls>` | host_permissions | Como assistente universal de navegacao, precisa atuar em qualquer site escolhido pelo usuario (documentacoes, paineis SaaS, pesquisas, e-commerce publico), respeitando bloqueio permanente de bancos, pagamentos, protocolos internos e campos sensiveis. |

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** Yes

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|-----------|-----------|------------------------|---------|---------------------------|
| Personally identifiable info | No | No | Nao coleta nome, CPF ou endereco pela extensao | No |
| Health info | No | No | Nao aplicavel | No |
| Financial info | No | No | Campos de cartao e sites financeiros sao bloqueados | No |
| Authentication info | Yes (Token API do usuario) | Yes (apenas para autenticar no gateway configurado) | Autenticacao da conta do usuario no Painel AGY | No |
| Personal communications | Optional (somente se o usuario compartilhar guia aberta com texto visivel) | Yes (para processar a pergunta solicitada pelo usuario) | Analise sob demanda do usuario | Processado pelo servidor configurado pelo usuario (Painel AGY) |
| Location | No | No | Nao coletado | No |
| Web history | No | No | Nao monitora historico de navegacao em segundo plano; apenas envia URL/texto da aba quando acionado explicitamente | No |
| User activity | Yes (acoes disparadas manualmente no painel e logs locais de auditoria) | Somente feedbacks/relatos enviados pelo usuario | Funcionamento do assistente e suporte a relatos | No |
| Website content | Yes (sob demanda, texto/elementos ou captura visual da aba autorizada) | Yes (ao servidor do Painel AGY configurado pelo usuario) | Responder perguntas e executar acoes solicitadas pelo usuario | Processado pelos provedores de IA via Painel AGY sob solicitacao direta do usuario |

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

## Privacy Policy

**Privacy Policy URL** [REQUIRED]
Hospedar o conteudo de `PRIVACY_POLICY.md` em URL HTTPS publica definitiva (ex: `https://app.hubagy.com/privacidade` ou pagina estatica institucional) antes da submissao.

## Distribution

**Visibility**: Iniciar em `Unlisted` (Recomendado para validacao inicial com clientes) e migrar para `Public` apos aprovacao.
**Regions**: All regions

## Developer Info

**Publisher Name** [REQUIRED]: Preencher com razao social ou nome oficial do publicador no Chrome Developer Dashboard.
**Contact Email** [REQUIRED]: Preencher com e-mail monitorado da empresa.
**Support URL / Email** [RECOMMENDED]: `https://app.hubagy.com`
**Homepage URL** [RECOMMENDED]: `https://app.hubagy.com`

## Version History

| Version | Date | Changes | Status |
|---------|------|---------|--------|
| 0.5.8 | 2026-11-29 | Fase 1 do tunel WebSocket na nuvem vinculado a conta do Painel AGY com indicador de presenca online | Draft |
| 0.5.7 | 2026-11-28 | Streaming ao vivo de etapas (status_step / agy_status) e timeline de execucao no Side Panel igual ao Painel AGY | Archive |
| 0.5.6 | 2026-11-28 | Clareza visual na interface sobre nao realizar login, descarte imediato de senhas e bloqueio de bancos/exclusoes | Archive |
| 0.5.5 | 2026-11-28 | Bloqueio estrito de login/autenticacao e exclusao imediata de senhas/credenciais informadas | Archive |
| 0.5.4 | 2026-11-28 | Blindagem movendo prompt proprietario para o backend Painel AGY, minificacao de producao no build e preparacao para Chrome Web Store | Archive |
| 0.5.3 | 2026-11-28 | Visao computacional multimodal comprimida para screenshots, regioes e imagens | Archive |
| 0.5.2 | 2026-11-28 | Leitura DOM profunda (Shadow DOM, iframes, switches, filtro query) | Archive |
| 0.5.1 | 2026-11-28 | Grupo unico AGY Browser, teto de 3 abas e reciclagem anti-vazamento | Archive |
| 0.5.0 | 2026-11-28 | Menu + estilo Gemini, guias com @, Selecionar na tela, anexos e /habilidades | Archive |

## Review Notes

### Checklist antes de clicar em "Submit for review"
- Substituir `apps/extension/icons/icon-16.png`, `icon-48.png` e `icon-128.png` pela identidade visual final.
- Capturar 1 a 4 screenshots em 1280x800 usando a extensao real com os novos icones.
- Publicar `PRIVACY_POLICY.md` em URL HTTPS valida (retornando HTTP 200).
- Confirmar no ZIP de upload apenas o conteudo compilado de `apps/extension/dist/` (sem `.git`, `node_modules`, `.map`, `CHROMEWEBSTORE.md` ou `PRIVACY_POLICY.md`).
- Avaliar remocao de `nativeMessaging` do `manifest.json` caso usuarios da loja usem apenas a integracao direta via HTTPS com o Painel AGY.
