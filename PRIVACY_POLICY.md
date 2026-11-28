# Politica de Privacidade — AGY Browser

Ultima atualizacao: 2026-11-28

Esta Politica de Privacidade descreve como a extensao **AGY Browser** trata informacoes quando instalada no navegador Google Chrome.

## 1. Quais dados sao coletados e tratados
- **Credenciais de acesso da extensao:** Token de API do Painel AGY inserido manualmente pelo usuario nas configuracoes da extensao.
- **Configuracoes e habilidades locais:** Preferencias de modo de seguranca, regras de dominio permitidos/bloqueados, habilidades salvas (`/`) e historico recente de conversas no painel lateral.
- **Conteudo de paginas sob demanda:** Quando — e somente quando — o usuario envia uma mensagem no painel lateral, seleciona uma area da tela ou escolhe uma aba para compartilhar, a extensao extrai o texto visivel, estrutura de elementos ou captura visual necessaria para responder a solicitacao.
- **Anexos enviados pelo usuario:** Arquivos ou imagens selecionados explicitamente pelo usuario no menu `+`.

## 2. Como os dados sao armazenados
- Preferencias, regras, habilidades e historico de conversas sao armazenados localmente no dispositivo do usuario atraves das APIs `chrome.storage.local` e `chrome.storage.session`.
- Nao ha rastreamento continuo de historico de navegacao em segundo plano nem coleta passiva de formularios de senha ou dados bancarios.

## 3. Como os dados sao utilizados e transmitidos
- Os prompts e o contexto de pagina explicitamente compartilhados pelo usuario sao transmitidos exclusivamente via HTTPS para o gateway do **Painel AGY** configurado nas opcoes da extensao, com a unica finalidade de gerar a resposta ou executar a acao solicitada.
- Quando o usuario envia opcionalmente um feedback (positivo/negativo) ou relato legal no menu da resposta, apenas os metadados daquela interacao sao registrados no Painel AGY para melhoria do servico e auditoria de seguranca.

## 4. Protecoes nativas de privacidade e seguranca
- A extensao bloqueia de forma automatica e permanente o acesso a paginas internas do navegador (`chrome://`), dominios bancarios, gateways de pagamento, corretoras financeiras, carteiras cripto e campos sensiveis como senhas, CVV e numeros de cartao.
- Os scripts executados na extensao sao integralmente empacotados localmente conforme as diretrizes do Manifest V3, sem carregamento de codigo remoto.

## 5. Compartilhamento com terceiros
- O AGY Browser **nao vende, aluga nem comercializa** dados de usuarios para anunciantes ou corretores de dados.
- O processamento de inteligencia artificial ocorre apenas nos servicos conectados ao Painel AGY exclusivamente para atender ao comando ativo do usuario.

## 6. Retencao e exclusao pelo usuario
- O usuario pode apagar conversas, habilidades e configuracoes locais a qualquer momento limpando os dados no proprio painel ou desinstalando a extensao do Chrome (o que remove integralmente os dados armazenados em `chrome.storage`).

## 7. Contato
Para duvidas sobre privacidade ou solicitacoes relacionadas aos seus dados, entre em contato pelo e-mail oficial de suporte informado na listagem da Chrome Web Store ou pelo portal `https://app.hubagy.com`.
