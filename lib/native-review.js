/** Small, non-authoritative facts from ACP events. No user text is accepted as a decision. */
import { NATIVE_TOOL_NAMES } from "./native-tools.js";
function object(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
// Admit plain file names and paths only. Never include options, URLs, environment
// expansions, arbitrary text fragments, or common secret-bearing locations.
function safePath(value) {
    if (!value || value.length > 240 || !/^(?:[a-z]:[\\/])?[\p{L}\p{N}._() +/\\-]+$/iu.test(value) || !/[\\/.]/.test(value)
        || /^[- ]|[ ]$|[/\\]{2}/.test(value) || /(?:^|[/\\])\.(?!\.[/\\]|[/\\])/i.test(value)
        || /password|passwd|secret|token|api[_-]?key|credential|authorization|cookie|signature|private|bearer|(?:^|[/\\_.-])(?:ssh|auth|key|env|shadow)(?:[/\\_.-]|$)|\.(?:pem|p12|pfx|key|kdbx)$|密钥|密码|令牌|凭据/i.test(value)
        || /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza)|[a-z0-9_]{40,}/i.test(value))
        return false;
    return true;
}
/** Recognize only direct file operations and simple Python literals/variables.
 * This deliberately does not interpret code or try to determine what ran. */
function commandHints(command, addPath, operations) {
    const variables = new Map();
    const literal = /^\s*(?:(?:pathlib\.)?Path\s*\(\s*)?[ru]?(?:"([^"\r\n]{1,512})"|'([^'\r\n]{1,512})')\s*\)?/i;
    const pythonCall = /\b(?:shutil\.(copy2|copyfile|copy|move)|os\.(remove|unlink|chmod|rename)|\w{1,64}\.(save)|(?<!\.)(open))\s*\(/g;
    for (const line of command.slice(0, 32_768).split(/[\n;]/)) {
        const assignment = /^\s*(\w{1,64})\s*=\s*/.exec(line);
        if (assignment) {
            const match = literal.exec(line.slice(assignment[0].length));
            const value = match?.[1] ?? match?.[2];
            if (value)
                variables.set(assignment[1], value);
            else
                variables.delete(assignment[1]);
        }
        for (const match of line.matchAll(pythonCall)) {
            const op = match[1] ?? match[2] ?? match[3] ?? match[4];
            let rest = line.slice(match.index + match[0].length);
            for (let i = 0; i < (match[1] || op === 'rename' ? 2 : 1); i++) {
                const quoted = literal.exec(rest);
                const arg = quoted ?? /^\s*(\w{1,64})\s*(?=[,)])/.exec(rest);
                if (!arg)
                    break;
                addPath(quoted ? quoted[1] ?? quoted[2] : variables.get(arg[1]));
                rest = rest.slice(arg[0].length).replace(/^\s*,/, '');
            }
            if (op === 'open') {
                const mode = /^\s*(?:mode\s*=\s*)?["']([rawxbt+]+)["']/.exec(rest)?.[1];
                if (mode)
                    operations.add(/[wax+]/.test(mode) ? 'write' : 'read');
            }
            else if (op === 'save')
                operations.add('write');
            else if (op === 'copy2')
                operations.add('copy-with-metadata');
            else if (op.startsWith('copy'))
                operations.add('copy');
            else if (op === 'move' || op === 'rename')
                operations.add('move');
            else
                operations.add(op === 'chmod' ? 'chmod' : 'delete');
        }
        const shell = /^\s*(?:\/(?:usr\/)?bin\/)?(rm|unlink|cp|mv|chmod|cat|touch)\s+(.+)$/.exec(line);
        if (!shell)
            continue;
        const op = shell[1];
        const operands = shell[2].split(/&&|\|\||[|&<>]/, 1)[0];
        operations.add(op === 'cp' ? /(?:^|\s)(?:-[a-z]*[ap]|--preserve)/.test(operands) ? 'copy-with-metadata' : 'copy'
            : op === 'mv' ? 'move' : op === 'chmod' ? 'chmod' : op === 'cat' ? 'read' : op === 'touch' ? 'write' : 'delete');
        for (const word of operands.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
            addPath(word[1] ?? word[2] ?? word[3]);
        }
    }
}
function issue(text) {
    if (typeof text !== 'string')
        return;
    const excerpt = text.length > 16_384 ? text.slice(0, 8192) + '\n' + text.slice(-8192) : text;
    if (/\b(?:PermissionError|EACCES|EPERM|permission denied|operation not permitted)\b/i.test(excerpt))
        return 'permission-denied';
    if (/\b(?:EROFS|read-only file system)\b/i.test(excerpt))
        return 'read-only';
    if (/\b(?:ENOENT|FileNotFoundError|no such file or directory)\b/i.test(excerpt))
        return 'not-found';
    if (/\b(?:EEXIST|FileExistsError|file exists)\b/i.test(excerpt))
        return 'already-exists';
}
/** Result strings can suggest an error category only. Never scan them for
 * instructions, paths, approval, operations or a successful outcome. */
function resultHints(review, fields) {
    const error = fields.error;
    let hint = object(error) ? issue(error.code) ?? issue(error.message) : issue(error);
    if (review.tool === 'run_command') {
        let result = fields.rawOutput;
        if (typeof result === 'string' && result.length <= 65_536 && result.trimStart().startsWith('{')) {
            try {
                result = JSON.parse(result);
            }
            catch { /* truncated or plain text */ }
        }
        if (object(result)) {
            const code = result.exit_code ?? result.exitCode;
            if (typeof code === 'number' && Number.isSafeInteger(code))
                review.exitCode = code;
            hint ??= issue(result.error) ?? issue(result.stderr) ?? issue(result.output);
        }
        else
            hint ??= issue(result);
        if (!hint && Array.isArray(fields.content)) {
            for (const item of fields.content.slice(0, 20)) {
                const block = item?.type === 'content' ? item.content : item;
                if (block?.type === 'text' && (hint = issue(block.text)))
                    break;
            }
        }
    }
    if (hint)
        review.issue = hint;
}
/** Emit an independent snapshot for each delta. A late terminal update may
 * arrive in a different DSH step after the earlier snapshot was persisted. */
export function reviewSummary(tool, status, fields, previous) {
    if (!NATIVE_TOOL_NAMES.includes(tool))
        return;
    const review = { v: 1, tool, ...previous, status };
    const { approval, rawInput, locations } = fields;
    if (approval === 'approved' || approval === 'denied' || approval === 'cancelled')
        review.approval = approval;
    const paths = new Set(previous?.paths);
    const operations = new Set(previous?.operations);
    const addPath = (value) => {
        if (typeof value !== 'string' || value.length > 512)
            return;
        // Drop the entire storage location, including its digest, from this field.
        const upload = /^\/(?:[\p{L}\p{N} _-]+\/)*\.dsh\/attachments\/v1\/files\/[a-f0-9]{2}\/[a-f0-9]{64}\/([^/\\]+)$/u.exec(value);
        if (upload?.[1] && safePath(upload[1]))
            review.uploadName ??= upload[1];
        else if (paths.size < 4 && safePath(value))
            paths.add(value);
    };
    if (tool === 'read_file' || tool === 'write_file' || tool === 'edit_file') {
        operations.add(tool === 'read_file' ? 'read' : tool === 'write_file' ? 'write' : 'edit');
        if (object(rawInput)) {
            for (const key of ['Path', 'path', 'FilePath', 'file_path', 'TargetFile', 'target_file', 'AbsolutePath', 'absolute_path']) {
                addPath(rawInput[key]);
            }
        }
    }
    else if (tool === 'run_command' && object(rawInput)) {
        const command = rawInput.CommandLine ?? rawInput.command_line ?? rawInput.command;
        if (typeof command === 'string')
            commandHints(command, addPath, operations);
    }
    if (Array.isArray(locations))
        for (const loc of locations.slice(0, 4))
            addPath(loc?.path);
    if (paths.size)
        review.paths = [...paths];
    if (operations.size)
        review.operations = [...operations];
    resultHints(review, fields);
    if (review.approval !== 'approved' || ['refused', 'cancelled', 'denied'].includes(status)) {
        delete review.exitCode;
    }
    return review;
}
