# AGY Browser

Extensao Chrome (Manifest V3) com Side Panel integrado ao **Painel AGY** (Antigravity) e ponte **MCP hibrida** (WebSocket local autenticado + suporte a Native Messaging) via Chrome DevTools Protocol (`chrome.debugger`).

## Estrutura do Monorepo

- `packages/shared`: Schemas de ferramentas MCP (`AGY_TOOLS`), engine de politica por dominio (`allow` / `ask` / `block`) e contratos RPC.
- `packages/mcp-server`: Servidor MCP (`stdio`) com daemon WebSocket local em `127.0.0.1:17345`, token de pareamento automatico e adaptador Native Messaging.
- `apps/extension`: Extensao Chrome Manifest V3 com Service Worker resiliente, CDP Manager, Content Script de leitura semantica e Side Panel com loop de agente conectado ao Painel AGY.

## Como Construir e Testar

```bash
npm install
npm run build
npm run typecheck
npm test
```

## Como Carregar no Chrome

1. Abra `chrome://extensions` e ative o **Modo do desenvolvedor**.
2. Clique em **Carregar sem compactacao** e selecione a pasta `apps/extension/dist`.
3. Clique no icone do **AGY Browser** na barra do Chrome para abrir o **Side Panel**.
4. Na aba **Painel AGY**, mantenha a URL publica padrao (`https://app.hubagy.com`), cole sua chave gerada na aba **SDK & Gateway de Inferencia para IDEs** (`agy_ide_live_...` ou `mcp_live_...`), clique em **Testar e Carregar Modelos** e depois **Salvar Credenciais**.

## Como Conectar Clientes MCP Externos (Opcional - Modo Hibrido)

Inicie o servidor MCP local (ou configure no seu cliente MCP via `stdio`):

```bash
node packages/mcp-server/dist/index.js
```

Para consultar o token de pareamento salvo localmente:

```bash
node packages/mcp-server/dist/index.js --show-token
```

Cole o token na aba **Politicas & Ponte** do Side Panel e clique em **Salvar Ponte**.
