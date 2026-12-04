function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  const tokenRegex =
    /(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`\n]+`|\[[^\]]+\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>"')]+)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }

    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      const strong = document.createElement('strong');
      appendInlineMarkdown(strong, token.slice(2, -2));
      parent.appendChild(strong);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      const em = document.createElement('em');
      appendInlineMarkdown(em, token.slice(1, -1));
      parent.appendChild(em);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'md-inline-code';
      code.textContent = token.slice(1, -1);
      parent.appendChild(code);
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (linkMatch && isSafeHttpUrl(linkMatch[2])) {
        const a = document.createElement('a');
        a.className = 'md-source-pill';
        a.href = linkMatch[2];
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = linkMatch[1];
        parent.appendChild(a);
      } else {
        parent.appendChild(document.createTextNode(token));
      }
    } else if (isSafeHttpUrl(token)) {
      const a = document.createElement('a');
      a.href = token;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = token;
      parent.appendChild(a);
    } else {
      parent.appendChild(document.createTextNode(token));
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

interface WeatherCardData {
  location?: string;
  dateLabel?: string;
  tempC?: string | number;
  condition?: string;
  highC?: string | number;
  lowC?: string | number;
  precipPct?: string | number;
  humidityPct?: string | number;
  windKmh?: string | number;
  hourly?: Array<{ time?: string; tempC?: string | number; precipPct?: string | number }>;
}

function buildWeatherCard(data: WeatherCardData): HTMLElement {
  const card = document.createElement('div');
  card.className = 'rich-weather-card';

  const topMeta = document.createElement('div');
  topMeta.className = 'weather-meta';
  topMeta.textContent = [data.dateLabel, data.location].filter(Boolean).join(' • ') || 'Clima atual';
  card.appendChild(topMeta);

  const mainRow = document.createElement('div');
  mainRow.className = 'weather-main-row';

  const sunSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  sunSvg.setAttribute('viewBox', '0 0 36 36');
  sunSvg.setAttribute('width', '34');
  sunSvg.setAttribute('height', '34');
  sunSvg.innerHTML =
    '<circle cx="18" cy="18" r="9" fill="#fbbc04"/><g stroke="#fbbc04" stroke-width="2" stroke-linecap="round"><line x1="18" y1="2" x2="18" y2="6"/><line x1="18" y1="30" x2="18" y2="34"/><line x1="2" y1="18" x2="6" y2="18"/><line x1="30" y1="18" x2="34" y2="18"/><line x1="6.7" y1="6.7" x2="9.5" y2="9.5"/><line x1="26.5" y1="26.5" x2="29.3" y2="29.3"/><line x1="29.3" y1="6.7" x2="26.5" y2="9.5"/><line x1="9.5" y1="26.5" x2="6.7" y2="29.3"/></g>';

  const tempEl = document.createElement('span');
  tempEl.className = 'weather-temp';
  tempEl.textContent = `${String(data.tempC ?? '--').replace(/°?C?$/i, '')}°C`;

  const condBlock = document.createElement('div');
  condBlock.className = 'weather-cond-block';
  if (data.condition) {
    const condTitle = document.createElement('div');
    condTitle.className = 'weather-condition';
    condTitle.textContent = data.condition;
    condBlock.appendChild(condTitle);
  }
  const metrics = [
    data.highC !== undefined ? `Max.: ${data.highC}°` : null,
    data.lowC !== undefined ? `Min.: ${data.lowC}°` : null,
    data.precipPct !== undefined ? `Chuva: ${data.precipPct}%` : null,
    data.humidityPct !== undefined ? `Umidade: ${data.humidityPct}%` : null,
    data.windKmh !== undefined ? `Vento: ${data.windKmh} km/h` : null
  ].filter(Boolean);

  if (metrics.length) {
    const metricsEl = document.createElement('div');
    metricsEl.className = 'weather-submetrics';
    metricsEl.textContent = metrics.join('  •  ');
    condBlock.appendChild(metricsEl);
  }

  mainRow.appendChild(sunSvg);
  mainRow.appendChild(tempEl);
  mainRow.appendChild(condBlock);
  card.appendChild(mainRow);

  if (Array.isArray(data.hourly) && data.hourly.length > 0) {
    const strip = document.createElement('div');
    strip.className = 'weather-hourly-strip';
    for (const slot of data.hourly.slice(0, 6)) {
      const col = document.createElement('div');
      col.className = 'weather-hour-slot';
      const t = document.createElement('span');
      t.className = 'weather-hour-time';
      t.textContent = slot.time || '';
      const p = document.createElement('span');
      p.className = 'weather-hour-precip';
      p.textContent = slot.precipPct !== undefined ? `${slot.precipPct}%` : '';
      const deg = document.createElement('span');
      deg.className = 'weather-hour-temp';
      deg.textContent = slot.tempC !== undefined ? `${slot.tempC}°` : '';
      col.appendChild(t);
      if (p.textContent) col.appendChild(p);
      col.appendChild(deg);
      strip.appendChild(col);
    }
    card.appendChild(strip);
  }

  return card;
}

function buildKpiCard(data: {
  title?: string;
  value?: string;
  subtitle?: string;
  badge?: string;
}): HTMLElement {
  const card = document.createElement('div');
  card.className = 'rich-kpi-card';

  const head = document.createElement('div');
  head.className = 'kpi-head';
  const title = document.createElement('span');
  title.className = 'kpi-title';
  title.textContent = data.title || 'Resumo';
  head.appendChild(title);

  if (data.badge) {
    const badge = document.createElement('span');
    badge.className = 'kpi-badge';
    badge.textContent = data.badge;
    head.appendChild(badge);
  }
  card.appendChild(head);

  if (data.value) {
    const val = document.createElement('div');
    val.className = 'kpi-value';
    val.textContent = data.value;
    card.appendChild(val);
  }

  if (data.subtitle) {
    const sub = document.createElement('div');
    sub.className = 'kpi-subtitle';
    sub.textContent = data.subtitle;
    card.appendChild(sub);
  }

  return card;
}

export function buildSuggestionsRow(
  items: string[],
  onSuggestionClick?: (prompt: string) => void
): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'followups-wrap';

  const title = document.createElement('div');
  title.className = 'followups-title';
  title.textContent = 'Se quiser explorar mais:';
  wrap.appendChild(title);

  const grid = document.createElement('div');
  grid.className = 'followups-grid';
  for (const label of items.slice(0, 3)) {
    if (!label || typeof label !== 'string') continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'followup-card';
    const text = document.createElement('span');
    text.textContent = label.trim();
    const arrow = document.createElement('span');
    arrow.className = 'followup-arrow';
    arrow.textContent = '↳';
    btn.appendChild(text);
    btn.appendChild(arrow);
    btn.addEventListener('click', () => {
      onSuggestionClick?.(label.trim());
    });
    grid.appendChild(btn);
  }
  wrap.appendChild(grid);
  return wrap;
}

function renderStandardMarkdown(markdown: string): HTMLElement {
  const container = document.createElement('div');
  container.className = 'md-body';

  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Imagem Markdown segura ![alt](https://...)
    const imgMatch = trimmed.match(/^!\[([^\]]*)\]\((https:\/\/[^\s)]+)\)$/);
    if (imgMatch && isSafeHttpUrl(imgMatch[2])) {
      const fig = document.createElement('figure');
      fig.className = 'md-figure';
      const img = document.createElement('img');
      img.src = imgMatch[2];
      img.alt = imgMatch[1] || 'Imagem';
      img.loading = 'lazy';
      fig.appendChild(img);
      if (imgMatch[1]) {
        const cap = document.createElement('figcaption');
        cap.textContent = imgMatch[1];
        fig.appendChild(cap);
      }
      container.appendChild(fig);
      i++;
      continue;
    }

    // Bloco de codigo
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      const pre = document.createElement('pre');
      pre.className = 'md-code-block';
      const code = document.createElement('code');
      code.textContent = codeLines.join('\n');
      pre.appendChild(code);
      container.appendChild(pre);
      continue;
    }

    // Linha horizontal
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      container.appendChild(document.createElement('hr'));
      i++;
      continue;
    }

    // Cabecalhos
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length + 1, 5);
      const heading = document.createElement(`h${level}`);
      appendInlineMarkdown(heading, headingMatch[2]);
      container.appendChild(heading);
      i++;
      continue;
    }

    // Tabela Markdown
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(trimmed);
      const table = document.createElement('table');
      table.className = 'md-table';
      const thead = document.createElement('thead');
      const trHead = document.createElement('tr');
      for (const h of headers) {
        const th = document.createElement('th');
        appendInlineMarkdown(th, h);
        trHead.appendChild(th);
      }
      thead.appendChild(trHead);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      i += 2;
      while (i < lines.length && lines[i].trim().includes('|')) {
        const rowCells = splitTableRow(lines[i]);
        const tr = document.createElement('tr');
        for (let c = 0; c < headers.length; c++) {
          const td = document.createElement('td');
          appendInlineMarkdown(td, rowCells[c] || '');
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
        i++;
      }
      table.appendChild(tbody);
      container.appendChild(table);
      continue;
    }

    // Citacao
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      const bq = document.createElement('blockquote');
      appendInlineMarkdown(bq, quoteLines.join(' '));
      container.appendChild(bq);
      continue;
    }

    // Lista nao ordenada
    if (/^[-*]\s+/.test(trimmed)) {
      const ul = document.createElement('ul');
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        const li = document.createElement('li');
        appendInlineMarkdown(li, lines[i].trim().replace(/^[-*]\s+/, ''));
        ul.appendChild(li);
        i++;
      }
      container.appendChild(ul);
      continue;
    }

    // Lista ordenada
    if (/^\d+\.\s+/.test(trimmed)) {
      const ol = document.createElement('ol');
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const li = document.createElement('li');
        appendInlineMarkdown(li, lines[i].trim().replace(/^\d+\.\s+/, ''));
        ol.appendChild(li);
        i++;
      }
      container.appendChild(ol);
      continue;
    }

    // Paragrafo normal
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(#{1,4}\s+|[-*]\s+|\d+\.\s+|```|>|---|\*\*\*|!\[)/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    const p = document.createElement('p');
    appendInlineMarkdown(p, paraLines.join(' '));
    container.appendChild(p);
  }

  return container;
}

export function extractSuggestionsFromMarkdown(rawText: string): {
  bodyText: string;
  suggestions: string[];
} {
  let suggestions: string[] = [];
  const bodyText = rawText.replace(/<suggestions>\s*([\s\S]*?)\s*<\/suggestions>/gi, (_m, jsonStr: string) => {
    try {
      const parsed = JSON.parse(jsonStr);
      if (Array.isArray(parsed)) {
        suggestions = parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      }
    } catch {
      // ignora JSON malformado
    }
    return '';
  });
  return { bodyText: bodyText.trim(), suggestions };
}

export function renderMarkdownToElement(
  rawText: string,
  onSuggestionClick?: (prompt: string) => void,
  options?: { omitSuggestions?: boolean }
): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'md-rich-root';

  let text = rawText;

  // Extrai card de clima opcional <weather_card>{...}</weather_card>
  text = text.replace(/<weather_card>\s*([\s\S]*?)\s*<\/weather_card>/gi, (_m, jsonStr: string) => {
    try {
      const parsed = JSON.parse(jsonStr) as WeatherCardData;
      wrapper.appendChild(buildWeatherCard(parsed));
    } catch {
      // ignora JSON malformado
    }
    return '';
  });

  // Extrai card de KPI/cotacao opcional <kpi_card>{...}</kpi_card>
  text = text.replace(/<kpi_card>\s*([\s\S]*?)\s*<\/kpi_card>/gi, (_m, jsonStr: string) => {
    try {
      const parsed = JSON.parse(jsonStr) as {
        title?: string;
        value?: string;
        subtitle?: string;
        badge?: string;
      };
      wrapper.appendChild(buildKpiCard(parsed));
    } catch {
      // ignora JSON malformado
    }
    return '';
  });

  const { bodyText, suggestions } = extractSuggestionsFromMarkdown(text);
  if (bodyText) {
    wrapper.appendChild(renderStandardMarkdown(bodyText));
  }

  if (!options?.omitSuggestions && suggestions.length > 0) {
    wrapper.appendChild(buildSuggestionsRow(suggestions, onSuggestionClick));
  }

  return wrapper;
}
