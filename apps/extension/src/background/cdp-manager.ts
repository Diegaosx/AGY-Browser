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

export interface ScreenshotOptions {
  fullPage?: boolean;
  format?: 'png' | 'jpeg';
  quality?: number;
}

async function sendCdpWithTimeout<T = unknown>(
  tabId: number,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 5000
): Promise<T> {
  return await Promise.race([
    sendCdp<T>(tabId, method, params),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`CDP_TIMEOUT:${method}`)), timeoutMs)
    )
  ]);
}

export async function captureTabScreenshot(
  tabId: number,
  fullPageOrOptions: boolean | ScreenshotOptions = false,
  extraOptions?: ScreenshotOptions
): Promise<string> {
  const opts: ScreenshotOptions =
    typeof fullPageOrOptions === 'object' && fullPageOrOptions !== null
      ? fullPageOrOptions
      : { ...(extraOptions || {}), fullPage: Boolean(fullPageOrOptions) };

  const fullPage = Boolean(opts.fullPage);
  const format: 'png' | 'jpeg' = opts.format === 'jpeg' ? 'jpeg' : 'png';
  const quality = format === 'jpeg' ? Math.min(Math.max(Math.round(Number(opts.quality) || 80), 30), 100) : undefined;
  const cdpCaptureParams: Record<string, unknown> = { format };
  if (quality !== undefined) cdpCaptureParams.quality = quality;

  try {
    if (fullPage) {
      const metrics = await sendCdpWithTimeout<{ contentSize?: { width: number; height: number } }>(
        tabId,
        'Page.getLayoutMetrics',
        undefined,
        6000
      );
      const width = Math.min(metrics.contentSize?.width || 1280, 2560);
      const height = Math.min(metrics.contentSize?.height || 800, 8000);
      const result = await sendCdpWithTimeout<{ data: string }>(
        tabId,
        'Page.captureScreenshot',
        {
          ...cdpCaptureParams,
          fromSurface: true,
          clip: { x: 0, y: 0, width, height, scale: 1 },
          captureBeyondViewport: true
        },
        12000
      );
      return `data:image/${format};base64,${result.data}`;
    }

    const result = await sendCdpWithTimeout<{ data: string }>(
      tabId,
      'Page.captureScreenshot',
      {
        ...cdpCaptureParams,
        fromSurface: true
      },
      12000
    );
    return `data:image/${format};base64,${result.data}`;
  } catch (cdpErr) {
    const tab = await chrome.tabs.get(tabId);
    // Nunca usa captureVisibleTab se a aba alvo estiver em segundo plano,
    // pois isso capturaria a aba ativa errada do usuario e contaminaria o raciocinio do agente.
    if (!tab.active) {
      const detail = cdpErr instanceof Error ? cdpErr.message : String(cdpErr);
      throw new Error(
        `Captura visual em segundo plano indisponivel na aba ${tabId} (${detail}). Use read_page ou get_page_text nesta aba ${tabId}, que operam em segundo plano sem tirar o foco do usuario.`
      );
    }
    const visibleOpts: chrome.tabs.CaptureVisibleTabOptions = { format };
    if (quality !== undefined) visibleOpts.quality = quality;
    return await chrome.tabs.captureVisibleTab(tab.windowId, visibleOpts);
  }
}

export interface ComputerActionParams {
  action: 'click' | 'double_click' | 'right_click' | 'hover' | 'type' | 'press_key' | 'scroll';
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  deltaX?: number;
  deltaY?: number;
}

const KEY_CODE_MAP: Record<string, { keyCode: number; code: string }> = {
  Enter: { keyCode: 13, code: 'Enter' },
  Tab: { keyCode: 9, code: 'Tab' },
  Escape: { keyCode: 27, code: 'Escape' },
  Backspace: { keyCode: 8, code: 'Backspace' },
  Delete: { keyCode: 46, code: 'Delete' },
  PageUp: { keyCode: 33, code: 'PageUp' },
  PageDown: { keyCode: 34, code: 'PageDown' },
  End: { keyCode: 35, code: 'End' },
  Home: { keyCode: 36, code: 'Home' },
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
      const deltaX = Number(params.deltaX ?? 0);
      const deltaY = Number(params.deltaY ?? 450);
      await sendCdpWithTimeout(
        tabId,
        'Input.dispatchMouseEvent',
        {
          type: 'mouseWheel',
          x: x || 300,
          y: y || 300,
          deltaX,
          deltaY
        },
        2000
      );
      return { ok: true, action: 'scroll', deltaX, deltaY };
    }
    default:
      throw new Error(`Acao computer nao suportada: ${String(params.action)}`);
  }
}
