export type ToolRiskLevel = 'read' | 'interact' | 'navigate';

export interface ToolDefinition {
  name: string;
  description: string;
  risk: ToolRiskLevel;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const AGY_TOOLS: ToolDefinition[] = [
  {
    name: 'tabs_context',
    description: 'Lista as abas do grupo HubAgy (e o workingTabId ativo da tarefa) na janela atual, alem da aba ativa do usuario para referencia, omitindo abas internas ou bloqueadas por politica.',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        currentWindowOnly: { type: 'boolean', description: 'Se true, lista apenas a janela atual (padrao true).' },
        includeAllTabs: { type: 'boolean', description: 'Se true, inclui outras abas nao restritas da janela (padrao false).' }
      }
    }
  },
  {
    name: 'tabs_create',
    description:
      'Abre uma nova aba silenciosa em segundo plano (active=false por padrao) no grupo unico HubAgy (maximo 4 abas no pool) ou reutiliza uma aba operaria existente quando reuse=true ou quando o pool atingir o limite.',
    risk: 'navigate',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL inicial (padrao about:blank).' },
        active: { type: 'boolean', description: 'Se deve focar a nova aba (padrao false para nao interromper o usuario).' },
        group: { type: 'boolean', description: 'Se deve agrupar no Tab Group unico HubAgy (padrao true).' },
        reuse: {
          type: 'boolean',
          description: 'Se true, navega reutilizando uma aba operaria existente em vez de abrir mais uma.'
        }
      }
    }
  },
  {
    name: 'tabs_close',
    description: 'Fecha uma ou mais abas pelo tabId ou lista tabIds.',
    risk: 'interact',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'ID da aba a fechar.' },
        tabIds: {
          type: 'array',
          items: { type: 'number' },
          description: 'Lista opcional de tabIds para fechar em lote.'
        }
      }
    }
  },
  {
    name: 'navigate',
    description: 'Navega a aba alvo para uma URL ou executa back, forward ou reload.',
    risk: 'navigate',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'ID da aba no grupo HubAgy (usa workingTabId do grupo se omitido).' },
        url: { type: 'string', description: 'URL de destino (https://...).' },
        action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'], description: 'Acao de navegacao.' }
      }
    }
  },
  {
    name: 'read_page',
    description:
      'Extrai arvore semantica compacta da pagina (incluindo Shadow DOM, iframes do mesmo dominio, modais, switches e botoes modernos) com ref_id estavel (e1, e2...) e coordenadas exatas.',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'ID da aba no grupo HubAgy (usa workingTabId do grupo se omitido).' },
        interactiveOnly: { type: 'boolean', description: 'Se true, retorna apenas elementos interativos.' },
        inViewportOnly: {
          type: 'boolean',
          description: 'Se true, retorna apenas elementos atualmente visiveis dentro da viewport.'
        },
        query: {
          type: 'string',
          description: 'Filtro textual opcional para localizar botoes, inputs ou secoes especificas (ex: "URI", "OAuth", "Salvar").'
        },
        maxElements: { type: 'number', description: 'Limite maximo de elementos retornados (padrao 220).' }
      }
    }
  },
  {
    name: 'get_page_text',
    description: 'Extrai o texto principal e legivel da pagina sem ruido de HTML.',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'ID da aba no grupo HubAgy (usa workingTabId do grupo se omitido).' },
        maxChars: { type: 'number', description: 'Limite de caracteres (padrao 15000).' }
      }
    }
  },
  {
    name: 'screenshot',
    description: 'Captura screenshot PNG ou JPEG da aba visivel em base64 (data URL) para analise visual.',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'ID da aba no grupo HubAgy (usa workingTabId do grupo se omitido).' },
        fullPage: { type: 'boolean', description: 'Captura pagina inteira via CDP quando suportado.' },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'Formato da imagem (padrao png; use jpeg para ~5-8x menos bytes).' },
        quality: { type: 'number', description: 'Qualidade JPEG (30 a 100, padrao 80 quando format=jpeg).' }
      }
    }
  },
  {
    name: 'computer',
    description: 'Executa acoes reais de mouse e teclado via Chrome DevTools Protocol (click, double_click, right_click, hover, type, press_key, scroll). Pode usar ref_id ou coordenadas x,y.',
    risk: 'interact',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'ID da aba no grupo HubAgy (usa workingTabId do grupo se omitido).' },
        action: {
          type: 'string',
          enum: ['click', 'double_click', 'right_click', 'hover', 'type', 'press_key', 'scroll'],
          description: 'Tipo de acao de entrada.'
        },
        refId: { type: 'string', description: 'ref_id retornado por read_page (ex: e12).' },
        x: { type: 'number', description: 'Coordenada X na viewport.' },
        y: { type: 'number', description: 'Coordenada Y na viewport.' },
        text: { type: 'string', description: 'Texto para action=type.' },
        key: { type: 'string', description: 'Tecla para action=press_key (Enter, Tab, Escape, ArrowDown, etc).' },
        deltaY: { type: 'number', description: 'Deslocamento vertical em pixels para action=scroll.' }
      },
      required: ['action']
    }
  },
  {
    name: 'form_input',
    description: 'Preenche campo de formulario (input, textarea, select, checkbox, radio) identificado por ref_id de forma compativel com React/Vue/DOM nativo.',
    risk: 'interact',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'ID da aba no grupo HubAgy (usa workingTabId do grupo se omitido).' },
        refId: { type: 'string', description: 'ref_id do campo retornado por read_page.' },
        value: { type: ['string', 'boolean'], description: 'Valor a preencher ou estado booleano para checkbox.' },
        submit: { type: 'boolean', description: 'Se true, envia Enter ou submit apos preencher.' }
      },
      required: ['refId', 'value']
    }
  },
  {
    name: 'transcribe_video',
    description:
      'Extrai a transcricao completa com timestamps [MM:SS] de videos longos ou curtos (YouTube, Shorts, Instagram Reels, TikTok, Vimeo, Loom ou HTML5 video), combinando legendas/transcricao da sessao do navegador e STT em nuvem.',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'ID da aba do video (usa aba ativa se omitido).' },
        url: { type: 'string', description: 'URL opcional do video.' },
        language: { type: 'string', description: 'Idioma preferencial (padrao "pt").' },
        startSeconds: { type: 'number', description: 'Segundo inicial opcional para paginacao.' },
        endSeconds: { type: 'number', description: 'Segundo final opcional.' },
        query: { type: 'string', description: 'Filtro opcional de busca dentro da transcricao.' },
        maxChars: { type: 'number', description: 'Limite maximo de caracteres (padrao 90000, max 150000).' }
      }
    }
  }
];

export const TOOL_RISK_MAP: Record<string, ToolRiskLevel> = Object.fromEntries(
  AGY_TOOLS.map((tool) => [tool.name, tool.risk])
);
