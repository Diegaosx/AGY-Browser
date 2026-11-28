const DEBUGGER_VERSION = '1.3';
const attachedTabs = new Set<number>();

export async function ensureDebuggerAttached(tabId: number): Promise<void> {
  if (attachedTabs.has(tabId)) {
    return;
  }

  try {
    await chrome.debugger.attach({ tabId }, DEBUGGER_VERSION);
    attachedTabs.add(tabId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('Another debugger is already attached')) {
      attachedTabs.add(tabId);
      return;
    }
    throw new Error(`Falha ao anexar chrome.debugger na aba ${tabId}: ${message}`);
  }
}

export async function detachDebugger(tabId: number): Promise<void> {
  if (!attachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Tab pode ja ter sido fechada ou desconectada.
  } finally {
    attachedTabs.delete(tabId);
  }
}

export function markDebuggerDetached(tabId: number): void {
  attachedTabs.delete(tabId);
}

async function sendCdp<T = unknown>(tabId: number, method: string, params?: Record<string, unknown>): Promise<T> {
  await ensureDebuggerAttached(tabId);
  return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
}

export async function captureTabScreenshot(tabId: number, fullPage = false): Promise<string> {
  try {
    if (fullPage) {
      const metrics = await sendCdp<{ contentSize?: { width: number; height: number } }>(
        tabId,
        'Page.getLayoutMetrics'
      );
      const width = Math.min(metrics.contentSize?.width || 1280, 2560);
      const height = Math.min(metrics.contentSize?.height || 800, 8000);
      const result = await sendCdp<{ data: string }>(tabId, 'Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width, height, scale: 1 },
        captureBeyondViewport: true
      });
      return `data:image/png;base64,${result.data}`;
    }

    const result = await sendCdp<{ data: string }>(tabId, 'Page.captureScreenshot', {
      format: 'png'
    });
    return `data:image/png;base64,${result.data}`;
  } catch {
    const tab = await chrome.tabs.get(tabId);
    return await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  }
}

export interface ComputerActionParams {
  action: 'click' | 'double_click' | 'right_click' | 'hover' | 'type' | 'press_key' | 'scroll';
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  deltaY?: number;
}

const KEY_CODE_MAP: Record<string, { keyCode: number; code: string }> = {
  Enter: { keyCode: 13, code: 'Enter' },
  Tab: { keyCode: 9, code: 'Tab' },
  Escape: { keyCode: 27, code: 'Escape' },
  Backspace: { keyCode: 8, code: 'Backspace' },
  Delete: { keyCode: 46, code: 'Delete' },
  ArrowUp: { keyCode: 38, code: 'ArrowUp' },
  ArrowDown: { keyCode: 40, code: 'ArrowDown' },
  ArrowLeft: { keyCode: 37, code: 'ArrowLeft' },
  ArrowRight: { keyCode: 39, code: 'ArrowRight' },
  Space: { keyCode: 32, code: 'Space' }
};

export async function runComputerAction(tabId: number, params: ComputerActionParams): Promise<Record<string, unknown>> {
  const x = Number(params.x ?? 0);
  const y = Number(params.y ?? 0);

  switch (params.action) {
    case 'hover': {
      await sendCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      return { ok: true, action: 'hover', x, y };
    }
    case 'click':
    case 'double_click':
    case 'right_click': {
      const button = params.action === 'right_click' ? 'right' : 'left';
      const clickCount = params.action === 'double_click' ? 2 : 1;
      await sendCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      for (let i = 1; i <= clickCount; i++) {
        await sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x,
          y,
          button,
          clickCount: i
        });
        await sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x,
          y,
          button,
          clickCount: i
        });
      }
      return { ok: true, action: params.action, x, y };
    }
    case 'type': {
      const text = String(params.text || '');
      if (!text) throw new Error('Parametro "text" obrigatorio para action=type.');
      await sendCdp(tabId, 'Input.insertText', { text });
      return { ok: true, action: 'type', length: text.length };
    }
    case 'press_key': {
      const key = String(params.key || '');
      if (!key) throw new Error('Parametro "key" obrigatorio para action=press_key.');
      const mapped = KEY_CODE_MAP[key] || {
        keyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
        code: key
      };
      await sendCdp(tabId, 'Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key,
        code: mapped.code,
        windowsVirtualKeyCode: mapped.keyCode,
        nativeVirtualKeyCode: mapped.keyCode
      });
      await sendCdp(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code: mapped.code,
        windowsVirtualKeyCode: mapped.keyCode,
        nativeVirtualKeyCode: mapped.keyCode
      });
      return { ok: true, action: 'press_key', key };
    }
    case 'scroll': {
      const deltaY = Number(params.deltaY ?? 450);
      await sendCdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: x || 300,
        y: y || 300,
        deltaX: 0,
        deltaY
      });
      return { ok: true, action: 'scroll', deltaY };
    }
    default:
      throw new Error(`Acao computer nao suportada: ${String(params.action)}`);
  }
}
