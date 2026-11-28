#!/usr/bin/env node
/**
 * Adaptador opcional de Chrome Native Messaging (stdin/stdout com prefixo uint32 little-endian).
 * Encaminha mensagens recebidas do navegador para uma ponte local ou responde ping.
 */
function writeNativeMessage(payload: unknown): void {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([header, json]));
}

let buffer = Buffer.alloc(0);

process.stdin.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const len = buffer.readUInt32LE(0);
    if (buffer.length < 4 + len) break;
    const raw = buffer.subarray(4, 4 + len).toString('utf8');
    buffer = buffer.subarray(4 + len);

    try {
      const msg = JSON.parse(raw) as { id?: string; type?: string };
      if (msg.type === 'ping') {
        writeNativeMessage({ id: msg.id, ok: true, result: { pong: Date.now(), mode: 'native' } });
      } else {
        writeNativeMessage({
          id: msg.id || 'unknown',
          ok: false,
          error: 'Native host standalone ativo; utilize o daemon WebSocket para clientes MCP externos.'
        });
      }
    } catch {
      // Mensagem malformada ignorada.
    }
  }
});
