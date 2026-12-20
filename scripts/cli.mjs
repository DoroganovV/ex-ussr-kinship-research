// Разбор аргументов по правилам argparse: сокращения флагов, nargs="+", подкоманды, код 2 при ошибке.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export class CliExit extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const isNegativeNumber = (token) => /^-\d+$|^-\d*\.\d+$/.test(token);
// Как в argparse: значение с пробелом вроде "-что это" не считается флагом.
const looksLikeOption = (token) => token.length > 1 && token[0] === '-' && !isNegativeNumber(token)
  && (!token.includes(' ') || /^--[^\s=]+=/.test(token));

export class ArgumentParser {
  constructor({ description = '', allowAbbrev = true, prog = path.basename(process.argv[1] ?? 'script') } = {}) {
    this.description = description;
    this.allowAbbrev = allowAbbrev;
    this.prog = prog;
    this.options = [];
    this.positionals = [];
    this.commands = null;
  }

  addArgument(spec) {
    const argument = { ...spec, dest: spec.dest ?? (spec.flag ?? spec.name).replace(/^-+/, '').replaceAll('-', '_') };
    (spec.flag ? this.options : this.positionals).push(argument);
    return argument;
  }

  addSubparsers({ dest }) {
    this.commands = { dest, parsers: new Map() };
    return this;
  }

  addParser(name, { help = '', allowAbbrev = this.allowAbbrev } = {}) {
    const parser = new ArgumentParser({ description: help, allowAbbrev, prog: `${this.prog} ${name}` });
    parser.help = help;
    this.commands.parsers.set(name, parser);
    return parser;
  }

  usage() {
    const parts = ['[-h]'];
    for (const option of this.options) {
      if (option.hidden) continue;
      const value = option.action === 'store_true' ? '' : ' ' + option.dest.toUpperCase();
      parts.push(option.required ? option.flag + value : `[${option.flag}${value}]`);
    }
    for (const positional of this.positionals) parts.push(positional.name);
    if (this.commands) parts.push(`{${[...this.commands.parsers.keys()].join(',')}} ...`);
    return `usage: ${this.prog} ${parts.join(' ')}`;
  }

  formatHelp() {
    const lines = [this.usage(), ''];
    if (this.description) lines.push(this.description, '');
    for (const positional of this.positionals) lines.push(`  ${positional.name}  ${positional.help ?? ''}`.trimEnd());
    if (this.commands) {
      for (const [name, parser] of this.commands.parsers) lines.push(`  ${name}  ${parser.help ?? ''}`.trimEnd());
    }
    lines.push('  -h, --help  показать эту справку и выйти');
    for (const option of this.options) {
      if (!option.hidden) lines.push(`  ${option.flag}  ${option.help ?? ''}`.trimEnd());
    }
    return lines.join('\n') + '\n';
  }

  error(message) {
    throw new CliExit(2, `${this.usage()}\n${this.prog}: error: ${message}\n`);
  }

  findOption(flag) {
    // aliases: другие имена того же флага, как add_argument("--query", "--text").
    const names = (option) => [option.flag, ...(option.aliases ?? [])];
    const exact = this.options.find((option) => names(option).includes(flag));
    if (exact || !this.allowAbbrev) return exact;
    const matched = this.options.flatMap((option) => names(option).filter((name) => name.startsWith(flag)).map((name) => [name, option]));
    if (new Set(matched.map(([, option]) => option)).size > 1) this.error(`ambiguous option: ${flag} could match ${matched.map(([name]) => name).join(', ')}`);
    return matched[0]?.[1];
  }

  convert(argument, text) {
    const label = argument.flag ?? argument.name;
    let value = text;
    if (argument.type) {
      try {
        value = argument.type(text);
      } catch (error) {
        this.error(`argument ${label}: ${error.message}`);
      }
      if (typeof value === 'number' && Number.isNaN(value)) this.error(`argument ${label}: invalid value: ${text}`);
    }
    if (argument.choices && !argument.choices.includes(value)) this.error(`argument ${label}: invalid choice: ${text}`);
    return value;
  }

  parse(argv) {
    const result = {};
    for (const option of this.options) {
      if (option.action === 'append') result[option.dest] = option.default === undefined || option.default === null ? null : [...option.default];
      else result[option.dest] = option.action === 'store_true' ? false : option.default ?? null;
    }
    const seen = new Set();
    const values = [];
    let index = 0;
    while (index < argv.length) {
      const token = argv[index];
      if (token === '--') {
        values.push(...argv.slice(index + 1));
        break;
      }
      if (!looksLikeOption(token)) {
        if (this.commands && values.length === this.positionals.length) {
          const parser = this.commands.parsers.get(token);
          if (!parser) this.error(`argument ${this.commands.dest}: invalid choice: ${token}`);
          return { ...result, [this.commands.dest]: token, ...parser.parse(argv.slice(index + 1)) };
        }
        values.push(token);
        index += 1;
        continue;
      }
      const equals = token.startsWith('--') ? token.indexOf('=') : -1;
      const flag = equals < 0 ? token : token.slice(0, equals);
      if (flag === '-h' || flag === '--help') throw new CliExit(0, this.formatHelp());
      const option = this.findOption(flag);
      if (!option) this.error(`unrecognized arguments: ${token}`);
      seen.add(option);
      index += 1;
      if (option.action === 'store_true') {
        if (equals >= 0) this.error(`argument ${option.flag}: ignored explicit argument`);
        result[option.dest] = true;
      } else if (option.action === 'append') {
        // action="append": каждое повторение флага добавляет значение.
        let text;
        if (equals >= 0) text = token.slice(equals + 1);
        else {
          if (index >= argv.length || looksLikeOption(argv[index])) this.error(`argument ${option.flag}: expected one argument`);
          text = argv[index];
          index += 1;
        }
        result[option.dest] = [...(result[option.dest] ?? []), this.convert(option, text)];
      } else if (equals >= 0) {
        const value = this.convert(option, token.slice(equals + 1));
        result[option.dest] = option.nargs === '+' ? [value] : value;
      } else if (option.nargs === '+') {
        const collected = [];
        while (index < argv.length && !looksLikeOption(argv[index]) && argv[index] !== '--') {
          collected.push(this.convert(option, argv[index]));
          index += 1;
        }
        if (!collected.length) this.error(`argument ${option.flag}: expected at least one argument`);
        result[option.dest] = collected;
      } else {
        if (index >= argv.length || looksLikeOption(argv[index])) this.error(`argument ${option.flag}: expected one argument`);
        result[option.dest] = this.convert(option, argv[index]);
        index += 1;
      }
    }
    const missing = this.options.filter((option) => option.required && !seen.has(option)).map((option) => option.flag);
    let position = 0;
    for (const positional of this.positionals) {
      if (positional.nargs === '+' || positional.nargs === '*') {
        if (positional.nargs === '+' && position >= values.length) missing.push(positional.name);
        result[positional.dest] = values.slice(position).map((value) => this.convert(positional, value));
        position = values.length;
      } else if (position < values.length) {
        result[positional.dest] = this.convert(positional, values[position]);
        position += 1;
      } else missing.push(positional.name);
    }
    if (this.commands) missing.push(this.commands.dest);
    if (missing.length) this.error(`the following arguments are required: ${missing.join(', ')}`);
    if (position < values.length) this.error(`unrecognized arguments: ${values.slice(position).join(' ')}`);
    return result;
  }
}

// Запуск как CLI: код выхода из main, а справка и ошибки разбора идут как у argparse.
export function runMain(moduleUrl, main) {
  const entry = process.argv[1];
  if (!entry || fs.realpathSync(entry) !== fs.realpathSync(fileURLToPath(moduleUrl))) return;
  Promise.resolve()
    .then(() => main(process.argv.slice(2)))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      if (error instanceof CliExit) {
        (error.code === 0 ? process.stdout : process.stderr).write(error.message);
        process.exitCode = error.code;
      } else {
        process.stderr.write((error.stack ?? String(error)) + '\n');
        process.exitCode = 1;
      }
    });
}
