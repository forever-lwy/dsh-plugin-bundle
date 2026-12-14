import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { resolveDshHome } from "./preflight.js";
const FILES = new Set(['read_file', 'write_file', 'edit_file']);
const DIRECTORIES = new Set(['list_dir', 'find_by_name', 'grep_search']);
const FILE_PATHS = new Set(['path', 'filepath', 'absolutepath', 'targetfile']);
const DIRECTORY_PATHS = new Set(['path', 'directory', 'directorypath', 'searchdirectory', 'searchpath', 'absolutepath']);
// Only accept known non-path fields. New arguments (including secondary
// targets or flags to follow links) need review until their meaning is known.
const VALUE_FIELDS = new Set([
    'description', 'instruction', 'complexity', 'startline', 'endline', 'offset', 'limit', 'count',
    'content', 'codecontent', 'filecontent', 'overwrite', 'append', 'emptyfile',
    'targetcontent', 'replacementcontent', 'allowmultiple', 'oldstring', 'newstring', 'replaceall',
    'query', 'pattern', 'regex', 'isregex', 'caseinsensitive', 'matchperline', 'type',
    'maxdepth', 'maxresults', 'fullpath', 'respectgitignore', 'recursive',
]);
function record(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
function field(key) {
    return key.toLowerCase().replaceAll('_', '');
}
function safeValue(name, key, value) {
    // A presentation label can accompany ACP input. Never use it as a target.
    if (key === 'toolsummary')
        return typeof value === 'string';
    if ((name === 'find_by_name' && key === 'pattern')
        || ['includes', 'excludes', 'include', 'exclude', 'includepattern', 'excludepattern', 'extensions'].includes(key)) {
        return (Array.isArray(value) ? value : [value]).every(v => typeof v === 'string' && !/^[/~]|[\\:]|\.\./.test(v));
    }
    if (VALUE_FIELDS.has(key))
        return ['string', 'number', 'boolean'].includes(typeof value);
    if (key === 'targetlinterrorids')
        return Array.isArray(value) && value.every(v => typeof v === 'number' || typeof v === 'string');
    if (name === 'edit_file' && (key === 'replacementchunks' || key === 'edits')) {
        // In agy's Edits array, Target and Replacement are literal file text.
        return Array.isArray(value) && value.every(chunk => record(chunk) && Object.entries(chunk).every(([k, v]) => (VALUE_FIELDS.has(field(k)) || ['target', 'replacement'].includes(field(k))) && typeof v !== 'object'));
    }
    return false;
}
// Do not let path.resolve erase a link/.. traversal. Leading ../ is safe
// relative to the already verified physical ACP working directory.
function absolutePath(value, cwd) {
    if (typeof value !== 'string' || !value || value !== value.trim()
        || /[\x00-\x1f\x7f*?{}[\]%$\ud800-\udfff]|^~|^[/\\]{2}/u.test(value))
        return;
    if (process.platform === 'win32') {
        if (/^[/\\]|^[a-z]:(?![/\\])/i.test(value) || value.replace(/^[a-z]:/i, '').includes(':'))
            return;
        if (value.split(/[/\\]/).some(part => part !== '.' && part !== '..'
            && (/[. ]$/.test(part) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))))
            return;
    }
    else if (/[:\\]/.test(value))
        return;
    const absolute = isAbsolute(value);
    if (!absolute && !cwd)
        return;
    let canAscend = !absolute;
    for (const part of value.split(/[/\\]/)) {
        if (part === '..' && !canAscend)
            return;
        if (part && part !== '.' && part !== '..')
            canAscend = false;
    }
    return absolute ? resolve(value) : resolve(cwd, value);
}
// Inspect the existing prefix even for new files. A dangling link is never
// considered a new file. Only metadata is needed, never file contents.
function inspect(path, external = false) {
    let prefix = path;
    let stat = lstatSync(prefix, { throwIfNoEntry: false });
    while (!stat) {
        if (prefix === dirname(prefix))
            return;
        prefix = dirname(prefix);
        stat = lstatSync(prefix, { throwIfNoEntry: false });
    }
    if (stat.isSymbolicLink() || realpathSync.native(prefix) !== prefix)
        return;
    if (prefix !== path)
        return stat.isDirectory() ? 'missing' : undefined;
    if (stat.isDirectory())
        return 'directory';
    if (external && process.platform !== 'win32' && !(stat.mode & 0o004))
        return;
    if (stat.isFile() && stat.nlink === 1)
        return 'file';
}
function inside(root, path) {
    const rel = relative(root, path);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}
// Only undefined may fall through to the ordinary workspace checks.
// A broad workspace cannot grant access to other sessions or account data.
function internalFile(scope, name, target) {
    const app = absolutePath(scope.appDir);
    if (!app || app === parse(app).root)
        return false;
    // Account homes can be configured outside DSH_HOME, including under a
    // workspace. Don't fall through to ordinary-file handling for a peer.
    if (scope.otherAppDirs?.some(dir => inside(dir, target)))
        return false;
    if (!inside(app, target))
        return;
    if (!FILES.has(name) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(scope.acpSessionId))
        return false;
    const [area, id, section, ...parts] = relative(app, target).split(sep);
    if (area === 'mcp' && id === 'dsh' && section && !parts.length) {
        const tool = /^([a-zA-Z0-9_-][a-zA-Z0-9_.-]*)\.json$/.exec(section)?.[1];
        return name === 'read_file' && (section === 'instructions.md' || (!!tool && scope.toolNames.has(tool)))
            && inspect(target) === 'file';
    }
    if (area !== 'brain' || id !== scope.acpSessionId)
        return false;
    if (section === '.system_generated') {
        return name === 'read_file' && parts.length === 3 && parts[0] === 'steps' && /^\d+$/.test(parts[1])
            && /^(?:output\.txt|media_\d+\.(?:png|jpe?g|webp|gif))$/.test(parts[2])
            && inspect(target) === 'file';
    }
    if (section !== 'scratch' || !parts.length || parts.some(p => p.startsWith('.'))
        || inspect(join(app, 'brain', id, 'scratch')) !== 'directory')
        return false;
    const type = inspect(target);
    return type === 'file' || (type === 'missing' && name === 'write_file');
}
// Outside the workspace only allow individual, ordinary source/document
// files. Never infer that an entire directory is free of sensitive data.
function ordinaryExternalFile(path) {
    const normalized = path.toLowerCase().replaceAll('\\', '/');
    if (/^(?:[a-z]:)?\/(?:dev|proc|sys|run|etc|root|boot|var|windows|programdata)(?:\/|$)/.test(normalized))
        return false;
    if (normalized.split('/').some(part => part.startsWith('.') ||
        /secret|credential|password|passwd|token|private|auth|key|cookie|session|history|shadow|backup|config|settings|appdata|ssh|kube|(?:^|[._-])env(?:[._-]|$)|密钥|密码|凭据|令牌/.test(part)))
        return false;
    return /(?:\/(?:readme|license|notice|makefile)|\.(?:md|txt|rst|html?|css|[cm]?[jt]sx?|py|go|rs|c|cc|cpp|h|hpp|java|sh|json|toml|ya?ml|xml))$/.test(normalized);
}
// DSH installs even published README files as 0600. Recognize only package
// root documentation under the actual DSH home, including scoped packages.
// No exception for arbitrary Markdown, settings, storage, or session data.
function externalReadAllowed(target) {
    const home = absolutePath(resolveDshHome());
    if (home) {
        const rel = relative(home, target);
        if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
            const parts = rel.split(sep);
            const [profiles, profile, modules, ...pkg] = parts;
            const file = pkg.pop();
            if (profiles !== 'profiles' || !profile || profile.startsWith('.') || modules !== 'node_modules'
                || !file || !/^(?:readme|license|changelog|notice)(?:\.[a-z]{2}(?:[-_][a-z]{2,4}){0,2})?(?:\.(?:md|txt|rst))?$/i.test(file)
                || !/^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/.test(pkg.join('/')))
                return false;
            return inspect(target) === 'file' && lstatSync(join(dirname(target), 'package.json')).isFile();
        }
    }
    return ordinaryExternalFile(target) && inspect(target, true) === 'file';
}
/** False leaves the request on the normal DSH approval path. */
export function canAutoApproveNativeTool(policy, name, details, cwd, scope) {
    if (policy?.mode !== 'workspace-write' || (!FILES.has(name) && !DIRECTORIES.has(name)))
        return false;
    try {
        const root = absolutePath(policy.workspaceRoot);
        if (!root || root === parse(root).root || inspect(root) !== 'directory')
            return false;
        const base = absolutePath(cwd);
        if (cwd !== undefined && (!base || inspect(base) !== 'directory'))
            return false;
        const request = JSON.parse(details);
        if (!record(request) || !record(request.rawInput))
            return false;
        const keys = FILES.has(name) ? FILE_PATHS : DIRECTORY_PATHS;
        let target;
        for (const [key, value] of Object.entries(request.rawInput)) {
            const k = field(key);
            if (keys.has(k)) {
                if (target)
                    return false;
                target = absolutePath(value, base);
                if (!target)
                    return false;
            }
            else if (!safeValue(name, k, value))
                return false;
        }
        if (!target)
            return false;
        if (request.locations !== undefined && (!Array.isArray(request.locations)
            || request.locations.some(loc => !record(loc) || absolutePath(loc.path, base) !== target)))
            return false;
        if (scope) {
            const internal = internalFile(scope, name, target);
            if (internal !== undefined)
                return internal;
        }
        const rel = relative(root, target);
        if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
            return name === 'read_file' && externalReadAllowed(target);
        }
        const type = inspect(target);
        if (FILES.has(name))
            return type === 'file' || type === 'missing';
        return type === 'directory' || (name === 'grep_search' && type === 'file');
    }
    catch {
        return false;
    }
}
