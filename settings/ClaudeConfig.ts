/**
 * ClaudeConfig.ts
 *
 * Conecta o Claude (Desktop e Code) a este plugin SEM copiar/colar JSON:
 *  - Claude Desktop: faz merge da entrada "obsidian-mcp-ana" em
 *    claude_desktop_config.json (com backup e escrita atômica).
 *  - Claude Code: usa `claude mcp add-json --scope user`.
 *
 * Só altera a chave mcpServers["obsidian-mcp-ana"]; todo o resto do arquivo
 * é preservado. Se o JSON existente for inválido, aborta sem escrever.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";

export const SERVER_KEY = "obsidian-mcp-ana";

export interface DesktopEntry {
  command: string;
  args: string[];
}

export interface ConnectResult {
  ok: boolean;
  changed: boolean;
  message: string;
  paths: string[];
}

export type ClaudeStatus =
  | { state: "connected"; path: string }
  | { state: "outdated"; path: string }
  | { state: "missing"; path: string }
  | { state: "no-file"; path: string }
  | { state: "invalid"; path: string; error: string };

export function sseUrl(port: number, token: string): string {
  return `http://localhost:${port}/sse${token ? `?token=${encodeURIComponent(token)}` : ""}`;
}

/** Entrada para o Claude Desktop (stdio via mcp-remote, exige Node/npx). */
export function desktopEntry(port: number, token: string): DesktopEntry {
  return { command: "npx", args: ["-y", "mcp-remote", sseUrl(port, token)] };
}

/** Pastas candidatas do claude_desktop_config.json (Windows, Store, macOS, Linux). */
export function desktopConfigCandidates(): string[] {
  const home = os.homedir();
  const out: string[] = [];
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    out.push(path.join(appData, "Claude", "claude_desktop_config.json"));
    const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const pkgs = path.join(local, "Packages");
    try {
      for (const d of fs.readdirSync(pkgs)) {
        if (/^Claude_/i.test(d)) {
          out.push(
            path.join(pkgs, d, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json")
          );
        }
      }
    } catch {
      /* sem Store */
    }
  } else if (process.platform === "darwin") {
    out.push(
      path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
    );
  } else {
    out.push(path.join(home, ".config", "Claude", "claude_desktop_config.json"));
  }
  return out;
}

/** Arquivos a atualizar: os que existem; se nenhum existir, o caminho padrão. */
function targetPaths(): string[] {
  const all = desktopConfigCandidates();
  const existing = all.filter(p => fs.existsSync(p));
  return existing.length ? existing : [all[0]];
}

function sameEntry(a: unknown, b: DesktopEntry): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function readJson(file: string): Record<string, any> {
  let raw = fs.readFileSync(file, "utf8");
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1); // BOM
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("o JSON não é um objeto");
  }
  return parsed;
}

function writeAtomic(file: string, data: string) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data, "utf8");
  fs.renameSync(tmp, file);
}

/** Estado atual do Claude Desktop, sem escrever nada. */
export function desktopStatus(port: number, token: string): ClaudeStatus {
  const want = desktopEntry(port, token);
  const candidates = desktopConfigCandidates().filter(p => fs.existsSync(p));
  if (!candidates.length) return { state: "no-file", path: desktopConfigCandidates()[0] };
  let worst: ClaudeStatus | null = null;
  for (const file of candidates) {
    try {
      const cfg = readJson(file);
      const cur = cfg.mcpServers?.[SERVER_KEY];
      if (!cur) worst = worst ?? { state: "missing", path: file };
      else if (!sameEntry(cur, want)) worst = { state: "outdated", path: file };
      else if (!worst) worst = { state: "connected", path: file };
    } catch (e) {
      return { state: "invalid", path: file, error: (e as Error).message };
    }
  }
  return worst!;
}

/** Grava/atualiza a entrada no Claude Desktop. */
export function connectDesktop(port: number, token: string): ConnectResult {
  const want = desktopEntry(port, token);
  const paths: string[] = [];
  let changed = false;
  try {
    for (const file of targetPaths()) {
      let cfg: Record<string, any> = {};
      const exists = fs.existsSync(file);
      if (exists) {
        try {
          cfg = readJson(file);
        } catch (e) {
          return {
            ok: false,
            changed,
            paths,
            message: `JSON inválido em ${file} (${(e as Error).message}). Nada foi alterado nesse arquivo.`,
          };
        }
      } else {
        fs.mkdirSync(path.dirname(file), { recursive: true });
      }
      if (cfg.mcpServers !== undefined && (typeof cfg.mcpServers !== "object" || cfg.mcpServers === null)) {
        return { ok: false, changed, paths, message: `"mcpServers" em ${file} não é um objeto.` };
      }
      if (sameEntry(cfg.mcpServers?.[SERVER_KEY], want)) {
        paths.push(file);
        continue;
      }
      if (exists) fs.copyFileSync(file, `${file}.bak`);
      cfg.mcpServers = { ...(cfg.mcpServers ?? {}), [SERVER_KEY]: want };
      writeAtomic(file, JSON.stringify(cfg, null, 2) + "\n");
      paths.push(file);
      changed = true;
    }
  } catch (e) {
    return { ok: false, changed, paths, message: `Erro ao gravar: ${(e as Error).message}` };
  }
  return {
    ok: true,
    changed,
    paths,
    message: changed
      ? "Claude Desktop configurado. Reinicie o Claude Desktop para ativar."
      : "Claude Desktop já estava configurado.",
  };
}

/** Comando equivalente, para copiar manualmente se o `claude` não estiver no PATH. */
export function claudeCodeCommand(port: number, token: string): string {
  const json = JSON.stringify({ type: "sse", url: sseUrl(port, token) });
  return `claude mcp add-json ${SERVER_KEY} '${json}' --scope user`;
}

function run(cmd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise(resolve => {
    execFile(cmd, args, { shell: process.platform === "win32", timeout: 30000 }, (err, stdout, stderr) => {
      resolve({
        code: err ? ((err as any).code === undefined ? 1 : Number((err as any).code) || 1) : 0,
        out: `${stdout}${stderr}`.trim(),
      });
    });
  });
}

/** Registra o servidor no Claude Code (escopo user) via CLI. */
export async function connectClaudeCode(port: number, token: string): Promise<ConnectResult> {
  const json = JSON.stringify({ type: "sse", url: sseUrl(port, token) });
  const probe = await run("claude", ["--version"]);
  if (probe.code !== 0) {
    return {
      ok: false,
      changed: false,
      paths: [],
      message: "Comando `claude` não encontrado no PATH. Copiei o comando para você colar no terminal.",
    };
  }
  await run("claude", ["mcp", "remove", SERVER_KEY, "--scope", "user"]); // ignora se não existir
  const quoted = process.platform === "win32" ? `"${json.replace(/"/g, '\\"')}"` : json;
  const res = await run("claude", ["mcp", "add-json", SERVER_KEY, quoted, "--scope", "user"]);
  return res.code === 0
    ? { ok: true, changed: true, paths: [], message: "Claude Code configurado (escopo user)." }
    : { ok: false, changed: false, paths: [], message: `Falha no claude mcp add-json: ${res.out}` };
}
