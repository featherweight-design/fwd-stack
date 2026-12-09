// What the secret-print guard decides about one Bash command. Pure, so the rule is testable
// without a hook payload; secret-print-guard.mjs feeds it the command from the PreToolUse event.
//
// A command's output lands in the session transcript, so a command that prints a secret leaks it
// there. This denies the common ways an agent prints one by accident:
//
//   - dumping the environment: `env` or `printenv`, `export -p`, a bare `set`, `declare -x`;
//   - reading a `.env` file (`.env`, `.env.local`, `.envrc`, ...) with a pager or text tool;
//     templates (`.env.example`, `.env.sample`, `.env.template`) are fine;
//   - listing process command lines, which can carry secrets: `pgrep -f/-a/-l`, and `ps` unless
//     its columns are limited with `-o` to fields that are not the command line;
//   - inline code (`node -e`, `python -c`, `bun -e`, `deno eval`, `ruby -e`, `perl -e`, or a
//     heredoc fed to one) that touches the environment, unless every touch only tests presence:
//     `Boolean(process.env.X)`, `!!process.env.X`, `'X' in process.env`, `bool(os.getenv('X'))`;
//   - reading `/proc/<pid>/environ` or `/proc/<pid>/cmdline`;
//   - reading or sending a stored CLI login (Claude Code's `.credentials.json`, `~/.aws/credentials`,
//     `.netrc`, `.git-credentials`, `.pypirc`, `gh/hosts.yml`, `.docker/config.json`), from any
//     command but a metadata one or from inline code, or printing a keychain password with
//     `security find-generic-password -w`/`-g`, `dump-keychain -d` or `export` without `-o`;
//   - a recursive `grep -r` or any `rg` over a folder that holds one of those, whatever its filters;
//   - a recursive `grep -r` (or `rg --hidden`/`-uu`) over a folder that holds a `.env` file,
//     unless `--exclude`/`--include` (or an `rg -g` glob) keeps .env files out;
//   - `echo`/`printf` of a variable whose name marks it secret (`$API_KEY`, `$DATABASE_URL`,
//     `$GH_TOKEN`) when the output reaches the terminal; piping it into another program or
//     redirecting it to a file is fine.
//
// The command is parsed the way a shell splits it: pipes, `&&`, `||`, `;`, `&`, newlines,
// subshells, `$(...)`, backticks and process substitution all yield separate commands, and each is
// judged after peeling off leading assignments and wrappers (sudo, env, exec, command, nohup,
// nice, time, timeout, stdbuf, watch, xargs). `bash -c`/`sh -c`/`eval` strings and shell heredocs
// are parsed again. Quoted text is data, so a commit message or an `echo` that merely mentions
// `env` is not a match. Anything the parser cannot follow (variables, `find -exec`, remote
// commands) passes: this is a guard against accidents, not a sandbox.

const SAFE_DUMP =
  "Check one key's presence instead: node -e 'console.log(Boolean(process.env.KEY))'.";
const SAFE_FILE =
  "To see which env files exist, run ls -la .env*; to check a key is set, print only presence, e.g. grep -c '^KEY=' .env.";
const SAFE_PROC =
  'Find a process with pgrep -x <name>, or list processes with ps -o pid=,comm=; check one is alive with kill -0 <pid>.';

// ---------------------------------------------------------------------------------------------
// Parsing

const isSpace = (c) => c === ' ' || c === '\t';

class Parser {
  constructor(src) {
    this.src = src;
    this.i = 0;
    this.segments = []; // every simple command found, at any nesting depth
  }

  // Reads commands until the end of input, or until an unmatched `)` when `inParen` is set.
  sequence(inParen) {
    const s = this.src;
    let seg = this.newSegment();
    let word = null; // { text, quoted, bare }
    let redirect = null; // pending redirect operator awaiting its target word
    let pendingHeredocs = [];
    let depth = 0;

    const endWord = () => {
      if (word === null) return;
      if (redirect) {
        if (redirect === '<<' || redirect === '<<-')
          pendingHeredocs.push({
            seg,
            delim: word.text,
            strip: redirect === '<<-',
          });
        else seg.redirects.push({ op: redirect, target: word.text });
        redirect = null;
      } else {
        seg.words.push(word.text);
        if (word.bare) seg.bare.add(word.text);
      }
      word = null;
    };
    const endSegment = () => {
      endWord();
      redirect = null;
      seg = this.newSegment();
    };
    const append = (text, quoted = false) => {
      if (word === null) word = { text: '', quoted: false, bare: false };
      word.text += text;
      if (quoted) word.quoted = true;
      else if (text !== '') word.bare = true;
    };

    while (this.i < s.length) {
      const c = s[this.i];
      if (isSpace(c)) {
        endWord();
        this.i++;
      } else if (c === '\n') {
        endSegment();
        this.i++;
        for (const h of pendingHeredocs)
          h.seg.heredocs.push(this.heredocBody(h));
        pendingHeredocs = [];
      } else if (c === '#' && word === null) {
        while (this.i < s.length && s[this.i] !== '\n') this.i++;
      } else if (c === '\\') {
        if (s[this.i + 1] === '\n') this.i += 2;
        else {
          append(s[this.i + 1] ?? '', true);
          this.i += 2;
        }
      } else if (c === "'") {
        const end = s.indexOf("'", this.i + 1);
        const stop = end === -1 ? s.length : end;
        append(s.slice(this.i + 1, stop), true);
        this.i = stop + 1;
      } else if (c === '"') {
        this.i++;
        append(this.doubleQuoted(), true);
      } else if (c === '`') {
        this.i++;
        append(this.backtick());
      } else if (c === '$') {
        append(this.dollar(false));
      } else if (c === ';' || c === '|') {
        const piped = c === '|' && s[this.i + 1] !== '|' ? seg : null;
        endSegment();
        if (piped) piped.pipeTo = seg;
        this.i++;
        while (s[this.i] === ';' || s[this.i] === '|' || s[this.i] === '&')
          this.i++;
      } else if (c === '&') {
        if (s[this.i + 1] === '>') {
          endWord();
          this.i += s[this.i + 2] === '>' ? 3 : 2;
          redirect = '>';
        } else {
          // A lone `&` sends the segment it ends to the background.
          const ended = seg;
          endSegment();
          if (s[this.i + 1] !== '&') ended.background = true;
          this.i++;
          if (s[this.i] === '&') this.i++;
        }
      } else if ((c === '<' || c === '>') && s[this.i + 1] === '(') {
        // Process substitution: its command runs, so parse it.
        endWord();
        this.i += 2;
        const from = this.segments.length;
        this.sequence(true);
        this.markSub(from);
        this.seg = seg;
        append(c === '<' ? '/dev/fd/63' : '/dev/fd/62');
      } else if (c === '<' || c === '>') {
        // A bare number right before the operator is a file descriptor, not an argument.
        if (word && !word.quoted && /^\d+$/.test(word.text)) word = null;
        endWord();
        let op = c;
        this.i++;
        if (c === '<' && s.startsWith('<<', this.i)) {
          op = '<<<';
          this.i += 2;
        } else if (c === '<' && s[this.i] === '<') {
          op = '<<';
          this.i++;
          if (s[this.i] === '-') {
            op = '<<-';
            this.i++;
          }
        } else if (s[this.i] === '>' || s[this.i] === '|') this.i++;
        else if (s[this.i] === '&') {
          // `>&2` or `<&0`: duplicate a descriptor, no file involved.
          this.i++;
          while (this.i < s.length && /[\d-]/.test(s[this.i])) this.i++;
          continue;
        }
        redirect = op === '<<<' ? '<<<' : op;
      } else if (
        c === '(' &&
        word !== null &&
        /[@+?*!/]$/.test(word.text) &&
        !redirect
      ) {
        // A glob group glued to a path word (@(x), *(D), ~/.aws/(x)) is part of the word.
        let level = 0;
        const start = this.i;
        while (this.i < s.length) {
          if (s[this.i] === '(') level++;
          else if (s[this.i] === ')' && --level === 0) {
            this.i++;
            break;
          }
          this.i++;
        }
        append(s.slice(start, this.i));
      } else if (c === '(') {
        depth++;
        endSegment();
        this.i++;
      } else if (c === ')') {
        if (depth === 0 && inParen) {
          this.i++;
          break;
        }
        if (depth > 0) depth--;
        endSegment();
        this.i++;
      } else {
        append(c);
        this.i++;
      }
    }
    endWord();
    for (const h of pendingHeredocs) h.seg.heredocs.push('');
  }

  newSegment() {
    // `expands`: names of variables the shell expands in this command (not single-quoted).
    const seg = {
      words: [],
      redirects: [],
      heredocs: [],
      expands: [],
      // Texts of words with any unquoted part, which the shell may expand or glob.
      bare: new Set(),
      pipeTo: null,
    };
    this.segments.push(seg);
    this.seg = seg;
    return seg;
  }

  heredocBody({ delim, strip }) {
    const s = this.src;
    const lines = [];
    while (this.i < s.length) {
      let end = s.indexOf('\n', this.i);
      if (end === -1) end = s.length;
      const line = s.slice(this.i, end);
      this.i = end + 1;
      if ((strip ? line.replace(/^\t+/, '') : line) === delim) break;
      lines.push(line);
    }
    return lines.join('\n');
  }

  // After the opening quote; returns the text and leaves the cursor past the closing quote.
  doubleQuoted() {
    const s = this.src;
    let out = '';
    while (this.i < s.length && s[this.i] !== '"') {
      const c = s[this.i];
      if (c === '\\' && '"\\$`\n'.includes(s[this.i + 1] ?? '')) {
        if (s[this.i + 1] !== '\n') out += s[this.i + 1];
        this.i += 2;
      } else if (c === '`') {
        this.i++;
        out += this.backtick();
      } else if (c === '$') out += this.dollar(true);
      else {
        out += c;
        this.i++;
      }
    }
    this.i++;
    return out;
  }

  // After the opening backtick: parses the inner command and returns a placeholder.
  backtick() {
    const s = this.src;
    let inner = '';
    while (this.i < s.length && s[this.i] !== '`') {
      if (s[this.i] === '\\' && this.i + 1 < s.length) {
        inner += s[this.i + 1];
        this.i += 2;
      } else inner += s[this.i++];
    }
    this.i++;
    this.parseNested(inner);
    return '$(...)';
  }

  // At a `$`: command substitution, arithmetic, `${...}`, `$'...'`, or a plain `$`.
  dollar(inDouble) {
    const s = this.src;
    if (s.startsWith('$((', this.i)) {
      let depth = 0;
      const start = this.i;
      this.i++;
      while (this.i < s.length) {
        if (s[this.i] === '(') depth++;
        else if (s[this.i] === ')' && --depth === 0) {
          this.i++;
          break;
        }
        this.i++;
      }
      return s.slice(start, this.i);
    }
    if (s[this.i + 1] === '(') {
      const outer = this.seg;
      this.i += 2;
      const from = this.segments.length;
      this.sequence(true);
      this.markSub(from);
      this.seg = outer;
      return '$(...)';
    }
    if (s[this.i + 1] === '{') {
      const end = s.indexOf('}', this.i);
      const stop = end === -1 ? s.length : end + 1;
      const text = s.slice(this.i, stop);
      this.i = stop;
      // `${#X}` is a length and `${X:+set}` a presence test; neither prints the value.
      const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(:?\+)?/.exec(text);
      if (m && !m[2]) this.seg.expands.push(m[1]);
      return text;
    }
    if (!inDouble && s[this.i + 1] === "'") {
      this.i += 2;
      let out = '';
      while (this.i < s.length && s[this.i] !== "'") {
        if (s[this.i] === '\\' && this.i + 1 < s.length) {
          out += s[this.i + 1];
          this.i += 2;
        } else out += s[this.i++];
      }
      this.i++;
      return out;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(this.i + 1))?.[0];
    if (name) {
      this.seg.expands.push(name);
      this.i += 1 + name.length;
      return '$' + name;
    }
    this.i++;
    return '$';
  }

  parseNested(src) {
    const p = new Parser(src);
    p.sequence(false);
    const from = this.segments.length;
    this.segments.push(...p.segments);
    this.markSub(from);
  }

  // Commands found inside `$(...)`, backticks or process substitution feed the command around them.
  markSub(from) {
    for (const g of this.segments.slice(from)) g.sub = true;
  }
}

export function parseCommands(command) {
  const p = new Parser(String(command));
  p.sequence(false);
  return p.segments.filter((g) => g.words.length || g.redirects.length);
}

// ---------------------------------------------------------------------------------------------
// Shared helpers

export const basename = (w) => w.slice(w.lastIndexOf('/') + 1);
const isAssignment = (w) => /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(w);
export const isOption = (w) => w.length > 1 && w.startsWith('-');

const TEMPLATE_SUFFIX = /\.(example|sample|template|dist)$/;
// A .env-style file: basename starts with `.env` (`.env`, `.env.local`, `.envrc`, `.env*`).
export function isSecretEnvFile(path) {
  // Case-folded: macOS file systems treat `.Env` and `.env` as the same file.
  const b = basename(path).toLowerCase();
  return b.startsWith('.env') && !TEMPLATE_SUFFIX.test(b);
}
const PROC_SECRET = /^\/proc\/[^/]+\/(environ|cmdline)$/;
// Stored CLI logins: a live account token sits in each of these, so printing one leaks it.
// Claude Code's `.credentials.json` (Linux, or a custom CLAUDE_CONFIG_DIR), AWS, git, netrc, PyPI,
// GitHub CLI and Docker. Matched on the path's tail, case-folded; a glob in the last segment counts
// when it could expand to one (`.cred*`, `*.json` beside a known folder).
const CREDENTIAL_TAILS = [
  ['.credentials.json'],
  ['.netrc'],
  ['.git-credentials'],
  ['.pypirc'],
  ['.aws', 'credentials'],
  ['gh', 'hosts.yml'],
  ['.docker', 'config.json'],
];
// The one place shell glob semantics live. `seg` is a path segment from a command word, `name` a
// credential file name. Conservative by default: a `*`, `?` or bracket expression may match a
// dotfile, because dotglob (bash), glob_dots (zsh), GLOBIGNORE and the zsh `(D)` qualifier all
// make a glob expand to one, and a command that reads content would then print the login.
// Bracket expressions (`[.]x`, `[!x]*`, `[^x]*`) count as any one character. There is no
// names-only exception: a regex cannot tell every way dotfile globbing gets switched on, so a glob
// stays able to match a dotfile wherever it appears, in a folder segment or a `for` word list too.
// Brace lists are expanded (`{a,b}x` is `ax` and `bx`, `{a..c}` is `a`, `b`, `c`) and each word is
// matched on its own, so a jq filter such as `{state,files}` names no login file. A list or range
// that cannot be expanded (over 64 words, a mixed range) and a parameter expansion with a comma
// (`${VAR:-a,b}`) may match anything, as do extglob or zsh groups (`@(x)`, `+(x)`, `(x)`). A bare
// `{}` (an xargs or find placeholder), prose such as `fix(scope)` and anything with a space are
// not groups.
const EXT_GROUP = /(^|[@+?*!])\(/;
const BRACE_LIST = /\{[^{}]*,[^{}]*\}/;
// A parameter expansion with a comma (`${VAR:-a,b}`) is not a list of words, so it stays "may match
// anything" (the old conservative reading). A range (`{1..3}`, `{a..c}`, `{1..9..2}`) is expanded
// below like a list.
const PARAM_COMMA = /\$\{[^{}]*,[^{}]*\}/;
const BRACE_RANGE = /\{(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?\}/;
const BRACE_RANGE_ALL = new RegExp(BRACE_RANGE.source, 'g');
// The words a range expands to, or null when it is mixed (`{1..c}`) or longer than 64.
function rangeWords([, from, to, step]) {
  const numeric = /\d/.test(from);
  if (numeric !== /\d/.test(to)) return null;
  const a = numeric ? Number(from) : from.charCodeAt(0);
  const b = numeric ? Number(to) : to.charCodeAt(0);
  const by = Math.abs(Number(step)) || 1;
  if (Math.abs(b - a) / by + 1 > 64) return null;
  const out = [];
  for (let v = a; a <= b ? v <= b : v >= b; v += a <= b ? by : -by)
    out.push(numeric ? String(v) : String.fromCharCode(v));
  return out;
}
// Every word the brace lists and ranges in `seg` expand to (`{a,b}x` is `ax` and `bx`), or null when
// there are more than 64 or a range cannot be read, which the caller reads as "may match anything".
// A jq filter such as `{state,files:[.files[].path]}` is a brace list whose words name no login
// file; reading it as a wildcard denied `gh pr view --jq '{...}'`.
function braceWords(seg) {
  let words = [seg];
  for (let guard = 0; guard < 8; guard++) {
    const next = [];
    let expanded = false;
    for (const w of words) {
      const range = w.match(BRACE_RANGE);
      const list = w.match(BRACE_LIST);
      const m = range && (!list || range.index <= list.index) ? range : list;
      if (!m) {
        next.push(w);
        continue;
      }
      expanded = true;
      const alts = m === range ? rangeWords(m) : m[0].slice(1, -1).split(',');
      if (alts === null) return null;
      for (const alt of alts)
        next.push(w.slice(0, m.index) + alt + w.slice(m.index + m[0].length));
    }
    words = next;
    if (words.length > 64) return null;
    if (!expanded) return words;
  }
  return null;
}
function shellGlobMatch(seg, name) {
  if (seg === name) return true;
  if (!/\s/.test(seg) && EXT_GROUP.test(seg)) return true;
  if (!/\s/.test(seg) && PARAM_COMMA.test(seg)) return true;
  if (!/\s/.test(seg) && (BRACE_LIST.test(seg) || BRACE_RANGE.test(seg))) {
    // A segment that is only ranges (`{1..100}`) expands to digits or letters: no login name.
    if (seg.replace(BRACE_RANGE_ALL, '') === '') return false;
    const words = braceWords(seg);
    return words === null || words.some((w) => shellGlobMatch(w, name));
  }
  if (!/[*?[]/.test(seg)) return false;
  const re = seg
    .replace(/\[[^\]]*\]/g, '?')
    .replace(/[.+^${}()|\\[\]]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${re}$`).test(name);
}
// A glob in a folder segment is as conservative as one in the file name, and `**` (which the regex
// reads as `*`) stands for any depth. Relaxing it for `*/config.json` or `~/*/credentials` is not
// safe: shell options that make a glob reach dot folders can be set outside the command text (a
// sourced file, BASH_ENV, ENV, ZDOTDIR, --rcfile, eval of encoded text), so no gate on the command
// can be complete. The cost is a false positive on a folder glob over a plain `config.json`.
const folderMatch = shellGlobMatch;
let probing = false; // inside the caller's probe, which calls isCredentialFile on literal names
let cwdNow = null; // the caller's working directory, for a relative path
let oldDir = null; // the directory before the last `cd`: `cd -`, `$OLDPWD`, `~-`
const OLDPWD_WORD = /^(\$\{oldpwd\}|\$oldpwd|~-)(?=\/|$)/i;
const expandOld = (raw) =>
  oldDir === null ? raw : raw.replace(OLDPWD_WORD, oldDir);
export function isCredentialFile(word, cwd = cwdNow) {
  let raw = String(word)
    .replace(/^@/, '')
    .replace(/^--?[A-Za-z][\w-]*=/, '');
  raw = expandOld(raw);
  // A brace list that spans a slash (`~/{.aws/credentials,x}`) would be cut apart by the split
  // below. Each word it expands to is judged as a path of its own; a list that cannot be expanded
  // is read as naming a login file.
  if (
    /\{[^{}/]*\/[^{}]*,[^{}]*\}|\{[^{}]*,[^{}]*\/[^{}]*\}/.test(raw) &&
    !/\s/.test(raw)
  ) {
    const words = braceWords(raw);
    return words === null || words.some((w) => isCredentialFile(w, cwd));
  }
  // A relative name typed from inside the folder (`cat credentials` in ~/.aws) still names the file.
  if (cwd && !/^[/~$]/.test(raw)) raw = `${cwd}/${raw}`;
  const path = raw.toLowerCase();
  // `.` and `..` segments are resolved first: `~/.aws/./credentials` and `~/.aws/x/../credentials`.
  const parts = [];
  for (const part of path.split('/').filter(Boolean)) {
    if (part === '.') continue;
    if (part === '..' && parts.length && parts[parts.length - 1] !== '..')
      parts.pop();
    else parts.push(part);
  }
  const hits = CREDENTIAL_TAILS.filter((tail) => {
    if (parts.length < tail.length) return false;
    const end = parts.slice(-tail.length);
    const last = tail.length - 1;
    return tail.every((name, k) =>
      k === last ? shellGlobMatch(end[k], name) : folderMatch(end[k], name),
    );
  });
  if (hits.length === 0) return false;
  // A file named in full is a login file. A glob in the last segment is one only when the folder it
  // reads could hold a login file, which the caller's probe of the disk answers: `*.json` in a
  // scratch folder cannot expand to a stored login. Without a probe, a folder glob, an unresolved
  // `$` or a folder the probe cannot judge, the glob stays conservative.
  const literal = hits.some((tail) => parts.at(-1) === tail.at(-1));
  if (literal || credentialProbe === null || probing) return true;
  const slash = raw.lastIndexOf('/');
  const dir = slash === -1 ? '.' : raw.slice(0, slash) || '/';
  if (/[*?[{($]/.test(dir)) return true;
  probing = true;
  try {
    return credentialProbe(dir) !== false;
  } finally {
    probing = false;
  }
}
// Commands that look at a file without printing what is in it.
const CREDENTIAL_SAFE = new Set([
  'ls',
  'stat',
  'test',
  '[',
  'du',
  'chmod',
  'chown',
  'rm',
  'touch',
]);
const SAFE_CRED =
  "A stored login is a live token. To check you are signed in, run the CLI's own status command (e.g. `claude auth status`) instead.";

// Walks a command's arguments. `valueOpts` are short letters (or long names) whose value is the
// next word unless attached. Returns positionals and the option values seen.
function scanArgs(args, valueOpts = '', longValueOpts = []) {
  const positionals = [];
  const values = []; // { opt, value }
  const flags = []; // short letters and long names seen
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') {
      positionals.push(...args.slice(k + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
      flags.push(name);
      if (eq !== -1) values.push({ opt: name, value: a.slice(eq + 1) });
      else if (longValueOpts.includes(name) && k + 1 < args.length)
        values.push({ opt: name, value: args[++k] });
    } else if (isOption(a)) {
      for (let j = 1; j < a.length; j++) {
        const letter = a[j];
        flags.push(letter);
        if (valueOpts.includes(letter)) {
          const rest = a.slice(j + 1);
          if (rest) values.push({ opt: letter, value: rest });
          else if (k + 1 < args.length)
            values.push({ opt: letter, value: args[++k] });
          break;
        }
      }
    } else positionals.push(a);
  }
  return { positionals, values, flags };
}

// ---------------------------------------------------------------------------------------------
// Wrappers: commands that run another command given as their arguments.

// Value-taking options per wrapper, so the wrapped command is found after them.
const WRAPPERS = {
  sudo: { value: 'ugpChDrtUT' },
  doas: { value: 'uC' },
  nohup: { value: '' },
  builtin: { value: '' },
  exec: { value: 'a' },
  nice: { value: 'n' },
  stdbuf: { value: 'ioe' },
  xargs: {
    // GNU -i, -l and -e take only an attached value, so they are plain flags here.
    value: 'InPLEdsa',
    long: [
      'max-args',
      'max-procs',
      'max-lines',
      'delimiter',
      'eof',
      'arg-file',
      'replace',
    ],
  },
};
const KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'do',
  'while',
  'until',
  '!',
  '{',
  '}',
  'time',
]);

// Splits the leading wrappers off a command. Returns { words } for the command that actually
// runs, { envDump: true } for `env` with no command, { skip: true } for a lookup like
// `command -v`, or { nested: string } for `env -S` and `watch`.
export function unwrap(words) {
  let w = words.slice();
  let chdir = null; // `env -C dir` / `env --chdir=dir`: the wrapped command runs there
  for (;;) {
    while (w.length && (isAssignment(w[0]) || KEYWORDS.has(w[0]))) {
      // `time -p cmd`
      if (w[0] === 'time' && w[1] === '-p') w.shift();
      w.shift();
    }
    if (!w.length) return { words: w, chdir };
    const name = basename(w[0]);
    if (name === 'command') {
      const rest = w.slice(1);
      let k = 0;
      while (k < rest.length && isOption(rest[k])) {
        if (/[vV]/.test(rest[k])) return { skip: true };
        k++;
      }
      w = rest.slice(k);
      continue;
    }
    if (name === 'env') {
      let k = 1;
      while (k < w.length) {
        const a = w[k];
        if (a === '--') {
          k++;
          break;
        }
        if (isAssignment(a)) {
          k++;
          continue;
        }
        if (/^-[a-zA-Z]*S$/.test(a) || a === '--split-string')
          return { nested: w.slice(k + 1).join(' ') };
        if (a.startsWith('--split-string=') || /^-[a-zA-Z]*S./.test(a))
          return { nested: a.replace(/^--split-string=|^-[a-zA-Z]*S/, '') };
        if (/^-[a-zA-Z0-9]*C$/.test(a) || a === '--chdir')
          chdir = w[k + 1] ?? chdir;
        else if (a.startsWith('--chdir=')) chdir = a.slice(8);
        if (
          /^-[a-zA-Z0-9]*[uCP]$/.test(a) ||
          a === '--unset' ||
          a === '--chdir'
        )
          k += 2;
        else if (isOption(a) || a === '-') k++;
        else break;
      }
      if (k >= w.length) return { envDump: true };
      w = w.slice(k);
      continue;
    }
    if (name === 'timeout') {
      // Options, then the duration, then the command verbatim (its own flags included).
      let k = 1;
      while (k < w.length && isOption(w[k])) {
        const a = w[k];
        k +=
          /^-[a-zA-Z]*[sk]$/.test(a) || a === '--signal' || a === '--kill-after'
            ? 2
            : 1;
        if (a === '--') break;
      }
      w = w.slice(k + 1);
      continue;
    }
    if (name === 'watch') {
      // watch hands its arguments to `sh -c`, so a quoted command is one word: judge it as a
      // command line.
      let k = 1;
      while (k < w.length && isOption(w[k])) {
        const a = w[k];
        k += /^-[a-zA-Z]*[nqd]$/.test(a) || a === '--interval' ? 2 : 1;
        if (a === '--') break;
      }
      return { nested: w.slice(k).join(' ') };
    }
    const spec = WRAPPERS[name];
    if (!spec) return { words: w, chdir };
    const rest = w.slice(1);
    let k = 0;
    while (k < rest.length && isOption(rest[k])) {
      const a = rest[k];
      if (a === '--') {
        k++;
        break;
      }
      if (a.startsWith('--')) {
        const n = a.slice(2);
        k += spec.long?.includes(n) ? 2 : 1;
        continue;
      }
      // nice -5: a niceness, not a flag cluster
      if (name === 'nice' && /^-\d+$/.test(a)) {
        k++;
        continue;
      }
      let consumed = 1;
      for (let j = 1; j < a.length; j++) {
        if (spec.value.includes(a[j])) {
          if (j === a.length - 1) consumed = 2;
          break;
        }
      }
      k += consumed;
    }
    w = rest.slice(k);
  }
}

// ---------------------------------------------------------------------------------------------
// Rules

export const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);

// Text tools that print a file's contents (or most of it).
const READERS = new Set([
  'cat',
  'tac',
  'nl',
  'head',
  'tail',
  'less',
  'more',
  'most',
  'bat',
  'batcat',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',
  'sed',
  'awk',
  'gawk',
  'mawk',
  'nawk',
  'strings',
  'xxd',
  'od',
  'hexdump',
  'sort',
  'uniq',
  'diff',
  'paste',
  'column',
  'tr',
  'cut',
  'base64',
  'basenc',
  'fold',
  'rev',
  'pr',
  'expand',
  'unexpand',
  'fmt',
  'iconv',
  'jq',
  'yq',
]);
// Readers whose first positional argument is a pattern or program, not a file.
const PATTERN_FIRST = {
  grep: {
    value: 'efABCmdD',
    patternOpts: 'ef',
    long: ['regexp', 'file'],
    valueLong: ['exclude', 'include', 'exclude-dir'],
  },
  egrep: {
    value: 'efABCmdD',
    patternOpts: 'ef',
    long: ['regexp', 'file'],
    valueLong: ['exclude', 'include', 'exclude-dir'],
  },
  fgrep: {
    value: 'efABCmdD',
    patternOpts: 'ef',
    long: ['regexp', 'file'],
    valueLong: ['exclude', 'include', 'exclude-dir'],
  },
  rg: {
    value: 'efABCmgtTMj',
    patternOpts: 'ef',
    long: ['regexp', 'file'],
    globOpts: ['g', 'glob', 'iglob'],
  },
  ag: { value: 'ABCmGg', patternOpts: '', long: [] },
  ack: { value: 'ABCm', patternOpts: '', long: [] },
  sed: { value: 'ef', patternOpts: 'ef', long: ['expression', 'file'] },
  awk: { value: 'fvF', patternOpts: 'f', long: ['file'] },
  gawk: { value: 'fvF', patternOpts: 'f', long: ['file'] },
  mawk: { value: 'fvF', patternOpts: 'f', long: ['file'] },
  nawk: { value: 'fvF', patternOpts: 'f', long: ['file'] },
  tr: { value: '', patternOpts: '', long: [], allPatterns: true },
  jq: { value: 'f', patternOpts: 'f', long: ['from-file'] },
  yq: { value: '', patternOpts: '', long: [] },
};
const READER_VALUES = {
  head: 'nc',
  tail: 'ncsF',
  xxd: 'cglos',
  od: 'AjNtw',
  sort: 'tkoST',
  cut: 'bcdf',
  fold: 'w',
  iconv: 'ft',
};
const ROOTISH = new Set([
  '',
  '.',
  './',
  '..',
  '../',
  '~',
  '~/',
  '/',
  '*',
  '.*',
]);

// Set by secretDecision for one call: (dir) => true | false | null, whether a folder holds a .env
// file (null when it cannot tell). Without one, the guard assumes a root-like or absolute path,
// or one built from a variable, holds one, and a relative subfolder does not.
let credentialProbe = null;
// Only an answer from the caller counts: unlike .env files, there is no fail-closed guess.
const holdsCredentialFile = (root) => credentialProbe?.(root) === true;

let envProbe = null;
function holdsEnvFile(root) {
  const known = envProbe?.(root);
  if (known === true || known === false) return known;
  return ROOTISH.has(root) || root.startsWith('/') || root.includes('$');
}

function readerRule(name, args, redirects) {
  const sources = redirects.filter((r) => r.op === '<').map((r) => r.target);
  if (sources.some((t) => PROC_SECRET.test(t)))
    return `reading a process's environment or command line prints its secrets. ${SAFE_PROC}`;
  if (!READERS.has(name)) {
    if (sources.some(isSecretEnvFile))
      return `feeding a .env file into a command can print its values. ${SAFE_FILE}`;
    return null;
  }
  // `sed -i` rewrites the file in place and prints nothing.
  if (name === 'sed' && args.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a)))
    return null;
  const pf = PATTERN_FIRST[name];
  const { positionals, values, flags } = scanArgs(
    args,
    pf ? pf.value : (READER_VALUES[name] ?? ''),
    pf ? [...pf.long, ...(pf.globOpts ?? []), ...(pf.valueLong ?? [])] : [],
  );
  // grep -c / -l / -q report counts, names or an exit code, never the matching lines.
  const QUIET = [
    'c',
    'l',
    'L',
    'q',
    'count',
    'quiet',
    'silent',
    'files-with-matches',
    'files-without-match',
  ];
  if (
    pf?.patternOpts.includes('e') &&
    name !== 'sed' &&
    flags.some((f) => QUIET.includes(f))
  )
    return null;
  let files = positionals;
  const afterPattern = () =>
    flags.some(
      (f) =>
        (f.length === 1 && pf.patternOpts.includes(f)) || pf.long.includes(f),
    )
      ? positionals
      : positionals.slice(1);
  // A recursive search from a project root also reads the .env files in it: grep -r does not
  // skip hidden files, and rg does with --hidden or -uu.
  const recursive =
    ['grep', 'egrep', 'fgrep'].includes(name) &&
    flags.some((f) =>
      ['r', 'R', 'recursive', 'dereference-recursive'].includes(f),
    );
  const hiddenRg =
    name === 'rg' &&
    (flags.includes('hidden') ||
      args.some((a) => /^-[a-zA-Z]*u[a-zA-Z]*u/.test(a)) ||
      flags.includes('.'));
  // A folder that holds a stored login is refused whatever the filters: an include or exclude
  // aimed at .env files does not keep the login file out, and plain rg searches a named root's
  // visible files (~/.aws/credentials, gh/hosts.yml).
  if (
    (recursive || name === 'rg') &&
    (afterPattern().length ? afterPattern() : ['.']).some(holdsCredentialFile)
  )
    return `a recursive \`${name}\` over a folder that holds a stored login prints its token lines. Search the files you mean by name instead. ${SAFE_CRED}`;
  if (recursive || hiddenRg) {
    const globs = values.filter(
      (v) => v.opt === 'include' || pf.globOpts?.includes(v.opt),
    );
    // An include filter (or a positive rg glob) that no .env file matches keeps them all out.
    const positive = globs.filter((v) => !v.value.startsWith('!'));
    const excluded =
      values.some(
        (v) =>
          (v.opt === 'exclude' && v.value.toLowerCase().startsWith('.env')) ||
          (pf.globOpts?.includes(v.opt) && /^!.*\.env/i.test(v.value)),
      ) ||
      (positive.length > 0 &&
        !positive.some((v) => v.value.toLowerCase().includes('.env')));
    const roots = afterPattern();
    if (!excluded && (roots.length ? roots : ['.']).some(holdsEnvFile))
      return `a recursive \`${name}\` from the project root also searches .env files and prints matching secret lines. Search source folders (e.g. src/), use rg without --hidden, or add ${name === 'rg' ? "-g '!.env*'" : "--exclude='.env*'"}. ${SAFE_FILE}`;
  }
  if (pf) {
    if (pf.allPatterns) files = [];
    else {
      files = afterPattern();
    }
  }
  const globs = values
    .filter((v) => pf?.globOpts?.includes(v.opt) || v.opt === 'include')
    .map((v) => v.value);
  const all = [...files, ...sources, ...globs];
  if (all.some((f) => PROC_SECRET.test(f)))
    return `reading a process's environment or command line prints its secrets. ${SAFE_PROC}`;
  if (all.some(isSecretEnvFile))
    return `\`${name}\` on a .env file prints its secret values into the transcript. ${SAFE_FILE}`;
  return null;
}

function dumpRule(name, args) {
  if (name === 'printenv')
    return `\`printenv\` prints environment values, which can include secrets. ${SAFE_DUMP}`;
  const names = args.filter((a) => !isOption(a) && a !== '--');
  if (name === 'export' && names.length === 0)
    return `\`export${args.length ? ' ' + args.join(' ') : ''}\` lists every exported variable and its value. ${SAFE_DUMP}`;
  if (name === 'readonly' && names.length === 0)
    return `\`readonly\` with no names prints every read-only variable and its value. ${SAFE_DUMP}`;
  if (name === 'set' && args.length === 0)
    return `a bare \`set\` prints every shell variable and its value. ${SAFE_DUMP}`;
  if ((name === 'declare' || name === 'typeset') && names.length === 0) {
    if (args.some((a) => /^[-+][a-zA-Z]*[fF]/.test(a))) return null;
    return `\`${name}\` with no names prints every variable and its value. ${SAFE_DUMP}`;
  }
  return null;
}

// The git subcommand and the index of its first argument, past the global options. Options that
// take a value in a separate word are skipped with it.
const GIT_VALUE_OPTS =
  /^(-[Cc]|--(git-dir|work-tree|namespace|config-env|exec-path))$/;
const GIT_NO_INDEX = /^--no-i/; // git accepts any unique prefix of --no-index
function gitSubcommand(args) {
  let k = 0;
  while (k < args.length && isOption(args[k]))
    k += GIT_VALUE_OPTS.test(args[k]) ? 2 : 1;
  return { sub: args[k], rest: k + 1 };
}
// Indexes of git pathspec globs that cannot reach a login file: a glob after `--` of grep, log,
// diff or show, or any positional of ls-files. Git matches it against tracked files or a tree, not
// the home credential folders. Only a glob quoted whole (the shell would expand a bare one against
// the filesystem), relative, with no `..`, and not named like a dot folder qualifies. `--no-index`
// reads the filesystem, so nothing is exempt there.
function gitPathspecGlobs(name, args, seg) {
  const out = new Set();
  if (name !== 'git' || args.some((a) => GIT_NO_INDEX.test(a))) return out;
  const { sub, rest } = gitSubcommand(args);
  let from = -1;
  if (sub === 'ls-files') from = rest;
  else if (['grep', 'log', 'diff', 'show'].includes(sub)) {
    const dash = args.indexOf('--', rest);
    if (dash !== -1) from = dash + 1;
  }
  if (from === -1) return out;
  for (let i = from; i < args.length; i++) {
    const a = args[i];
    if (
      /[*?[{]/.test(a) &&
      /^[\w*?[]/.test(a) &&
      !a.includes('..') &&
      !seg.bare.has(a) &&
      !(sub === 'ls-files' && isOption(a))
    )
      out.add(i);
  }
  return out;
}
// Any command but a metadata one, given a stored login file as an argument or a redirect, can print
// or send its token (`cat`, `jq`, `openssl -in`, `curl -d @file`).
function credentialRule(name, args, seg) {
  const sources = seg.redirects
    .filter((r) => r.op === '<')
    .map((r) => r.target);
  if (sources.some((t) => isCredentialFile(t)))
    return `feeding a stored login file into a command can print its token. ${SAFE_CRED}`;
  // `du --files0-from` prints the lines of the file it is given, so it is not names-only.
  const safe =
    CREDENTIAL_SAFE.has(name) &&
    !(name === 'du' && args.some((a) => /^--files0-from/.test(a)));
  const specs = gitPathspecGlobs(name, args, seg);
  if (!safe && args.some((a, i) => !specs.has(i) && isCredentialFile(a)))
    return `\`${name}\` on a stored login file can print or send its token. ${SAFE_CRED}`;
  // `git show rev:.netrc` prints a tracked login file straight from the object store.
  if (
    name === 'git' &&
    ['show', 'cat-file', 'archive', 'diff', 'blame'].includes(
      gitSubcommand(args).sub,
    ) &&
    args.some(
      (a) =>
        a.includes(':') && isCredentialFile(a.slice(a.lastIndexOf(':') + 1)),
    )
  )
    return `\`git\` on a stored login file can print or send its token. ${SAFE_CRED}`;
  return null;
}

// Folders that hold a stored login, as paths under the home folder. A command that names one, or
// a path inside one, is refused unless it is names-only: `ls`, `stat`, `du`, `test`, `[ ]`, or
// `find`/`fd` with no exec or print action and not piped on. That is an allowlist: tar, zip, cp -r,
// rsync, diff -r, git grep --no-index, fd -x and a find piped to a shell all dump a folder, and a
// blocklist of readers never ends. Matched literally anywhere (`.aws`, `.docker`, `.config/gh`)
// and, for a glob, only at the home position, where `*` can reach a dot folder.
// `readersOnly`: `.claude` holds scripts and settings that are run and read all the time, so it
// is refused only to a recursive reader or an archiver, never to `node ~/.claude/x.mjs`.
const CREDENTIAL_FOLDERS = [
  { path: ['.aws'] },
  { path: ['.docker'] },
  { path: ['.config', 'gh'] },
  { path: ['.claude'], readersOnly: true },
];
// `cd` prints nothing; the directories it enters are tracked by `judge` for later words.
const NAMES_ONLY = new Set([...CREDENTIAL_SAFE, '[[', 'cd', 'pushd']);
// Programs that only count, trim or cut the names a names-only command prints. None may read a
// file list (`sort --files0-from=-` reads every file `find -print0` names), so `sort`, `grep`
// and `cat` are not here.
const NAMES_SINKS = new Set(['wc', 'head', 'tail', 'uniq', 'cut', 'tr']);
const FIND_ACTIONS =
  /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;
// Any single-dash cluster with x or X (`-Hx`, `-HX`, `-Ix`) or --exec / --exec-batch, with or without `=`.
// No tail anchor: the command can be attached (`-x/bin/cat`, `-Hx/bin/cat`).
const FD_ACTIONS = /^(-[A-Za-z0-9]*[xX]|--exec)/;
// A word as path parts: `~`, `$HOME` and `/Users/<name>` are one home marker; `.` and `..` resolve.
function pathParts(word) {
  let raw = String(word)
    .replace(/^@/, '')
    .replace(/^--?[A-Za-z][\w-]*=/, '');
  raw = expandOld(raw).toLowerCase();
  if (cwdNow && !/^[/~$]/.test(raw)) raw = `${cwdNow.toLowerCase()}/${raw}`;
  raw = raw.replace(/^(\$\{home\}|\$home)(?=\/|$)/, '~');
  const parts = [];
  for (const part of raw.split('/').filter(Boolean)) {
    if (part === '.') continue;
    if (part === '..' && parts.length && parts[parts.length - 1] !== '..')
      parts.pop();
    else parts.push(part);
  }
  if ((parts[0] === 'users' || parts[0] === 'home') && parts.length > 1)
    parts.splice(0, 2, '~');
  else if (parts[0] === 'root') parts[0] = '~';
  return { parts, anchored: raw.startsWith('/') || raw.startsWith('~') };
}
// The folder a word names or sits inside, or null.
function folderHit(word) {
  const { parts } = pathParts(word);
  for (const f of CREDENTIAL_FOLDERS) {
    const n = f.path.length;
    for (let i = f.readersOnly ? 1 : 0; i + n <= parts.length; i++) {
      const literal = f.path.every((name, k) => parts[i + k] === name);
      const home = parts[0] === '~' && i === 1;
      if (
        (!f.readersOnly && literal) ||
        (f.readersOnly && home && literal) ||
        (home && f.path.every((name, k) => shellGlobMatch(parts[i + k], name)))
      )
        return f;
    }
  }
  return null;
}
// A word that is an ancestor of a credential folder (`~`, `~/.`, `$HOME`, `/Users/x`, `~/.config`, `/`).
function isAncestor(word) {
  const { parts, anchored } = pathParts(word);
  if (!anchored) return false;
  return CREDENTIAL_FOLDERS.some((f) => {
    const full = ['~', ...f.path];
    return (
      (parts.length < full.length &&
        parts.every((part, k) => shellGlobMatch(part, full[k]))) ||
      (parts.length === 1 && (parts[0] === 'users' || parts[0] === 'home'))
    );
  });
}
function namesOnly(name, args, seg) {
  if (seg.sub) return false;
  for (let p = seg.pipeTo; p; p = p.pipeTo)
    if (
      !NAMES_SINKS.has(basename(p.words[0] ?? '')) ||
      p.words.some((a) => /^--files0?-from/.test(a))
    )
      return false;
  if (name === 'du' && args.some((a) => /^--files0-from/.test(a))) return false;
  if (name === 'find') return !args.some((a) => FIND_ACTIONS.test(a));
  if (name === 'fd' || name === 'fdfind')
    return !args.some((a) => FD_ACTIONS.test(a));
  return NAMES_ONLY.has(name);
}
const SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack']);
const ARCHIVERS = new Set([
  'tar',
  'bsdtar',
  'zip',
  'cpio',
  'rsync',
  '7z',
  '7za',
  'ditto',
]);
// Reads a whole tree from the root it is given: a search that recurses, an archiver, `cp -r`,
// `diff -r`, `git ... --no-index`, and `find`/`fd` that hand files on.
function recursiveReader(name, args, seg) {
  const flag = (re) => args.some((a) => !a.startsWith('--') && re.test(a));
  if (name === 'rg' || name === 'ag' || name === 'ack') return true;
  if (SEARCHERS.has(name))
    return (
      flag(/^-[A-Za-z0-9]*[rR]/) ||
      args.some((a) => a === '--recursive' || a === '--dereference-recursive')
    );
  if (ARCHIVERS.has(name)) return true;
  if (name === 'cp')
    return (
      flag(/^-[A-Za-z]*[rRa]/) ||
      args.includes('--recursive') ||
      args.includes('--archive')
    );
  if (name === 'diff')
    return flag(/^-[A-Za-z]*r/) || args.includes('--recursive');
  if (name === 'git') return args.some((a) => GIT_NO_INDEX.test(a));
  if (name === 'find' || name === 'fd' || name === 'fdfind')
    return !namesOnly(name, args, seg);
  return false;
}
function folderRule(name, args, seg) {
  const specs = gitPathspecGlobs(name, args, seg);
  const words = [
    ...args.filter(
      (a, i) => (!isOption(a) || a.includes('=')) && !specs.has(i),
    ),
    ...seg.redirects.filter((r) => r.op === '<').map((r) => r.target),
  ];
  const recursive = recursiveReader(name, args, seg);
  const inside = words.find((w) => {
    const f = folderHit(w);
    return f && (f.readersOnly ? recursive : !namesOnly(name, args, seg));
  });
  if (inside !== undefined)
    return `\`${name}\` on a folder that holds a stored login (or a path inside it) can print or send what it holds. Only names-only commands are allowed there: ls, stat, du, test, or find/fd with no exec and not piped on. ${SAFE_CRED}`;
  if (recursive && words.some((w) => !isOption(w) && isAncestor(w)))
    return `\`${name}\` over the home folder, a parent of it or \`/\` walks every stored login folder below it. Give a narrower folder, such as a project. ${SAFE_CRED}`;
  return null;
}

// macOS keychain, where Claude Code and other CLIs keep their logins on a Mac:
// `security find-generic-password -w` (or `-g`) prints the stored password, `dump-keychain -d`
// prints every one, and `export` without `-o` writes keys to stdout. Global options before the
// subcommand (`-q`, `-v`, `-p <prompt>`) are skipped, and option values are not read as flags.
const SECURITY_GLOBAL_VALUES = new Set(['p']);
// Option letters that take a value, per subcommand. Kept as letter lists: a secret scanner reads
// a "...-password" key mapped to a short string as a hardcoded password.
const SECURITY_VALUES = {
  'find-generic-password': ['a', 'c', 'C', 'D', 'G', 'j', 'l', 'r', 's', 't'],
  'find-internet-password': [
    'a',
    'c',
    'C',
    'D',
    'd',
    'l',
    'p',
    'r',
    'P',
    's',
    't',
    'S',
  ],
  'dump-keychain': [],
  export: ['k', 't', 'f', 'P', 'o'],
};
// The short flags of `args`, with every option's value (attached or next word) skipped.
function securityFlags(args, valueLetters) {
  const flags = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (!/^-[a-zA-Z]/.test(a)) continue;
    for (let j = 1; j < a.length; j++) {
      const f = a[j];
      flags.push(f);
      if (valueLetters.includes(f)) {
        if (j === a.length - 1) k++; // the value is the next word
        break; // the rest of this word is the value
      }
    }
  }
  return flags;
}
function keychainRule(name, args) {
  if (name !== 'security') return null;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i] === '--') {
      i++;
      break;
    }
    const last = args[i][args[i].length - 1];
    i += SECURITY_GLOBAL_VALUES.has(last) && args[i].length === 2 ? 2 : 1;
  }
  const sub = args[i];
  if (!(sub in SECURITY_VALUES)) return null;
  const flags = securityFlags(args.slice(i + 1), SECURITY_VALUES[sub]);
  if (sub.startsWith('find-') && flags.some((f) => f === 'w' || f === 'g'))
    return `\`security ${sub}\` with -w or -g prints the stored password into the transcript. To check an item exists, run it without -w or -g, which prints only its attributes.`;
  if (sub === 'dump-keychain' && flags.includes('d'))
    return '`security dump-keychain -d` prints every stored secret into the transcript. Run it without -d to list items by their attributes.';
  if (sub === 'export' && !flags.includes('o'))
    return '`security export` without -o writes the exported keys to the transcript. Write them to a file with -o instead.';
  return null;
}

function processRule(name, args) {
  if (name === 'pgrep') {
    const { flags } = scanArgs(args, 'uUgGPstFdLJ', [
      'parent',
      'pidfile',
      'terminal',
    ]);
    if (
      flags.some((f) =>
        ['f', 'a', 'l', 'full', 'list-full', 'list-name'].includes(f),
      )
    )
      return `\`pgrep\` with -f, -a or -l matches or prints full command lines, which can carry secrets. ${SAFE_PROC}`;
    return null;
  }
  if (name === 'ps') {
    // Columns limited with -o (or BSD `o`) to fields other than the command line are safe.
    const fields = [];
    let bsdEnv = false;
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      // Options that take a value (a user, pid, tty...): skip the value, it is not a cluster.
      if (
        /^-[a-zA-Z]*[UupCtGgqsN]$/.test(a) ||
        /^--(pid|ppid|user|group|tty|sid|sort)$/.test(a)
      ) {
        k++;
        continue;
      }
      if (a.startsWith('--format') || a === '-o' || a === '--o') {
        const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++k];
        if (v !== undefined) fields.push(v);
      } else if (/^-[a-zA-Z]*o/.test(a)) {
        const rest = a.slice(a.indexOf('o') + 1);
        const v = rest || args[++k];
        if (v !== undefined) fields.push(v);
        if (/^-[a-zA-Z]*E/.test(a)) bsdEnv = true;
      } else if (/^-[a-zA-Z]*E/.test(a)) bsdEnv = true;
      else if (/^[a-zA-Z]+$/.test(a)) {
        // BSD-style cluster: `aux`, `eww`, `axo`. `e` shows the environment.
        if (a.includes('e')) bsdEnv = true;
        if (a.includes('o')) {
          const v = a.slice(a.indexOf('o') + 1) || args[++k];
          if (v !== undefined) fields.push(v);
        }
      }
    }
    const names = fields
      .join(',')
      .split(/[\s,]+/)
      .map((f) => f.replace(/[=:].*$/, '').toLowerCase())
      .filter(Boolean);
    const UNSAFE = new Set(['args', 'command', 'cmd', 'cmdline']);
    if (!bsdEnv && names.length && !names.some((n) => UNSAFE.has(n)))
      return null;
    return `\`ps\` without a restricted column list prints full command lines, which can carry secrets. ${SAFE_PROC}`;
  }
  return null;
}

// --- inline code ---

const Q = `(?:'[^']*'|"[^"]*"|\`[^\`]*\`)`;
const JS_ACC = `(?:process\\.env|Bun\\.env|import\\.meta\\.env)(?:\\.[A-Za-z_$][\\w$]*|\\[\\s*${Q}\\s*\\])|Deno\\.env\\.get\\(\\s*${Q}\\s*\\)`;
const PY_ACC = `os\\.environ(?:\\.get\\(\\s*${Q}\\s*(?:,[^()]*)?\\)|\\[\\s*${Q}\\s*\\])|os\\.getenv\\(\\s*${Q}\\s*(?:,[^()]*)?\\)`;
const LANGS = {
  js: {
    presence: [
      new RegExp(`Boolean\\(\\s*(?:${JS_ACC})\\s*\\)`, 'g'),
      new RegExp(`!!\\s*(?:${JS_ACC})`, 'g'),
      new RegExp(`${Q}\\s+in\\s+(?:process\\.env|Bun\\.env)\\b`, 'g'),
      new RegExp(`Deno\\.env\\.has\\(\\s*${Q}\\s*\\)`, 'g'),
    ],
    reference:
      /process\s*(?:\.\s*env\b|\[\s*['"`]env['"`]\s*\])|\b(?:Deno|Bun)\s*\.\s*env\b|import\.meta\.env\b|\bprocess\.binding\b/,
    // `const { env } = process`, checked apart so a run of `{` cannot backtrack for long.
    destructure: /\{([^{}]{0,400})\}\s*=\s*process\b/g,
  },
  py: {
    presence: [
      new RegExp(`bool\\(\\s*(?:${PY_ACC})\\s*\\)`, 'g'),
      new RegExp(`${Q}\\s+in\\s+os\\.environ\\b`, 'g'),
    ],
    reference: /\benviron\b|\bgetenv\b/,
  },
  rb: {
    presence: [
      new RegExp(`ENV\\.(?:key|has_key|include)\\?\\(?\\s*${Q}\\s*\\)?`, 'g'),
      new RegExp(`!!\\s*ENV\\[\\s*${Q}\\s*\\]`, 'g'),
    ],
    reference: /\bENV\b/,
  },
  pl: {
    presence: [/\b(?:exists|defined)\s*\(?\s*\$ENV\{[^}]*\}\s*\)?/g],
    reference: /%ENV|\$ENV\s*\{|\bENV\b/,
  },
};
const CODE_ENV_FILE = new RegExp(
  `['"\`](?:[^'"\`\\s]*/)?\\.env(?!\\.(?:example|sample|template|dist)['"\`])[\\w.-]*['"\`]`,
);

const CODE_CREDENTIAL_FILE =
  /\.credentials\.json|\.git-credentials|\.netrc\b|\.pypirc|\.aws\/credentials|gh\/hosts\.yml|\.docker\/config\.json/i;

export function codeReason(code, lang) {
  const spec = LANGS[lang];
  if (/\/proc\/[^'"`\s]*\/(?:environ|cmdline)/.test(code))
    return `inline code that reads a process's environment or command line prints its secrets. ${SAFE_PROC}`;
  if (CODE_CREDENTIAL_FILE.test(code))
    return `inline code that opens a stored login file can print its token. ${SAFE_CRED}`;
  if (CODE_ENV_FILE.test(code))
    return `inline code that opens a .env file can print its values. ${SAFE_FILE}`;
  let rest = code;
  for (const re of spec.presence) rest = rest.replace(re, 'true');
  const destructured = [
    ...(spec.destructure ? rest.matchAll(spec.destructure) : []),
  ].some((m) => /\benv\b/.test(m[1]));
  if (destructured || spec.reference.test(rest))
    return `inline code that reads environment values can print secrets. Print only presence, exactly like node -e 'console.log(Boolean(process.env.KEY))' or python3 -c 'import os; print(bool(os.getenv("KEY")))'.`;
  return null;
}

// Pulls the inline code out of an interpreter call. Returns { codes, stdin } where `stdin` means
// the program comes from standard input (a heredoc), or null when this is not an interpreter.
function inlineCode(name, args) {
  const codes = [];
  let lang;
  let fileArg = false;
  if (name === 'node' || name === 'nodejs' || name === 'bun') {
    lang = 'js';
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (/^--(eval|print)=/.test(a)) codes.push(a.slice(a.indexOf('=') + 1));
      else if (a === '--eval' || a === '--print') codes.push(args[++k] ?? '');
      else if (/^-[a-zA-Z]*[ep][a-zA-Z]*$/.test(a) && !a.startsWith('--'))
        codes.push(args[++k] ?? '');
      else if (
        a === '-r' ||
        a === '--require' ||
        a === '--import' ||
        a === '--input-type'
      )
        k++;
      else if (a === '-') break;
      else if (!isOption(a)) {
        // `bun run x`, `node script.js`: a program file; the rest are its arguments.
        fileArg = !(name === 'bun' && a === 'run');
        if (fileArg) break;
      }
    }
  } else if (name === 'deno') {
    lang = 'js';
    const k = args.indexOf('eval');
    if (k !== -1) {
      const { positionals } = scanArgs(args.slice(k + 1));
      if (positionals.length) codes.push(positionals[0]);
    } else fileArg = args.some((a) => !isOption(a) && a !== 'run' && a !== '-');
  } else if (
    /^python[\d.]*$/.test(name) ||
    name === 'pypy' ||
    name === 'pypy3'
  ) {
    lang = 'py';
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (/^-[a-zA-Z]*c/.test(a)) {
        const rest = a.slice(a.indexOf('c') + 1);
        codes.push(rest || (args[++k] ?? ''));
        break;
      }
      if (/^-[a-zA-Z]*[WXQ]$/.test(a)) k++;
      else if (/^-[a-zA-Z]*m/.test(a) || a === '-') {
        fileArg = a !== '-';
        break;
      } else if (!isOption(a)) {
        fileArg = true;
        break;
      }
    }
  } else if (name === 'ruby' || name === 'perl') {
    lang = name === 'ruby' ? 'rb' : 'pl';
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      const m = /^-[a-zA-Z0-9]*?[eE](.*)$/.exec(a);
      if (a === '-I' || a === '-r' || a === '-C')
        k++; // a value: `-I lib`, `-r json`
      else if (m && !a.startsWith('--')) codes.push(m[1] || (args[++k] ?? ''));
      else if (!isOption(a)) {
        fileArg = true;
        break;
      }
    }
  } else return null;
  return { lang, codes, stdin: codes.length === 0 && !fileArg };
}

// ---------------------------------------------------------------------------------------------
// Decision

// Printing a variable whose name says it holds a secret. Names only: the guard cannot see values.
const ECHOERS = new Set(['echo', 'printf', 'print']);
const SECRET_VAR =
  /SECRET|TOKEN|PASSW|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|_KEY$|CREDENTIAL|(^|_)DSN$|DATABASE_URL|_DB_URL$|REDIS_URL|CONNECTION_STRING|(^|_)AUTH$/i;
const SAFE_VAR = /_(FILE|PATH|DIR|NAME|ID)$/i;

// Whether a command's stdout reaches the transcript: not redirected to a file, and not piped into
// a program other than one that just prints its input again.
const ECHO_SINKS = new Set([...READERS, 'tee']);
function reachesTerminal(seg) {
  const out = seg.redirects.filter((r) => r.op === '>' || r.op === '>>');
  if (out.some((r) => !/^\/dev\/(stdout|stderr|tty|fd\/[12])$/.test(r.target)))
    return false;
  if (seg.pipeTo) {
    const next = unwrap(seg.pipeTo.words).words;
    if (next?.length && !ECHO_SINKS.has(basename(next[0]))) return false;
  }
  return true;
}

function judgeSegment(seg, depth) {
  const unwrapped = unwrap(seg.words);
  if (!unwrapped.chdir) return judgeUnwrapped(seg, depth, unwrapped);
  const saved = cwdNow;
  cwdNow = enterDir(unwrapped.chdir);
  try {
    return judgeUnwrapped(seg, depth, unwrapped);
  } finally {
    cwdNow = saved;
  }
}
// The working directory after `cd dir` (or `env -C dir`), so a later relative word resolves there.
const enterDir = (dir) => {
  dir = expandOld(dir);
  return /^[/~$]/.test(dir) || !cwdNow ? dir : `${cwdNow}/${dir}`;
};
function judgeUnwrapped(seg, depth, unwrapped) {
  if (unwrapped.skip) return null;
  if (unwrapped.envDump)
    return `\`env\` with no command prints every environment value, which can include secrets. ${SAFE_DUMP}`;
  if (unwrapped.nested !== undefined) return judge(unwrapped.nested, depth + 1);
  const words = unwrapped.words;
  if (!words.length) return readerRule('', [], seg.redirects);
  const name = basename(words[0]);
  const args = words.slice(1);

  const reason =
    dumpRule(name, args) ??
    readerRule(name, args, seg.redirects) ??
    credentialRule(name, args, seg) ??
    folderRule(name, args, seg) ??
    keychainRule(name, args) ??
    processRule(name, args);
  if (reason) return reason;

  if (ECHOERS.has(name) && reachesTerminal(seg)) {
    const secret = seg.expands.find(
      (v) => SECRET_VAR.test(v) && !SAFE_VAR.test(v),
    );
    if (secret)
      return `\`${name}\` of $${secret} prints a secret value. Print only presence: [ -n "$${secret}" ] && echo set.`;
  }
  if (name === 'eval') return judge(args.join(' '), depth + 1);
  if (SHELLS.has(name)) {
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))
        return k + 1 < args.length ? judge(args[k + 1], depth + 1) : null;
      if (/^[-+][a-zA-Z]*[oO]$/.test(a))
        k++; // `-o pipefail`
      else if (!isOption(a) && !a.startsWith('+')) return null; // a script file
    }
    for (const body of seg.heredocs) {
      const r = judge(body, depth + 1);
      if (r) return r;
    }
    for (const r of seg.redirects)
      if (r.op === '<<<') {
        const out = judge(r.target, depth + 1);
        if (out) return out;
      }
    return null;
  }
  const inline = inlineCode(name, args);
  if (inline) {
    const sources = [...inline.codes];
    if (inline.stdin) {
      sources.push(...seg.heredocs);
      for (const r of seg.redirects) if (r.op === '<<<') sources.push(r.target);
    }
    for (const code of sources) {
      const r = codeReason(code, inline.lang);
      if (r) return r;
    }
  }
  return null;
}

// Defence in depth: settings that make a glob's `*` expand to dotfiles. Matching already treats
// every glob as able to match one, so this catches the rest: the shell option, in any spelling
// once quotes, backslashes and underscores are dropped (`dotglob`, `globdots`, `g_lob_dots`,
// `unsetopt no_glob_dots`, `dot''glob`), `GLOBIGNORE` and `BASHOPTS`, however they are set, and
// the zsh `(D)` qualifier after a glob character, `/` or `>` (`*(N D)`, `~/(D)`, `~/<->(D)`).
// A command that enables any of them and also names a login path or a glob is refused.
const dotglobOn = (command) =>
  /dotglob|globdots|globignore|bashopts/.test(
    command.toLowerCase().replace(/[_'"\\]/g, ''),
  ) || /[*?\]>/]\([A-Za-z0-9.^,\- ]*D[A-Za-z0-9.^,\- ]*\)/.test(command);
const GLOBBY = /[*?[<]|\/$|^~$/;
let dotglobSeen = false; // set by secretDecision for the whole command, nested shells included
function judge(command, depth = 0) {
  if (depth > 8) return null;
  const segs = parseCommands(command);
  if (
    dotglobSeen &&
    segs.some((seg) =>
      [...seg.words, ...seg.redirects.map((r) => r.target)].some(
        (w) => isCredentialFile(w) || GLOBBY.test(w),
      ),
    )
  )
    return `turning on dotfile globbing (dotglob, glob_dots, GLOBIGNORE, BASHOPTS, a (D) qualifier) while a command names a glob or a stored login folder lets a glob expand to the login file. Name the file literally. ${SAFE_CRED}`;
  // `cd dir && cmd .`: track the directory a `cd` enters, for the words that follow it, and the
  // one before it (`cd -`, `popd`, `$OLDPWD`, `~-`). When a return cannot be resolved the
  // directory is unknown, so a command that went into a login folder (or a parent of one) earlier
  // is refused: the guard cannot tell where it landed.
  const saved = [cwdNow, oldDir];
  const stack = [];
  let visitedLogin = false;
  const lost = `returning with \`cd -\`, popd, $OLDPWD or ~- after going into a folder that holds a stored login (or a parent of one) lands somewhere the guard cannot resolve. Name the file by its full path. ${SAFE_CRED}`;
  try {
    for (const seg of segs) {
      if (
        oldDir === null &&
        visitedLogin &&
        seg.words.some((w) => /\$\{?oldpwd\}?|(^|[=:])~-(\/|$)/i.test(w))
      )
        return lost;
      const reason = judgeSegment(seg, depth);
      if (reason) return reason;
      const w = unwrap(seg.words).words ?? [];
      const cmd = basename(w[0] ?? '');
      const dir = w.slice(1).find((x) => !isOption(x));
      // A bare `pushd` swaps the top two directories, and `pushd`/`popd` with +N or -N rotate
      // the stack: the landing directory is not named, so it is an unresolved return.
      const rotates =
        (cmd === 'pushd' && w.length === 1) ||
        ((cmd === 'pushd' || cmd === 'popd') &&
          w.slice(1).some((x) => /^[+-]\d+$/.test(x)));
      if (rotates) {
        cwdNow = null;
        oldDir = null;
        if (visitedLogin) return lost;
      } else if (cmd === 'popd') {
        oldDir = cwdNow;
        cwdNow = stack.pop() ?? null;
        if (cwdNow === null && visitedLogin) return lost;
      } else if (cmd === 'cd' || cmd === 'pushd') {
        if (cmd === 'pushd') stack.push(cwdNow);
        if (cmd === 'cd' && dir === '-') {
          [cwdNow, oldDir] = [oldDir, cwdNow];
          if (cwdNow === null && visitedLogin) return lost;
        } else {
          const next = dir === undefined ? '~' : enterDir(dir);
          if (folderHit(next) || isAncestor(next)) visitedLogin = true;
          oldDir = cwdNow;
          cwdNow = next;
        }
      }
    }
    return null;
  } finally {
    [cwdNow, oldDir] = saved;
  }
}

// Returns a denial reason, or null when the command is allowed.
// `options.hasEnvFile(dir)` lets the caller say whether a folder holds a .env file (true or
// false), or null when it cannot tell.
// `options.hasCredentialFile(dir)` says the same for a stored login file, and `options.cwd` is
// the folder a relative path is read from.
const WRITER_WORD =
  /(^|[\s;&|(`'"])(cp|mv|ln|install|rsync|tee|dd|touch|tar|unzip|eval|source|\.|sh|bash|zsh|exec|curl|wget|sed|perl|python3?|node|ruby)(\s|$)/;
// A command that may create or change a file: a writer word, or a redirect other than to /dev/null
// or a file descriptor.
function writesFiles(command) {
  const bare = command
    .replace(/\d*>&\d+|\d*>>?\s*\/dev\/null/g, '')
    .replace(/<\(/g, '(');
  return WRITER_WORD.test(bare) || />/.test(bare);
}
export function secretDecision(command, options = {}) {
  if (typeof command !== 'string' || !command.trim()) return null;
  envProbe = options.hasEnvFile ?? null;
  // The probe reads the disk now, and a command that writes can change what a glob finds before it
  // runs (`cp "$F" /tmp/s/a.json; cat /tmp/s/*.json`), so it is trusted for read-only commands only.
  credentialProbe = writesFiles(command)
    ? null
    : (options.hasCredentialFile ?? null);
  cwdNow = options.cwd ?? null;
  dotglobSeen = dotglobOn(command);
  try {
    return judge(command);
  } finally {
    dotglobSeen = false;
    envProbe = null;
    credentialProbe = null;
    cwdNow = null;
    oldDir = null;
  }
}
