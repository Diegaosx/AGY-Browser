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
  rect: { x: number; y: number; width: number; height: number };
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
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="combobox"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[contenteditable="true"]',
  'summary'
].join(',');

let nextRefCounter = 1;
const INDICATOR_ID = 'agy-browser-active-indicator';

function isVisible(el: HTMLElement): boolean {
  if (el.getAttribute('aria-hidden') === 'true') return false;
  const style = window.getComputedStyle(el);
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

function getOrAssignRefId(el: HTMLElement): string {
  const existing = el.getAttribute('data-agy-ref');
  if (existing) return existing;
  const refId = `e${nextRefCounter++}`;
  el.setAttribute('data-agy-ref', refId);
  return refId;
}

function resolveLabel(el: HTMLElement): string | undefined {
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel?.trim()) return ariaLabel.trim();

  const ariaLabelledBy = el.getAttribute('aria-labelledby');
  if (ariaLabelledBy) {
    const labelText = ariaLabelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.innerText?.trim() || '')
      .filter(Boolean)
      .join(' ');
    if (labelText) return labelText;
  }

  const id = el.id;
  if (id) {
    const label = document.querySelector(`label[for="${CSS.escape(id)}"]`) as HTMLElement | null;
    if (label?.innerText?.trim()) return label.innerText.trim();
  }

  const parentLabel = el.closest('label');
  if (parentLabel?.innerText?.trim()) return parentLabel.innerText.trim();

  return undefined;
}

function readPageTree(interactiveOnly = false, maxElements = 120) {
  const seen = new Set<HTMLElement>();
  const orderedCandidates: HTMLElement[] = [];

  const pushUnique = (nodes: Iterable<HTMLElement>) => {
    for (const node of nodes) {
      if (!seen.has(node)) {
        seen.add(node);
        orderedCandidates.push(node);
      }
    }
  };

  // 1. Prioriza elementos interativos dentro de modais/dialogos abertos (ex: Nova mensagem do Gmail).
  const dialogs = Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')
  ).filter(isVisible);
  for (const dialog of dialogs) {
    pushUnique(dialog.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR));
  }

  // 2. Demais elementos interativos da pagina.
  pushUnique(document.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR));

  // 3. Conteudo textual estrutural apenas com o orcamento restante.
  if (!interactiveOnly) {
    pushUnique(document.querySelectorAll<HTMLElement>('h1, h2, h3, h4, p'));
  }

  const elements: ExtractedElement[] = [];
  for (const el of orderedCandidates) {
    if (elements.length >= maxElements) break;
    if (!isVisible(el)) continue;

    const rect = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || tag;
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    const label = resolveLabel(el);

    if (!interactiveOnly && !text && !label && tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
      continue;
    }

    const refId = getOrAssignRefId(el);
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

    if (label) item.label = label.slice(0, 100);
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      if (el instanceof HTMLInputElement) {
        item.type = el.type;
        if (el.type === 'checkbox' || el.type === 'radio') {
          item.value = String(el.checked);
        } else if (el.type !== 'password') {
          item.value = el.value.slice(0, 120);
        }
      } else {
        item.value = el.value.slice(0, 120);
      }
      if ('placeholder' in el && el.placeholder) {
        item.placeholder = el.placeholder.slice(0, 100);
      }
    }
    if (el instanceof HTMLAnchorElement && el.href) {
      item.href = el.href.slice(0, 200);
    }

    elements.push(item);
  }

  return {
    title: document.title,
    url: location.href,
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      scrollX: window.scrollX,
      scrollY: window.scrollY
    },
    elementCount: elements.length,
    elements
  };
}

function getPageText(maxChars = 15000) {
  const root = (document.querySelector('main, article, [role="main"]') as HTMLElement | null) || document.body;
  const text = (root?.innerText || '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    title: document.title,
    url: location.href,
    truncated: text.length > maxChars,
    text: text.slice(0, maxChars)
  };
}

function findElementByRef(refId: string): HTMLElement {
  const el = document.querySelector(`[data-agy-ref="${CSS.escape(refId)}"]`) as HTMLElement | null;
  if (!el) {
    throw new Error(`Elemento com refId "${refId}" nao encontrado na pagina atual. Execute read_page novamente.`);
  }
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
  const el = findElementByRef(refId);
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
      el.dispatchEvent(new Event('input', { bubbles: true }));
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
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: strValue }));
    }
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
  const rect = el.getBoundingClientRect();
  return {
    x: Math.round(rect.left + rect.width / 2),
    y: Math.round(rect.top + rect.height / 2)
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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  try {
    switch (message?.type) {
      case 'PING':
        sendResponse({ ok: true });
        return false;
      case 'READ_PAGE':
        sendResponse({
          ok: true,
          data: readPageTree(Boolean(message.interactiveOnly), Number(message.maxElements || 120))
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
        showIndicator(String(message.label || 'AGY Browser ativo'));
        sendResponse({ ok: true });
        return false;
      case 'HIDE_INDICATOR':
        hideIndicator();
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
