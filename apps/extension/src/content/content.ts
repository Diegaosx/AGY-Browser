interface ExtractedElement {
  refId: string;
  tag: string;
  role: string;
  type?: string;
  text: string;
  label?: string;
  placeholder?: string;
  value?: string;
  href?: string;
  state?: {
    checked?: boolean;
    expanded?: boolean;
    selected?: boolean;
    disabled?: boolean;
  };
  inShadow?: boolean;
  inIframe?: boolean;
  rect: { x: number; y: number; width: number; height: number };
}

interface DomRootEntry {
  root: Document | ShadowRoot;
  inShadow: boolean;
  inIframe: boolean;
}

const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'textarea',
  'select',
  '[role="button"]',
  '[role="link"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="combobox"]',
  '[role="option"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="tab"]',
  '[role="treeitem"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[aria-haspopup]',
  '[aria-expanded]',
  '[tabindex="0"]',
  '[onclick]',
  '[contenteditable]:not([contenteditable="false"])',
  'summary'
].join(',');

function normalizeFold(value: string): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

let nextRefCounter = 1;
const refElementMap = new Map<string, HTMLElement>();
const INDICATOR_ID = 'agy-browser-active-indicator';

function getElementViewportRect(el: HTMLElement): DOMRect {
  const rect = el.getBoundingClientRect();
  let offsetX = 0;
  let offsetY = 0;
  let win: Window | null = el.ownerDocument?.defaultView || window;

  try {
    while (win && win !== window && win.frameElement) {
      const frameRect = win.frameElement.getBoundingClientRect();
      offsetX += frameRect.left;
      offsetY += frameRect.top;
      win = win.parent;
    }
  } catch {
    // Iframe cross-origin nao acessivel.
  }

  if (offsetX === 0 && offsetY === 0) return rect;
  return new DOMRect(rect.left + offsetX, rect.top + offsetY, rect.width, rect.height);
}

function isVisible(el: HTMLElement): boolean {
  if (el.getAttribute('aria-hidden') === 'true') return false;
  const view = el.ownerDocument?.defaultView || window;
  const style = view.getComputedStyle(el);
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    Number(style.opacity) === 0 ||
    style.fontSize === '0px'
  ) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1;
}

function isInsideViewport(rect: DOMRect): boolean {
  return rect.bottom >= 0 && rect.top <= window.innerHeight && rect.right >= 0 && rect.left <= window.innerWidth;
}

function getOrAssignRefId(el: HTMLElement): string {
  const existing = el.getAttribute('data-agy-ref');
  if (existing) {
    refElementMap.set(existing, el);
    return existing;
  }
  const refId = `e${nextRefCounter++}`;
  el.setAttribute('data-agy-ref', refId);
  refElementMap.set(refId, el);
  return refId;
}

function collectDomRoots(maxRoots = 120): DomRootEntry[] {
  const roots: DomRootEntry[] = [];
  const queue: DomRootEntry[] = [{ root: document, inShadow: false, inIframe: false }];
  const visited = new Set<Document | ShadowRoot>([document]);

  while (queue.length > 0 && roots.length < maxRoots) {
    const current = queue.shift()!;
    roots.push(current);

    let allNodes: Element[] = [];
    try {
      allNodes = Array.from(current.root.querySelectorAll('*'));
    } catch {
      continue;
    }

    for (const node of allNodes) {
      if (node instanceof HTMLElement && node.shadowRoot && !visited.has(node.shadowRoot)) {
        visited.add(node.shadowRoot);
        queue.push({ root: node.shadowRoot, inShadow: true, inIframe: current.inIframe });
      }
      if (node instanceof HTMLIFrameElement) {
        try {
          const doc = node.contentDocument;
          if (doc && !visited.has(doc) && isVisible(node)) {
            visited.add(doc);
            queue.push({ root: doc, inShadow: current.inShadow, inIframe: true });
          }
        } catch {
          // Iframe cross-origin bloqueado por SOP.
        }
      }
      if (roots.length + queue.length >= maxRoots) break;
    }
  }

  return roots;
}

function resolveLabel(el: HTMLElement): string | undefined {
  const doc = el.ownerDocument || document;
  const rootNode = el.getRootNode() as Document | ShadowRoot;

  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel?.trim()) return ariaLabel.trim();

  const ariaLabelledBy = el.getAttribute('aria-labelledby');
  if (ariaLabelledBy) {
    const labelText = ariaLabelledBy
      .split(/\s+/)
      .map((id) => {
        const target =
          (typeof (rootNode as ShadowRoot).getElementById === 'function'
            ? (rootNode as ShadowRoot).getElementById(id)
            : null) || doc.getElementById(id);
        return target?.innerText?.trim() || target?.textContent?.trim() || '';
      })
      .filter(Boolean)
      .join(' ');
    if (labelText) return labelText;
  }

  for (const attr of ['title', 'data-tooltip', 'data-tooltip-content', 'data-original-title']) {
    const val = el.getAttribute(attr);
    if (val?.trim()) return val.trim();
  }

  const id = el.id;
  if (id) {
    const escaped = CSS.escape(id);
    const label =
      (rootNode.querySelector(`label[for="${escaped}"]`) as HTMLElement | null) ||
      (doc.querySelector(`label[for="${escaped}"]`) as HTMLElement | null);
    if (label?.innerText?.trim()) return label.innerText.trim();
  }

  const parentLabel = el.closest('label');
  if (parentLabel?.innerText?.trim()) return parentLabel.innerText.trim();

  // Icones SVG ou botoes apenas com icone / imagem interna.
  const nestedIcon = el.querySelector('svg title, svg[aria-label], [aria-label], img[alt]');
  if (nestedIcon) {
    const nestedText =
      nestedIcon.getAttribute('aria-label') ||
      nestedIcon.getAttribute('alt') ||
      nestedIcon.textContent ||
      '';
    if (nestedText.trim()) return nestedText.trim();
  }

  const testId = el.getAttribute('data-testid') || el.getAttribute('name');
  if (testId?.trim()) return testId.trim();

  return undefined;
}

function readElementState(el: HTMLElement): ExtractedElement['state'] | undefined {
  const state: NonNullable<ExtractedElement['state']> = {};
  let hasState = false;

  if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
    state.checked = el.checked;
    hasState = true;
  } else {
    const ariaChecked = el.getAttribute('aria-checked');
    if (ariaChecked === 'true' || ariaChecked === 'false') {
      state.checked = ariaChecked === 'true';
      hasState = true;
    }
  }

  const ariaExpanded = el.getAttribute('aria-expanded');
  if (ariaExpanded === 'true' || ariaExpanded === 'false') {
    state.expanded = ariaExpanded === 'true';
    hasState = true;
  }

  const ariaSelected = el.getAttribute('aria-selected');
  if (ariaSelected === 'true') {
    state.selected = true;
    hasState = true;
  }

  if (
    (el instanceof HTMLButtonElement ||
      el instanceof HTMLInputElement ||
      el instanceof HTMLSelectElement ||
      el instanceof HTMLTextAreaElement) &&
    el.disabled
  ) {
    state.disabled = true;
    hasState = true;
  } else if (el.getAttribute('aria-disabled') === 'true') {
    state.disabled = true;
    hasState = true;
  }

  return hasState ? state : undefined;
}

interface ReadPageOptions {
  interactiveOnly?: boolean;
  inViewportOnly?: boolean;
  query?: string;
  maxElements?: number;
}

function isInsidePrimaryArea(el: HTMLElement): boolean {
  return Boolean(el.closest('main, [role="main"], article'));
}

function readPageTree(options: ReadPageOptions = {}) {
  const interactiveOnly = Boolean(options.interactiveOnly);
  const inViewportOnly = Boolean(options.inViewportOnly);
  const maxElements = Math.max(10, Math.min(Number(options.maxElements || 220), 500));
  const queryTerms = normalizeFold(options.query || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const roots = collectDomRoots();
  const seen = new Set<HTMLElement>();
  const dialogNodes: Array<{ el: HTMLElement; meta: DomRootEntry }> = [];
  const mainViewportNodes: Array<{ el: HTMLElement; meta: DomRootEntry }> = [];
  const otherViewportNodes: Array<{ el: HTMLElement; meta: DomRootEntry }> = [];
  const mainOffscreenNodes: Array<{ el: HTMLElement; meta: DomRootEntry }> = [];
  const otherOffscreenNodes: Array<{ el: HTMLElement; meta: DomRootEntry }> = [];
  const structuralNodes: Array<{ el: HTMLElement; meta: DomRootEntry }> = [];

  for (const rootEntry of roots) {
    // 1. Modais, menus e listboxes abertos tem prioridade maxima.
    const overlays = Array.from(
      rootEntry.root.querySelectorAll<HTMLElement>(
        '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="listbox"]'
      )
    ).filter(isVisible);

    for (const overlay of overlays) {
      for (const el of overlay.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR)) {
        if (!seen.has(el) && isVisible(el)) {
          seen.add(el);
          dialogNodes.push({ el, meta: rootEntry });
        }
      }
    }

    // 2. Demais controles interativos, priorizando area principal (<main>) visivel antes de menus laterais.
    for (const el of rootEntry.root.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR)) {
      if (seen.has(el) || !isVisible(el)) continue;
      seen.add(el);
      const rect = getElementViewportRect(el);
      const inMain = isInsidePrimaryArea(el);
      if (isInsideViewport(rect)) {
        if (inMain) mainViewportNodes.push({ el, meta: rootEntry });
        else otherViewportNodes.push({ el, meta: rootEntry });
      } else if (!inViewportOnly) {
        if (inMain) mainOffscreenNodes.push({ el, meta: rootEntry });
        else otherOffscreenNodes.push({ el, meta: rootEntry });
      }
    }

    // 3. Conteudo estrutural apenas se interactiveOnly for false.
    if (!interactiveOnly) {
      for (const el of rootEntry.root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, p, legend')) {
        if (seen.has(el) || !isVisible(el)) continue;
        seen.add(el);
        structuralNodes.push({ el, meta: rootEntry });
      }
    }
  }

  const orderedCandidates = [
    ...dialogNodes,
    ...mainViewportNodes,
    ...otherViewportNodes,
    ...mainOffscreenNodes,
    ...otherOffscreenNodes,
    ...structuralNodes
  ];

  const collected: Array<{ item: ExtractedElement; haystack: string; matchedTerms: number }> = [];

  for (const { el, meta } of orderedCandidates) {
    if (!isVisible(el)) continue;

    const rect = getElementViewportRect(el);
    if (inViewportOnly && !isInsideViewport(rect)) continue;

    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || tag;
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    const label = resolveLabel(el);
    const placeholder =
      'placeholder' in el && typeof (el as HTMLInputElement).placeholder === 'string'
        ? (el as HTMLInputElement).placeholder.slice(0, 100)
        : undefined;

    let value: string | undefined;
    let inputType: string | undefined;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      if (el instanceof HTMLInputElement) {
        inputType = el.type;
        if (el.type === 'checkbox' || el.type === 'radio') {
          value = String(el.checked);
        } else if (el.type !== 'password') {
          value = el.value.slice(0, 120);
        }
      } else {
        value = el.value.slice(0, 120);
      }
    }
    const href = el instanceof HTMLAnchorElement && el.href ? el.href.slice(0, 200) : undefined;

    if (!interactiveOnly && !text && !label && tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
      continue;
    }

    const haystack = normalizeFold([text, label, placeholder, value, href, role, tag, el.id].filter(Boolean).join(' '));
    const matchedTerms =
      queryTerms.length > 0 ? queryTerms.filter((term) => haystack.includes(term)).length : 0;

    if (queryTerms.length > 0 && matchedTerms === 0) {
      continue;
    }

    const refId = getOrAssignRefId(el);
    const state = readElementState(el);

    const item: ExtractedElement = {
      refId,
      tag,
      role,
      text,
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      }
    };

    if (inputType) item.type = inputType;
    if (label) item.label = label.slice(0, 100);
    if (placeholder) item.placeholder = placeholder;
    if (value !== undefined && value !== '') item.value = value;
    if (href) item.href = href;
    if (state) item.state = state;
    if (meta.inShadow) item.inShadow = true;
    if (meta.inIframe) item.inIframe = true;

    collected.push({ item, haystack, matchedTerms });
  }

  let matchedEntries =
    queryTerms.length > 0
      ? collected.filter((c) => c.matchedTerms === queryTerms.length)
      : collected;
  let partialMatch = false;

  // Evita retorno "0 elementos" em buscas multi-termo quando apenas parte dos termos aparece na UI.
  if (queryTerms.length > 1 && matchedEntries.length === 0 && collected.length > 0) {
    partialMatch = true;
    matchedEntries = [...collected]
      .sort((a, b) => b.matchedTerms - a.matchedTerms)
      .slice(0, Math.min(maxElements, 30));
  }

  const totalMatched = matchedEntries.length;
  const elements = matchedEntries.slice(0, maxElements).map((c) => c.item);

  const scrollHeight = Math.max(document.documentElement.scrollHeight || 0, document.body?.scrollHeight || 0);
  return {
    title: document.title,
    url: location.href,
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      scrollHeight,
      canScrollDown: window.scrollY + window.innerHeight < scrollHeight - 20
    },
    elementCount: elements.length,
    totalMatched,
    truncated: totalMatched > elements.length,
    ...(partialMatch ? { partialMatch: true } : {}),
    shadowAndIframeRootsScanned: roots.length,
    elements
  };
}

function getPageText(maxChars = 15000) {
  const root = (document.querySelector('main, article, [role="main"]') as HTMLElement | null) || document.body;
  const parts: string[] = [];
  const mainText = (root?.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
  if (mainText) parts.push(mainText);

  // Inclui modais abertos fora de <main> e iframes acessiveis do mesmo dominio.
  for (const entry of collectDomRoots(30)) {
    if (entry.root === document) continue;
    const bodyEl =
      entry.root instanceof Document ? entry.root.body : (entry.root.host as HTMLElement | null);
    const subText = (bodyEl?.innerText || entry.root.textContent || '').replace(/\s+/g, ' ').trim();
    if (subText && !mainText.includes(subText.slice(0, 60))) {
      parts.push(subText);
    }
  }

  const text = parts.join('\n\n').trim();
  const ytId = extractYoutubeVideoId(location.href);
  const hasVideo = Boolean(ytId || document.querySelector('video'));
  return {
    title: document.title,
    url: location.href,
    truncated: text.length > maxChars,
    ...(hasVideo
      ? {
          hasVideo: true,
          videoTranscriptHint:
            'Pagina de video detectada: use a ferramenta transcribe_video para obter a transcricao completa do inicio ao fim com timestamps.'
        }
      : {}),
    text: text.slice(0, maxChars)
  };
}

interface TranscriptCue {
  start: number;
  dur: number;
  text: string;
}

interface ExtractVideoTranscriptOptions {
  url?: string;
  language?: string;
  startSeconds?: number;
  endSeconds?: number;
  query?: string;
  maxChars?: number;
}

function extractYoutubeVideoId(rawUrl?: string): string {
  if (!rawUrl) return '';
  const m = String(rawUrl).match(
    /(?:youtube\.com\/watch\?.*?v=|youtu\.be\/|youtube\.com\/shorts\/|youtube\.com\/embed\/|youtube\.com\/live\/)([A-Za-z0-9_-]{11})/i
  );
  return m?.[1] || '';
}

function formatVideoTimestamp(sec: number): string {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function parseClockTimestamp(raw: string): number {
  const clean = String(raw || '').trim().replace(',', '.');
  const parts = clean.split(':').map((p) => Number(p) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function decodeHtmlText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function extractBalancedJson(source: string, marker: string, openChar: '{' | '[' = '{'): unknown | null {
  const idx = source.indexOf(marker);
  if (idx < 0) return null;
  const closeChar = openChar === '{' ? '}' : ']';
  const start = source.indexOf(openChar, idx + marker.length);
  if (start < 0) return null;

  let depth = 0;
  let inStr = false;
  let escaped = false;

  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function parseYoutubeCaptionPayload(rawBody: string): TranscriptCue[] {
  const trimmed = String(rawBody || '').trim();
  if (!trimmed) return [];

  // 1. Formato JSON3 do YouTube
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        events?: Array<{ tStartMs?: number; dDurationMs?: number; segs?: Array<{ utf8?: string }> }>;
      };
      const cues: TranscriptCue[] = [];
      for (const ev of parsed.events || []) {
        if (!Array.isArray(ev?.segs)) continue;
        const txt = ev.segs
          .map((s) => String(s?.utf8 || ''))
          .join('')
          .replace(/\s+/g, ' ')
          .trim();
        if (!txt) continue;
        cues.push({
          start: Math.max(0, Number(ev.tStartMs || 0) / 1000),
          dur: Math.max(0, Number(ev.dDurationMs || 0) / 1000),
          text: txt
        });
      }
      if (cues.length > 0) return cues;
    } catch {
      // Continua para fallback XML.
    }
  }

  // 2. Formato XML srv3 (<p t="1230" d="4500">...</p>) ou srv1 (<text start="1.23" dur="4.5">...</text>)
  const cues: TranscriptCue[] = [];
  const pRegex = /<p\b[^>]*\bt="(\d+)"[^>]*?(?:\bd="(\d+)")?[^>]*>([\s\S]*?)<\/p>/gi;
  let m: RegExpExecArray | null;
  while ((m = pRegex.exec(trimmed)) !== null) {
    const txt = decodeHtmlText(m[3]);
    if (!txt) continue;
    cues.push({
      start: Number(m[1] || 0) / 1000,
      dur: Number(m[2] || 0) / 1000,
      text: txt
    });
  }
  if (cues.length > 0) return cues;

  const textRegex = /<text\b[^>]*\bstart="([\d.]+)"[^>]*?(?:\bdur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/gi;
  while ((m = textRegex.exec(trimmed)) !== null) {
    const txt = decodeHtmlText(m[3]);
    if (!txt) continue;
    cues.push({
      start: Number(m[1] || 0),
      dur: Number(m[2] || 0),
      text: txt
    });
  }
  return cues;
}

function parseWebVttOrSrt(rawBody: string): TranscriptCue[] {
  const lines = String(rawBody || '').replace(/\r\n/g, '\n').split('\n');
  const cues: TranscriptCue[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    const arrowIdx = line.indexOf('-->');
    if (arrowIdx > 0) {
      const startPart = line.slice(0, arrowIdx).trim().split(/\s+/)[0];
      const endPart = line.slice(arrowIdx + 3).trim().split(/\s+/)[0];
      const start = parseClockTimestamp(startPart);
      const end = parseClockTimestamp(endPart);
      i++;
      const textLines: string[] = [];
      while (i < lines.length && lines[i].trim() !== '') {
        textLines.push(lines[i].trim());
        i++;
      }
      const txt = decodeHtmlText(textLines.join(' '));
      if (txt) {
        cues.push({ start, dur: Math.max(0, end - start), text: txt });
      }
    }
    i++;
  }
  return cues;
}

function extractInnertubeText(value: unknown): string {
  if (!value) return '';
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  if (typeof value !== 'object') return '';
  const obj = value as { content?: string; simpleText?: string; runs?: Array<{ text?: string }> };
  return (
    obj.content ||
    obj.simpleText ||
    (Array.isArray(obj.runs) ? obj.runs.map((r) => r?.text || '').join('') : '')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function collectInnertubeTranscriptSegments(node: unknown, out: TranscriptCue[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectInnertubeTranscriptSegments(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (obj.transcriptSegmentRenderer && typeof obj.transcriptSegmentRenderer === 'object') {
    const seg = obj.transcriptSegmentRenderer as {
      startMs?: string | number;
      endMs?: string | number;
      snippet?: unknown;
    };
    const startMs = Number(seg.startMs || 0);
    const endMs = Number(seg.endMs || startMs);
    const txt = extractInnertubeText(seg.snippet);
    if (txt) {
      out.push({
        start: Math.max(0, startMs / 1000),
        dur: Math.max(0, (endMs - startMs) / 1000),
        text: txt
      });
    }
    return;
  }
  if (obj.macroMarkersPanelItemViewModel && typeof obj.macroMarkersPanelItemViewModel === 'object') {
    const vm = obj.macroMarkersPanelItemViewModel as Record<string, unknown>;
    const startMsRaw =
      vm.timeRangeStartMillis ??
      vm.startMs ??
      (vm.onTap as { innertubeCommand?: { watchEndpoint?: { startTimeSeconds?: number }; seekCommand?: { startTimeMs?: number } } } | undefined)
        ?.innertubeCommand?.seekCommand?.startTimeMs;
    const startSecWatch = (
      vm.onTap as { innertubeCommand?: { watchEndpoint?: { startTimeSeconds?: number } } } | undefined
    )?.innertubeCommand?.watchEndpoint?.startTimeSeconds;
    const tsLabel = extractInnertubeText(vm.timestampText ?? vm.startTimeText);
    const txt = extractInnertubeText(vm.snippet ?? vm.subtitle ?? vm.primaryText ?? vm.text);
    if (txt && (startMsRaw !== undefined || startSecWatch !== undefined || tsLabel)) {
      const startSec =
        startMsRaw !== undefined
          ? Math.max(0, Number(startMsRaw) / 1000)
          : startSecWatch !== undefined
            ? Math.max(0, Number(startSecWatch))
            : parseClockTimestamp(tsLabel);
      out.push({ start: startSec, dur: 0, text: txt });
      return;
    }
  }
  for (const val of Object.values(obj)) {
    collectInnertubeTranscriptSegments(val, out);
  }
}

function parseYoutubeTranscriptDomNode(node: HTMLElement): TranscriptCue | null {
  const legacyTs = (node.querySelector<HTMLElement>('.segment-timestamp')?.textContent || '').trim();
  const legacyTxt = (node.querySelector<HTMLElement>('.segment-text')?.textContent || '').replace(/\s+/g, ' ').trim();
  if (legacyTxt) {
    return {
      start: parseClockTimestamp(legacyTs),
      dur: 0,
      text: legacyTxt
    };
  }

  // Novo DOM do YouTube (macro-markers-panel-item-view-model / transcript-segment-view-model)
  const rawVisible = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
  if (!rawVisible) return null;

  const tsCandidate = (
    node.querySelector<HTMLElement>('[class*="timestamp" i], time')?.textContent || ''
  ).trim();
  const leadingMatch = rawVisible.match(/^(\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/);
  const tsRaw = tsCandidate || leadingMatch?.[1] || '';
  if (!tsRaw) return null;

  let textBody = leadingMatch ? leadingMatch[2] : rawVisible;
  // Remove texto duplicado de leitor de tela que o YouTube injeta apos o relogio (ex: "48 minutos e 3 segundos")
  textBody = textBody
    .replace(
      /^(?:\d+\s+(?:horas?|minutos?|segundos?|hours?|minutes?|seconds?|hr|min|sec)(?:[\s,eand]+\d+\s+(?:horas?|minutos?|segundos?|hours?|minutes?|seconds?|hr|min|sec))*)\s+/i,
      ''
    )
    .trim();
  if (!textBody) return null;

  return {
    start: parseClockTimestamp(tsRaw),
    dur: 0,
    text: textBody
  };
}

function queryYoutubeTranscriptSegmentNodes(): HTMLElement[] {
  const modernScoped = Array.from(
    document.querySelectorAll<HTMLElement>(
      [
        'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"] macro-markers-panel-item-view-model',
        'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"] transcript-segment-view-model',
        'ytd-transcript-renderer macro-markers-panel-item-view-model',
        'ytd-transcript-renderer transcript-segment-view-model'
      ].join(', ')
    )
  );
  if (modernScoped.length > 0) return modernScoped;
  return Array.from(document.querySelectorAll<HTMLElement>('ytd-transcript-segment-renderer'));
}

function findTranscriptScrollContainer(firstSegment: HTMLElement | undefined): HTMLElement | null {
  const explicit = document.querySelector<HTMLElement>(
    [
      'ytd-transcript-segment-list-renderer #segments-container',
      'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"] #contents',
      'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"] #content',
      'ytd-transcript-renderer #segments-container'
    ].join(', ')
  );
  if (explicit && explicit.scrollHeight > explicit.clientHeight * 1.2) {
    return explicit;
  }
  let cur: HTMLElement | null = firstSegment?.parentElement || null;
  while (cur && cur !== document.body) {
    const oy = getComputedStyle(cur).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && cur.scrollHeight > cur.clientHeight * 1.2) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return explicit;
}

async function extractYoutubeDomTranscriptFallback(): Promise<TranscriptCue[]> {
  const readRenderedSegments = (): TranscriptCue[] => {
    const out: TranscriptCue[] = [];
    for (const node of queryYoutubeTranscriptSegmentNodes()) {
      const cue = parseYoutubeTranscriptDomNode(node);
      if (cue) out.push(cue);
    }
    return out;
  };

  let existing = readRenderedSegments();
  if (existing.length === 0) {
    const findOpenBtn = () =>
      document.querySelector<HTMLElement>('ytd-video-description-transcript-section-renderer button') ||
      document.querySelector<HTMLElement>('button[aria-label*="Mostrar transcri" i]') ||
      document.querySelector<HTMLElement>('button[aria-label*="Show transcript" i]') ||
      document.querySelector<HTMLElement>('button[aria-label*="transcri" i]') ||
      document.querySelector<HTMLElement>('button[aria-label*="transcript" i]');

    let openBtn = findOpenBtn();
    if (!openBtn) {
      const expandDescBtn = document.querySelector<HTMLElement>(
        'ytd-text-inline-expander #expand, tp-yt-paper-button#expand, #description-inline-expander #expand'
      );
      if (expandDescBtn) {
        expandDescBtn.click();
        await new Promise((r) => setTimeout(r, 400));
        openBtn = findOpenBtn();
      }
    }

    if (openBtn) {
      openBtn.click();
      const deadline = Date.now() + 4500;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
        existing = readRenderedSegments();
        if (existing.length > 0) break;
      }
    }
  }

  // Se o container for virtualizado, faz varredura rapida de scroll coletando todos os segmentos unicos.
  const firstNode = queryYoutubeTranscriptSegmentNodes()[0];
  const container = findTranscriptScrollContainer(firstNode);
  if (container && container.scrollHeight > container.clientHeight * 1.2 && existing.length > 0) {
    const byKey = new Map<string, TranscriptCue>();
    for (const c of existing) byKey.set(`${Math.round(c.start * 10)}:${c.text}`, c);
    const originalTop = container.scrollTop;
    const stepPx = Math.max(360, container.clientHeight * 1.8);
    for (let pos = 0; pos <= container.scrollHeight; pos += stepPx) {
      container.scrollTop = pos;
      await new Promise((r) => setTimeout(r, 35));
      for (const c of readRenderedSegments()) {
        byKey.set(`${Math.round(c.start * 10)}:${c.text}`, c);
      }
      if (byKey.size > 10000) break;
    }
    container.scrollTop = originalTop;
    return Array.from(byKey.values()).sort((a, b) => a.start - b.start);
  }

  return existing;
}

function groupAndSliceCues(
  rawCues: TranscriptCue[],
  options: { startSeconds?: number; endSeconds?: number; query?: string; maxChars?: number }
) {
  const sorted = [...rawCues]
    .filter((c) => c && typeof c.text === 'string' && c.text.trim())
    .sort((a, b) => a.start - b.start);

  // Deduplica legendas automaticas sobrepostas (rolling ASR captions).
  const deduped: TranscriptCue[] = [];
  for (const cue of sorted) {
    const clean = cue.text.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const prev = deduped[deduped.length - 1];
    if (prev) {
      if (prev.text === clean && Math.abs(cue.start - prev.start) < 6) continue;
      if (clean.startsWith(prev.text) && cue.start - prev.start < 6) {
        prev.text = clean;
        continue;
      }
      if (prev.text.endsWith(clean) && cue.start - prev.start < 4) {
        continue;
      }
    }
    deduped.push({ start: cue.start, dur: cue.dur, text: clean });
  }

  // Agrupa em blocos de ~25s com timestamp [MM:SS].
  const blocks: Array<{ sec: number; line: string }> = [];
  let bucketStart = -1;
  let bucketTexts: string[] = [];

  const flushBucket = () => {
    if (bucketStart >= 0 && bucketTexts.length > 0) {
      const joined = bucketTexts.join(' ').replace(/\s+/g, ' ').trim();
      if (joined) {
        blocks.push({
          sec: Math.floor(bucketStart),
          line: `[${formatVideoTimestamp(bucketStart)}] ${joined}`
        });
      }
    }
    bucketStart = -1;
    bucketTexts = [];
  };

  for (const cue of deduped) {
    if (bucketStart < 0) {
      bucketStart = cue.start;
      bucketTexts.push(cue.text);
      continue;
    }
    const currentLen = bucketTexts.join(' ').length;
    if (cue.start - bucketStart >= 25 || currentLen + cue.text.length > 420) {
      flushBucket();
      bucketStart = cue.start;
    }
    bucketTexts.push(cue.text);
  }
  flushBucket();

  const totalSegments = blocks.length;
  const startSec = Math.max(0, Number(options.startSeconds) || 0);
  const endSec = Math.max(0, Number(options.endSeconds) || 0);
  const queryNorm = normalizeFold(options.query || '').trim();
  const safeMaxChars = Math.max(2000, Math.min(Number(options.maxChars) || 90000, 150000));

  let filtered = blocks;
  if (startSec > 0) {
    filtered = filtered.filter((b) => b.sec >= Math.max(0, startSec - 25));
  }
  if (endSec > 0) {
    filtered = filtered.filter((b) => b.sec <= endSec + 25);
  }
  if (queryNorm) {
    const keepIdx = new Set<number>();
    filtered.forEach((b, idx) => {
      if (normalizeFold(b.line).includes(queryNorm)) {
        keepIdx.add(Math.max(0, idx - 1));
        keepIdx.add(idx);
        keepIdx.add(Math.min(filtered.length - 1, idx + 1));
      }
    });
    filtered = Array.from(keepIdx)
      .sort((a, b) => a - b)
      .map((i) => filtered[i]);
  }

  const outLines: string[] = [];
  let charCount = 0;
  let truncated = false;
  let nextStartSeconds: number | null = null;

  for (const item of filtered) {
    if (charCount + item.line.length + 1 > safeMaxChars && outLines.length > 0) {
      truncated = true;
      nextStartSeconds = item.sec;
      break;
    }
    outLines.push(item.line);
    charCount += item.line.length + 1;
  }

  const transcript = outLines.join('\n');
  return {
    totalSegments,
    returnedSegments: outLines.length,
    totalChars: transcript.length,
    truncated,
    nextStartSeconds,
    transcript
  };
}

function extractChaptersFromDescription(desc?: string): Array<{ timestamp: string; seconds: number; title: string }> {
  if (!desc) return [];
  const chapters: Array<{ timestamp: string; seconds: number; title: string }> = [];
  for (const rawLine of desc.split(/\r?\n/)) {
    const m = rawLine.trim().match(/^(?:[-*•]\s*)?(\d{1,2}:\d{2}(?::\d{2})?)\s+[-–—:]?\s*(.+)$/);
    if (m && m[2]) {
      chapters.push({
        timestamp: m[1],
        seconds: parseClockTimestamp(m[1]),
        title: m[2].trim().slice(0, 140)
      });
      if (chapters.length >= 40) break;
    }
  }
  return chapters;
}

async function extractVideoTranscript(options: ExtractVideoTranscriptOptions = {}) {
  const targetUrl = String(options.url || location.href).trim();
  const preferredLang = String(options.language || 'pt').trim().toLowerCase();
  const ytId = extractYoutubeVideoId(targetUrl) || extractYoutubeVideoId(location.href);

  // 1. Extracao nativa no YouTube (sessao residencial do navegador do usuario)
  if (ytId && /(?:^|\.)youtube\.com$/i.test(location.hostname)) {
    let title = document.title.replace(/\s*-\s*YouTube$/i, '').trim();
    let author = '';
    let durationSeconds = 0;
    let shortDescription = '';
    let selectedLang = preferredLang;
    let sourceMethod = '';
    let cues: TranscriptCue[] = [];

    try {
      const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(ytId)}&hl=${encodeURIComponent(preferredLang || 'pt')}`;
      const htmlResp = await fetch(watchUrl, { credentials: 'include' });
      if (htmlResp.ok) {
        const html = await htmlResp.text();
        const playerResp =
          (extractBalancedJson(html, 'ytInitialPlayerResponse =', '{') as Record<string, unknown> | null) ||
          (extractBalancedJson(html, 'var ytInitialPlayerResponse =', '{') as Record<string, unknown> | null);

        const videoDetails = (playerResp?.videoDetails || {}) as {
          title?: string;
          author?: string;
          lengthSeconds?: string | number;
          shortDescription?: string;
        };
        if (videoDetails.title) title = videoDetails.title;
        if (videoDetails.author) author = videoDetails.author;
        if (videoDetails.lengthSeconds) durationSeconds = Number(videoDetails.lengthSeconds) || 0;
        if (videoDetails.shortDescription) shortDescription = videoDetails.shortDescription;

        const captionsRenderer = (
          playerResp?.captions as {
            playerCaptionsTracklistRenderer?: {
              captionTracks?: Array<{
                baseUrl?: string;
                languageCode?: string;
                kind?: string;
                isTranslatable?: boolean;
              }>;
            };
          }
        )?.playerCaptionsTracklistRenderer;
        const tracks = Array.isArray(captionsRenderer?.captionTracks) ? captionsRenderer!.captionTracks! : [];

        if (tracks.length > 0) {
          const langPrefix = preferredLang.split('-')[0] || 'pt';
          const scoreTrack = (t: { languageCode?: string; kind?: string }): number => {
            const code = String(t.languageCode || '').toLowerCase();
            const isManual = t.kind !== 'asr';
            if (code === preferredLang && isManual) return 100;
            if (code.startsWith(langPrefix) && isManual) return 90;
            if (code === preferredLang) return 80;
            if (code.startsWith(langPrefix)) return 75;
            if (code.startsWith('pt') && isManual) return 70;
            if (code.startsWith('pt')) return 65;
            if (isManual) return 55;
            if (code.startsWith('en')) return 45;
            return 30;
          };

          const orderedTracks = [...tracks].sort((a, b) => scoreTrack(b) - scoreTrack(a));
          for (const chosen of orderedTracks.slice(0, 3)) {
            if (!chosen?.baseUrl) continue;
            const sep = chosen.baseUrl.includes('?') ? '&' : '?';
            for (const candidateUrl of [`${chosen.baseUrl}${sep}fmt=json3`, chosen.baseUrl]) {
              try {
                const capResp = await fetch(candidateUrl, { credentials: 'include' });
                if (!capResp.ok) continue;
                const capBody = await capResp.text();
                const parsedCues = parseYoutubeCaptionPayload(capBody);
                if (parsedCues.length > 0) {
                  cues = parsedCues;
                  selectedLang = String(chosen.languageCode || preferredLang);
                  sourceMethod = chosen.kind === 'asr' ? 'youtube_browser_asr_captions' : 'youtube_browser_captions';
                  break;
                }
              } catch {
                // Tenta proximo formato/faixa.
              }
            }
            if (cues.length > 0) break;
          }
        }

        // Sub-metodo 2: Endpoint oficial Innertube get_transcript da mesma sessao
        if (cues.length === 0) {
          const paramsMatch = html.match(/"getTranscriptEndpoint"\s*:\s*\{\s*"params"\s*:\s*"([^"]+)"/);
          const apiKeyMatch = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/);
          const clientVerMatch = html.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/);
          if (paramsMatch?.[1]) {
            try {
              const apiKey = apiKeyMatch?.[1] || '';
              const clientVersion = clientVerMatch?.[1] || '2.20250101.00.00';
              const endpoint = `https://www.youtube.com/youtubei/v1/get_transcript?prettyPrint=false${
                apiKey ? `&key=${encodeURIComponent(apiKey)}` : ''
              }`;
              const itResp = await fetch(endpoint, {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  context: {
                    client: {
                      hl: preferredLang || 'pt',
                      gl: 'BR',
                      clientName: 'WEB',
                      clientVersion
                    }
                  },
                  params: paramsMatch[1]
                })
              });
              if (itResp.ok) {
                const itJson = await itResp.json();
                const itCues: TranscriptCue[] = [];
                collectInnertubeTranscriptSegments(itJson, itCues);
                if (itCues.length > 0) {
                  cues = itCues;
                  sourceMethod = 'youtube_innertube_transcript';
                }
              }
            } catch {
              // Segue para fallback DOM.
            }
          }
        }
      }
    } catch {
      // Segue para fallback DOM.
    }

    // Sub-metodo 3: Painel de transcricao no DOM ativo do YouTube
    if (cues.length === 0 && extractYoutubeVideoId(location.href) === ytId) {
      try {
        const domCues = await extractYoutubeDomTranscriptFallback();
        if (domCues.length > 0) {
          cues = domCues;
          sourceMethod = 'youtube_dom_transcript_panel';
        }
      } catch {
        // Ignora erro de DOM.
      }
    }

    if (!durationSeconds) {
      const vid = document.querySelector('video');
      if (vid && Number.isFinite(vid.duration) && vid.duration > 0) {
        durationSeconds = Math.round(vid.duration);
      }
    }

    if (cues.length > 0) {
      const sliced = groupAndSliceCues(cues, options);
      const chapters = extractChaptersFromDescription(shortDescription);
      return {
        ok: true,
        source: sourceMethod || 'youtube_browser',
        title,
        author: author || undefined,
        url: `https://www.youtube.com/watch?v=${ytId}`,
        videoId: ytId,
        language: selectedLang,
        durationSeconds: durationSeconds || undefined,
        ...(chapters.length > 0 ? { chapters } : {}),
        ...sliced
      };
    }

    return {
      ok: false,
      needsCloudStt: true,
      title,
      author: author || undefined,
      url: `https://www.youtube.com/watch?v=${ytId}`,
      videoId: ytId,
      durationSeconds: durationSeconds || undefined,
      error: 'Video do YouTube sem faixa de legendas disponivel no player local.'
    };
  }

  // 2. Paginas genericas com HTML5 <video> / <audio> (Vimeo, Loom, Reels, TikTok, cursos, players proprios)
  let detectedMediaUrl = '';
  let detectedDuration = 0;
  const html5Cues: TranscriptCue[] = [];

  for (const entry of collectDomRoots(20)) {
    const mediaNodes = Array.from(entry.root.querySelectorAll<HTMLMediaElement>('video, audio'));
    for (const media of mediaNodes) {
      const src = media.currentSrc || media.src || media.querySelector('source')?.src || '';
      if (!detectedMediaUrl && /^https?:\/\//i.test(src)) {
        detectedMediaUrl = src;
      }
      if (!detectedDuration && Number.isFinite(media.duration) && media.duration > 0) {
        detectedDuration = Math.round(media.duration);
      }

      // Cues ja carregadas em TextTracks
      if (media.textTracks && media.textTracks.length > 0) {
        for (let tIdx = 0; tIdx < media.textTracks.length; tIdx++) {
          const tt = media.textTracks[tIdx];
          if (tt.cues && tt.cues.length > 0) {
            for (let cIdx = 0; cIdx < tt.cues.length; cIdx++) {
              const cue = tt.cues[cIdx] as VTTCue;
              const txt = decodeHtmlText(String(cue?.text || ''));
              if (txt) {
                html5Cues.push({
                  start: Number(cue.startTime || 0),
                  dur: Math.max(0, Number((cue.endTime || 0) - (cue.startTime || 0))),
                  text: txt
                });
              }
            }
            if (html5Cues.length > 0) break;
          }
        }
      }

      // Tracks <track src="...vtt/srt">
      if (html5Cues.length === 0) {
        const trackEls = Array.from(media.querySelectorAll<HTMLTrackElement>('track[src]'));
        for (const tr of trackEls) {
          if (!tr.src || !/^https?:\/\//i.test(tr.src)) continue;
          try {
            const trResp = await fetch(tr.src, { credentials: 'include' });
            if (trResp.ok) {
              const trBody = await trResp.text();
              const parsed = parseWebVttOrSrt(trBody);
              if (parsed.length > 0) {
                html5Cues.push(...parsed);
                break;
              }
            }
          } catch {
            // Track cross-origin sem CORS; fallback STT em nuvem assumira.
          }
        }
      }
      if (html5Cues.length > 0) break;
    }
    if (html5Cues.length > 0) break;
  }

  if (html5Cues.length > 0) {
    const sliced = groupAndSliceCues(html5Cues, options);
    return {
      ok: true,
      source: 'html5_video_tracks',
      title: document.title,
      url: location.href,
      language: preferredLang,
      durationSeconds: detectedDuration || undefined,
      mediaUrl: detectedMediaUrl || undefined,
      ...sliced
    };
  }

  return {
    ok: false,
    needsCloudStt: true,
    title: document.title,
    url: targetUrl || location.href,
    mediaUrl: detectedMediaUrl || undefined,
    durationSeconds: detectedDuration || undefined,
    error: 'Nenhuma legenda local encontrada no elemento de video; requer transcricao por audio (Cloud STT).'
  };
}

function findElementByRef(refId: string): HTMLElement {
  const mapped = refElementMap.get(refId);
  if (mapped && mapped.isConnected) {
    return mapped;
  }
  const el = document.querySelector(`[data-agy-ref="${CSS.escape(refId)}"]`) as HTMLElement | null;
  if (!el) {
    throw new Error(`Elemento com refId "${refId}" nao encontrado na pagina atual. Execute read_page novamente.`);
  }
  refElementMap.set(refId, el);
  return el;
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (descriptor?.set) {
    descriptor.set.call(el, value);
  } else {
    el.value = value;
  }
}

function applyFormInput(refId: string, value: string | boolean, submit = false) {
  let el = findElementByRef(refId);
  const isDirectlyEditable =
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    el.isContentEditable;
  if (!isDirectlyEditable) {
    const innerEditable = el.querySelector<HTMLElement>(
      'textarea, input:not([type="hidden"]), select, [contenteditable]:not([contenteditable="false"])'
    );
    if (innerEditable) {
      el = innerEditable;
    }
  }
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  el.focus();

  if (el instanceof HTMLInputElement) {
    if (el.type === 'checkbox' || el.type === 'radio') {
      const checked = typeof value === 'boolean' ? value : value === 'true';
      el.checked = checked;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      const strValue = String(value);
      setNativeValue(el, strValue);
      try {
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: strValue }));
      } catch {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (strValue && (el.getAttribute('role') === 'combobox' || el.hasAttribute('aria-autocomplete'))) {
        const lastChar = strValue.slice(-1);
        el.dispatchEvent(new KeyboardEvent('keydown', { key: lastChar, bubbles: true }));
        el.dispatchEvent(new KeyboardEvent('keyup', { key: lastChar, bubbles: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  } else if (el instanceof HTMLTextAreaElement) {
    setNativeValue(el, String(value));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (el instanceof HTMLSelectElement) {
    const strValue = String(value);
    const option = Array.from(el.options).find(
      (opt) => opt.value === strValue || opt.text.trim().toLowerCase() === strValue.toLowerCase()
    );
    if (!option) {
      throw new Error(`Opcao "${strValue}" nao encontrada no select ${refId}.`);
    }
    el.value = option.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (el.isContentEditable) {
    const strValue = String(value);
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    const inserted = document.execCommand?.('insertText', false, strValue);
    if (!inserted) {
      el.textContent = strValue;
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: strValue }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    throw new Error(`Elemento ${refId} (${el.tagName.toLowerCase()}) nao e um campo de formulario editavel.`);
  }

  if (submit) {
    const form = el.closest('form');
    if (form) {
      form.requestSubmit();
    } else {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
    }
  }

  return { ok: true, refId, tag: el.tagName.toLowerCase() };
}

function getElementCenter(refId: string) {
  const el = findElementByRef(refId);
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rect = getElementViewportRect(el);
  if (rect.width <= 1 || rect.height <= 1) {
    throw new Error(`Elemento "${refId}" nao esta visivel na tela atual. Execute read_page novamente.`);
  }
  return {
    x: Math.round(rect.left + rect.width / 2),
    y: Math.round(rect.top + rect.height / 2)
  };
}

function applyScrollBy(deltaX = 0, deltaY = 450, refId?: string, x?: number, y?: number) {
  let target: HTMLElement | null = null;
  if (refId) {
    try {
      target = findElementByRef(refId);
    } catch {
      target = null;
    }
  } else if (typeof x === 'number' && typeof y === 'number') {
    target = document.elementFromPoint(x, y) as HTMLElement | null;
  }

  let scrollable: HTMLElement | null = null;
  let cur: HTMLElement | null = target;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const style = window.getComputedStyle(cur);
    const canScrollY =
      (style.overflowY === 'auto' || style.overflowY === 'scroll') && cur.scrollHeight > cur.clientHeight + 2;
    const canScrollX =
      (style.overflowX === 'auto' || style.overflowX === 'scroll') && cur.scrollWidth > cur.clientWidth + 2;
    if ((deltaY !== 0 && canScrollY) || (deltaX !== 0 && canScrollX)) {
      scrollable = cur;
      break;
    }
    cur = cur.parentElement;
  }

  if (scrollable) {
    scrollable.scrollBy({ left: deltaX, top: deltaY, behavior: 'auto' });
    return {
      ok: true,
      action: 'scroll',
      deltaX,
      deltaY,
      target: scrollable.tagName.toLowerCase(),
      scrollX: Math.round(scrollable.scrollLeft),
      scrollY: Math.round(scrollable.scrollTop)
    };
  }

  window.scrollBy({ left: deltaX, top: deltaY, behavior: 'auto' });
  return {
    ok: true,
    action: 'scroll',
    deltaX,
    deltaY,
    target: 'window',
    scrollX: Math.round(window.scrollX),
    scrollY: Math.round(window.scrollY)
  };
}

function inspectElementContext(refId?: string, x?: number, y?: number) {
  let target: HTMLElement | null = null;
  if (refId) {
    target = findElementByRef(refId);
  } else if (typeof x === 'number' && typeof y === 'number') {
    const raw = document.elementFromPoint(x, y) as HTMLElement | null;
    target =
      (raw?.closest('button, a, input, select, textarea, [role="button"], [role="menuitem"]') as HTMLElement | null) ||
      raw;
  } else if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
    target = document.activeElement;
  }

  if (!target) {
    return {
      pageUrl: location.href,
      pageTitle: document.title
    };
  }

  const dialogOrForm = target.closest('[role="alertdialog"], [role="dialog"], form') as HTMLElement | null;
  const containerText = dialogOrForm
    ? (dialogOrForm.innerText || dialogOrForm.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 600)
    : undefined;

  return {
    tag: target.tagName.toLowerCase(),
    type: target instanceof HTMLInputElement ? target.type : undefined,
    role: target.getAttribute('role') || undefined,
    text: (target.innerText || target.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    ariaLabel: resolveLabel(target),
    title: target.getAttribute('title') || undefined,
    name: target.getAttribute('name') || undefined,
    id: target.id || undefined,
    autocomplete: target.getAttribute('autocomplete') || undefined,
    containerText,
    pageUrl: location.href,
    pageTitle: document.title
  };
}

function showIndicator(label: string) {
  requestAnimationFrame(() => {
    let badge = document.getElementById(INDICATOR_ID);
    if (!badge) {
      badge = document.createElement('div');
      badge.id = INDICATOR_ID;
      Object.assign(badge.style, {
        position: 'fixed',
        bottom: '12px',
        right: '12px',
        zIndex: '2147483647',
        background: 'rgba(15, 23, 42, 0.92)',
        color: '#f8fafc',
        border: '1px solid #38bdf8',
        borderRadius: '8px',
        padding: '6px 12px',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        fontSize: '12px',
        fontWeight: '600',
        pointerEvents: 'none',
        boxShadow: '0 4px 16px rgba(0, 0, 0, 0.25)'
      });
      document.documentElement.appendChild(badge);
    }
    badge.textContent = label;
  });
}

function hideIndicator() {
  requestAnimationFrame(() => {
    document.getElementById(INDICATOR_ID)?.remove();
  });
}

let activeRegionCleanup: (() => void) | null = null;

function extractRegionText(left: number, top: number, width: number, height: number): string {
  const right = left + width;
  const bottom = top + height;
  const seenText = new Set<string>();
  const lines: string[] = [];

  const nodes = Array.from(
    document.querySelectorAll<HTMLElement>(
      `${INTERACTIVE_SELECTOR}, h1, h2, h3, h4, p, span, div, td, th, li`
    )
  );

  for (const el of nodes) {
    if (!isVisible(el)) continue;
    const r = el.getBoundingClientRect();
    const intersects = r.left <= right && r.right >= left && r.top <= bottom && r.bottom >= top;
    if (!intersects) continue;

    // Evita duplicar containers gigantes que apenas englobam filhos menores.
    if (el.children.length > 4 && r.width > width * 1.4 && r.height > height * 1.4) continue;

    const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!txt || txt.length > 350 || seenText.has(txt)) continue;
    seenText.add(txt);
    lines.push(txt);
    if (lines.length >= 60) break;
  }

  return lines.join('\n').slice(0, 6000);
}

function startRegionSelection() {
  activeRegionCleanup?.();

  const overlay = document.createElement('div');
  overlay.id = 'agy-region-overlay';
  Object.assign(overlay.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '2147483646',
    cursor: 'crosshair',
    background: 'rgba(15, 23, 42, 0.14)',
    userSelect: 'none'
  });

  const banner = document.createElement('div');
  Object.assign(banner.style, {
    position: 'fixed',
    top: '14px',
    left: '50%',
    transform: 'translateX(-50%)',
    zIndex: '2147483647',
    background: '#174ea6',
    color: '#ffffff',
    borderRadius: '999px',
    padding: '7px 14px',
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    fontFamily: 'system-ui, -apple-system, sans-serif',
    fontSize: '12.5px',
    fontWeight: '500',
    boxShadow: '0 6px 20px rgba(0, 0, 0, 0.25)'
  });

  const bannerText = document.createElement('span');
  bannerText.textContent = 'Selecione qualquer regiao da tela para enviar ao HubAgy';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Cancelar';
  Object.assign(cancelBtn.style, {
    border: 'none',
    background: '#0b57d0',
    color: '#ffffff',
    borderRadius: '999px',
    padding: '4px 12px',
    fontSize: '12px',
    fontWeight: '600',
    cursor: 'pointer'
  });

  banner.appendChild(bannerText);
  banner.appendChild(cancelBtn);

  const selectionBox = document.createElement('div');
  Object.assign(selectionBox.style, {
    position: 'fixed',
    display: 'none',
    border: '2px solid #8ab4f8',
    borderRadius: '12px',
    background: 'rgba(138, 180, 248, 0.12)',
    boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.28)',
    pointerEvents: 'none',
    zIndex: '2147483646'
  });

  document.documentElement.appendChild(overlay);
  document.documentElement.appendChild(selectionBox);
  document.documentElement.appendChild(banner);

  let startX = 0;
  let startY = 0;
  let dragging = false;

  const cleanup = () => {
    window.removeEventListener('keydown', onKeyDown, true);
    overlay.remove();
    selectionBox.remove();
    banner.remove();
    activeRegionCleanup = null;
  };
  activeRegionCleanup = cleanup;

  const cancel = () => {
    cleanup();
    chrome.runtime.sendMessage({ type: 'REGION_CANCELLED' }).catch(() => {});
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    }
  };
  window.addEventListener('keydown', onKeyDown, true);

  cancelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    cancel();
  });

  overlay.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    Object.assign(selectionBox.style, {
      display: 'block',
      left: `${startX}px`,
      top: `${startY}px`,
      width: '0px',
      height: '0px'
    });
  });

  overlay.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const left = Math.min(startX, e.clientX);
    const top = Math.min(startY, e.clientY);
    const width = Math.abs(e.clientX - startX);
    const height = Math.abs(e.clientY - startY);
    Object.assign(selectionBox.style, {
      left: `${left}px`,
      top: `${top}px`,
      width: `${width}px`,
      height: `${height}px`
    });
  });

  overlay.addEventListener('pointerup', (e) => {
    if (!dragging) return;
    dragging = false;
    const left = Math.min(startX, e.clientX);
    const top = Math.min(startY, e.clientY);
    const width = Math.abs(e.clientX - startX);
    const height = Math.abs(e.clientY - startY);

    if (width < 12 || height < 12) {
      cancel();
      return;
    }

    const extractedText = extractRegionText(left, top, width, height);
    const pageUrl = location.href;
    const pageTitle = document.title;
    cleanup();

    requestAnimationFrame(() => {
      setTimeout(() => {
        chrome.runtime
          .sendMessage({
            type: 'REGION_SELECTED',
            payload: {
              rect: {
                x: Math.round(left),
                y: Math.round(top),
                width: Math.round(width),
                height: Math.round(height),
                dpr: window.devicePixelRatio || 1
              },
              extractedText,
              pageUrl,
              pageTitle
            }
          })
          .catch(() => {});
      }, 45);
    });
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  try {
    switch (message?.type) {
      case 'PING':
        sendResponse({ ok: true });
        return false;
      case 'READ_PAGE':
        sendResponse({
          ok: true,
          data: readPageTree({
            interactiveOnly: Boolean(message.interactiveOnly),
            inViewportOnly: Boolean(message.inViewportOnly),
            query: typeof message.query === 'string' ? message.query : undefined,
            maxElements: Number(message.maxElements || 220)
          })
        });
        return false;
      case 'GET_PAGE_TEXT':
        sendResponse({
          ok: true,
          data: getPageText(Number(message.maxChars || 15000))
        });
        return false;
      case 'EXTRACT_VIDEO_TRANSCRIPT':
        extractVideoTranscript({
          url: typeof message.url === 'string' ? message.url : undefined,
          language: typeof message.language === 'string' ? message.language : undefined,
          startSeconds: typeof message.startSeconds === 'number' ? message.startSeconds : undefined,
          endSeconds: typeof message.endSeconds === 'number' ? message.endSeconds : undefined,
          query: typeof message.query === 'string' ? message.query : undefined,
          maxChars: typeof message.maxChars === 'number' ? message.maxChars : undefined
        })
          .then((data) => sendResponse({ ok: true, data }))
          .catch((err) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            })
          );
        return true;
      case 'FORM_INPUT':
        sendResponse({
          ok: true,
          data: applyFormInput(String(message.refId), message.value, Boolean(message.submit))
        });
        return false;
      case 'GET_ELEMENT_CENTER':
        sendResponse({
          ok: true,
          data: getElementCenter(String(message.refId))
        });
        return false;
      case 'SCROLL_BY':
        sendResponse({
          ok: true,
          data: applyScrollBy(
            Number(message.deltaX ?? 0),
            Number(message.deltaY ?? 450),
            typeof message.refId === 'string' ? message.refId : undefined,
            typeof message.x === 'number' ? message.x : undefined,
            typeof message.y === 'number' ? message.y : undefined
          )
        });
        return false;
      case 'INSPECT_ELEMENT':
        sendResponse({
          ok: true,
          data: inspectElementContext(
            typeof message.refId === 'string' ? message.refId : undefined,
            typeof message.x === 'number' ? message.x : undefined,
            typeof message.y === 'number' ? message.y : undefined
          )
        });
        return false;
      case 'PROBE_PAGE_STATE': {
        let hasDirtyForm = false;
        let hasUnsavedDraft = false;
        let hasOpenModal = false;
        let hasActiveMedia = false;

        try {
          const inputs = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
          for (const field of inputs) {
            if (field.disabled || field.readOnly) continue;
            if (field instanceof HTMLInputElement) {
              const t = (field.type || 'text').toLowerCase();
              if (t === 'hidden' || t === 'submit' || t === 'button' || t === 'reset' || t === 'search') {
                continue;
              }
              if (t === 'checkbox' || t === 'radio') {
                if (field.checked !== field.defaultChecked) {
                  hasDirtyForm = true;
                  break;
                }
                continue;
              }
              if (t === 'password') {
                if (field.value.length > 0) {
                  hasDirtyForm = true;
                  break;
                }
                continue;
              }
            }
            if (field.value.trim().length > 0 && field.value !== field.defaultValue) {
              hasDirtyForm = true;
              break;
            }
          }

          if (!hasDirtyForm) {
            const selects = document.querySelectorAll<HTMLSelectElement>('select');
            for (const sel of selects) {
              if (sel.disabled) continue;
              const options = Array.from(sel.options);
              if (options.some((opt) => opt.defaultSelected) && options.some((opt) => opt.selected !== opt.defaultSelected)) {
                hasDirtyForm = true;
                break;
              }
            }
          }

          const editables = document.querySelectorAll<HTMLElement>('[contenteditable="true"], [role="textbox"][contenteditable]');
          for (const ed of editables) {
            const rect = ed.getBoundingClientRect();
            if (rect.width < 40 || rect.height < 20) continue;
            if ((ed.innerText || ed.textContent || '').trim().length >= 12) {
              hasUnsavedDraft = true;
              break;
            }
          }

          const modals = document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"]');
          for (const m of modals) {
            const rect = m.getBoundingClientRect();
            const style = window.getComputedStyle(m);
            if (
              style.display !== 'none' &&
              style.visibility !== 'hidden' &&
              Number(style.opacity || '1') > 0.1 &&
              rect.width > 160 &&
              rect.height > 100
            ) {
              hasOpenModal = true;
              break;
            }
          }

          const mediaNodes = document.querySelectorAll<HTMLMediaElement>('video, audio');
          for (const media of mediaNodes) {
            if (!media.paused && !media.ended && media.currentTime > 0) {
              hasActiveMedia = true;
              break;
            }
          }
        } catch {
          // Melhor esforco na inspecao de estado local.
        }

        sendResponse({
          ok: true,
          data: { hasDirtyForm, hasUnsavedDraft, hasOpenModal, hasActiveMedia }
        });
        return false;
      }
      case 'SHOW_INDICATOR':
        showIndicator(String(message.label || 'HubAgy ativo'));
        sendResponse({ ok: true });
        return false;
      case 'HIDE_INDICATOR':
        hideIndicator();
        sendResponse({ ok: true });
        return false;
      case 'START_REGION_SELECT':
        startRegionSelection();
        sendResponse({ ok: true });
        return false;
      default:
        return false;
    }
  } catch (err) {
    sendResponse({
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
});
