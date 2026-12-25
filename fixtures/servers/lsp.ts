/** A language server for tests: every line containing BUG is an error, WARN a warning. */
let buffer = Buffer.alloc(0);

function send(message: object): void {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

function publish(uri: string, text: string): void {
  const diagnostics = text.split('\n').flatMap((line, i) => {
    const at = line.search(/BUG|WARN/);
    if (at < 0) return [];
    const range = { start: { line: i, character: at }, end: { line: i, character: at + 3 } };
    return [{ range, severity: line.includes('BUG') ? 1 : 2, message: `found ${line.slice(at)}` }];
  });
  send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics } });
}

for await (const chunk of process.stdin) {
  buffer = Buffer.concat([buffer, chunk as Buffer]);
  for (;;) {
    const split = buffer.indexOf('\r\n\r\n');
    if (split < 0) break;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, split).toString())![1]);
    if (buffer.length < split + 4 + length) break;
    const message = JSON.parse(buffer.subarray(split + 4, split + 4 + length).toString());
    buffer = buffer.subarray(split + 4 + length);
    if (message.method === 'initialize') send({ id: message.id, result: { capabilities: {} } });
    else if (message.method === 'textDocument/didOpen') publish(message.params.textDocument.uri, message.params.textDocument.text);
    else if (message.method === 'textDocument/didChange') publish(message.params.textDocument.uri, message.params.contentChanges[0].text);
  }
}
