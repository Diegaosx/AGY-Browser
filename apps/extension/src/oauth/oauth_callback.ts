const titleEl = document.getElementById('cb-title') as HTMLHeadingElement;
const msgEl = document.getElementById('cb-msg') as HTMLParagraphElement;
const closeBtn = document.getElementById('cb-close') as HTMLButtonElement;

closeBtn.addEventListener('click', () => {
  window.close();
});

async function runCallback(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code') || '';
  const state = params.get('state') || '';
  const error = params.get('error') || '';

  if (error) {
    titleEl.textContent = 'Autorizacao cancelada';
    titleEl.className = 'status-err';
    msgEl.textContent = error;
    closeBtn.classList.remove('hidden');
    return;
  }

  if (!code || !state) {
    titleEl.textContent = 'Parametros OAuth ausentes';
    titleEl.className = 'status-err';
    msgEl.textContent = 'Feche esta aba e tente iniciar o login novamente pelo painel lateral da extensao.';
    closeBtn.classList.remove('hidden');
    return;
  }

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'COMPLETE_OAUTH',
      code,
      state
    });

    if (!res?.ok) {
      throw new Error(res?.error || 'Falha ao concluir autenticacao.');
    }

    const email = res.data?.user?.email || res.data?.user?.name || 'Painel AGY';
    titleEl.textContent = 'Chrome conectado com sucesso';
    titleEl.className = 'status-ok';
    msgEl.textContent = `Conta (${email}) vinculada a extensao AGY Browser. Voce ja pode usar o painel lateral e o chat do Painel AGY.`;
    closeBtn.classList.remove('hidden');

    setTimeout(() => {
      chrome.tabs.getCurrent((tab) => {
        if (tab?.id !== undefined) {
          void chrome.tabs.remove(tab.id).catch(() => {});
        } else {
          window.close();
        }
      });
    }, 1200);
  } catch (err) {
    titleEl.textContent = 'Erro ao conectar extensao';
    titleEl.className = 'status-err';
    msgEl.textContent = err instanceof Error ? err.message : String(err);
    closeBtn.classList.remove('hidden');
  }
}

void runCallback();
