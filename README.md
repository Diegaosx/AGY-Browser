# AGY Browser

Extensão Chrome (Manifest V3) com servidor MCP local para automação assistida e autônoma de navegador por agentes de inteligência artificial.

## Arquitetura Planejada

- **Extensão Chrome (MV3)**: Service Worker resiliente, Chrome DevTools Protocol (`chrome.debugger`), Content Scripts para leitura semântica da página e Side Panel nativo para acompanhamento, aprovações e controle de permissões por domínio.
- **Servidor MCP Local**: Ponte segura entre clientes MCP (CLIs, IDEs e agentes) e a extensão rodando no navegador do usuário.
- **Contratos Compartilhados**: Schemas tipados para ferramentas de navegação, leitura de página, interação (`computer` e `form_input`), console, requisições de rede e execução controlada.
