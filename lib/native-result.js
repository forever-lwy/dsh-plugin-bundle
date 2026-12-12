/**
 * Invoked by agy as a PostToolUse command. Forward just the result of this
 * call to its parent ACP front. Never forward the hook's full context, user
 * prompt, workspace details, or environment. No authority to approve calls.
 */
import { request } from 'node:http';
async function report() {
    const port = Number(process.env.DSH_AGY_RESULT_PORT);
    const token = process.env.DSH_AGY_RESULT_TOKEN;
    if (!token || !Number.isInteger(port) || port < 1 || port > 65535)
        return;
    let size = 0;
    const data = [];
    for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > 16 * 1024 * 1024)
            return;
        data.push(chunk);
    }
    const event = JSON.parse(Buffer.concat(data).toString('utf8'));
    if (event?.hookEventName !== 'PostToolUse' || !event.toolCall)
        return;
    const { id, name } = event.toolCall;
    const session = event.conversationId ?? event.rootConversationId;
    if (!id || !name || !session || (event.result === undefined && !event.error))
        return;
    // The receiver also bounds and redacts individual text fields for history.
    const bounded = (value) => typeof value === 'string' && value.length > 64_000
        ? value.slice(0, 32_000) + '\n[truncated]\n' + value.slice(-32_000) : value;
    const body = JSON.stringify({ session, id, name, result: bounded(event.result), error: bounded(event.error) });
    if (Buffer.byteLength(body) > 512 * 1024)
        return;
    await new Promise(resolve => {
        const req = request({
            host: '127.0.0.1', port, path: '/native-result', method: 'POST',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            signal: AbortSignal.timeout(2000), agent: false,
        }, res => {
            res.resume();
            res.on('end', resolve);
            res.on('error', () => resolve());
        });
        req.on('error', () => resolve());
        req.end(body);
    });
}
// Observational only. Never overwrite the result, even on a transport error.
try {
    await report();
}
catch { /* ACP may still supply rawOutput and content. */ }
process.stdout.write('{}\n');
