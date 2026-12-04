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
  return {
    title: document.title,
    url: location.href,
    truncated: text.length > maxChars,
    text: text.slice(0, maxChars)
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
