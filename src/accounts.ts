/**
 * Account profiles: which Antigravity account is active, and which egress it must use.
 *
 * Design + user flow: `docs/ACCOUNTS.md`.
 *
 * This module is pure data handling: read/write the profile file, resolve the active
 * account, validate a profile. Process control lives in `egress.ts`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { stateDir } from "./config.ts";

export type EgressMode = "external" | "managed";
export type SelectorType = "url-test" | "select" | "fallback";

export interface EgressSelector {
  type: SelectorType;
  /** node-name filter for url-test (substring or `regex:`) */
  filter?: string;
  /** node name for `select` */
  node?: string;
  /** ordered names for `fallback` */
  order?: string[];
  excludeFilter?: string;
  tolerance?: number;
}

export interface EgressEngine {
  /** command line, e.g. ["mihomo", "-d", "<dir>", "-f", "<config>"] */
  command?: string[];
  /** config this engine runs; used for validation and documentation */
  baseConfig?: string;
}

export interface EgressConfig {
  mode: EgressMode;
  port: number;
  engine?: EgressEngine;
  selector?: EgressSelector;
  /** minutes without any session before a managed instance is stopped */
  idleStopMinutes?: number;
  /** what to do when a managed instance cannot start */
  onFailure?: "fail" | "ambient";
}

export interface AccountProfile {
  id: string;
  label: string;
  match?: { email?: string };
  proxy?: EgressConfig;
}

export interface AccountsFile {
  version: number;
  accountSource: "auto" | "manual" | "none";
  accounts: AccountProfile[];
}

const EMPTY: AccountsFile = { version: 1, accountSource: "auto", accounts: [] };

export function accountsFile(): string {
  return process.env.PI_AGY_ACCOUNTS_FILE || join(stateDir(), "pi-agy-acp-accounts.json");
}

function activeFile(): string {
  return join(stateDir(), "pi-agy-acp-active-account.json");
}

/** Cockpit-style account manager state (only `email` is used). */
function cockpitAccountFile(): string {
  return process.env.PI_AGY_ACCOUNT_SOURCE_FILE || join(homedir(), ".cockpit_tools", "current_account.json");
}

export function loadAccounts(): AccountsFile {
  try {
    const file = accountsFile();
    if (!existsSync(file)) return { ...EMPTY };
    const parsed = JSON.parse(readFileSync(file, "utf8")) as AccountsFile;
    return {
      version: 1,
      accountSource: parsed.accountSource === "manual" || parsed.accountSource === "none" ? parsed.accountSource : "auto",
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts.filter((a) => a && a.id) : [],
    };
  } catch {
    return { ...EMPTY };
  }
}

export function saveAccounts(next: AccountsFile): string {
  const file = accountsFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return file;
}

export interface ActiveAccount {
  account?: AccountProfile;
  /** where the identity came from: cockpit | manual | none */
  source: "cockpit" | "manual" | "none";
  /** identity value used for matching (email), when known */
  identity?: string;
}

function manualOverride(): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(activeFile(), "utf8")) as { id?: string };
    return raw.id;
  } catch {
    return undefined;
  }
}

export function setManualAccount(id: string | null): void {
  const file = activeFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ id }, null, 2)}\n`, "utf8");
}

/** 当前账号邮箱（来自账号管理器的明文状态文件），供向导预填。 */
export function currentAccountEmail(): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(cockpitAccountFile(), "utf8")) as { email?: string };
    return raw.email;
  } catch {
    return undefined;
  }
}

/** Resolve the profile that should drive this session's egress. */
export function resolveActiveAccount(config = loadAccounts()): ActiveAccount {
  if (config.accountSource === "none") return { source: "none" };
  if (!config.accounts.length) return { source: "none" };

  if (config.accountSource === "manual") {
    const id = manualOverride();
    const account = id ? config.accounts.find((a) => a.id === id) : undefined;
    return { account, source: "manual" };
  }

  // auto: prefer the account manager's state, fall back to the manual override
  const email = currentAccountEmail()?.toLowerCase();
  if (email) {
    const account = config.accounts.find((a) => a.match?.email?.toLowerCase() === email);
    return { account, source: "cockpit", identity: email };
  }
  const id = manualOverride();
  const account = id ? config.accounts.find((a) => a.id === id) : undefined;
  return { account, source: "manual" };
}

/** Names of proxies/groups declared in a mihomo-style config (text scan, no YAML parser). */
export function readNodeNames(configPath: string): string[] {
  try {
    const text = readFileSync(configPath, "utf8");
    return [...text.matchAll(/^\s*-\s*name:\s*["']?([^"'\n#]+)["']?\s*$/gmu)].map((m) => m[1].trim());
  } catch {
    return [];
  }
}

function matchesFilter(name: string, filter?: string): boolean {
  if (!filter) return true;
  if (filter.startsWith("regex:")) {
    try {
      return new RegExp(filter.slice(6), "iu").test(name);
    } catch {
      return false;
    }
  }
  return name.toLowerCase().includes(filter.toLowerCase());
}

/** Validate a profile before saving. Returns human-readable problems (empty = ok). */
export function validateProfile(profile: AccountProfile): string[] {
  const problems: string[] = [];
  if (!profile.id?.trim()) problems.push("id 不能为空");
  const proxy = profile.proxy;
  if (!proxy) return problems;
  if (!Number.isInteger(proxy.port) || proxy.port <= 0 || proxy.port > 65535) {
    problems.push("端口必须是 1-65535 的整数");
  }
  if (proxy.mode === "managed") {
    if (!proxy.engine?.command?.length) problems.push("managed 模式需要 engine.command（启动命令）");
    const cfg = proxy.engine?.baseConfig;
    if (cfg) {
      if (!existsSync(cfg)) {
        problems.push(`baseConfig 不存在：${cfg}`);
      } else if (proxy.selector) {
        const nodes = readNodeNames(cfg);
        if (!nodes.length) {
          problems.push(`baseConfig 中找不到节点（- name: ...）：${cfg}`);
        } else {
          const sel = proxy.selector;
          if (sel.type === "select" && sel.node && !nodes.some((n) => n === sel.node)) {
            problems.push(`select.node "${sel.node}" 不在 baseConfig 的节点列表中`);
          }
          if (sel.type === "url-test" && sel.filter && !nodes.some((n) => matchesFilter(n, sel.filter))) {
            problems.push(`filter "${sel.filter}" 没有匹配到任何节点`);
          }
          if (sel.type === "fallback" && sel.order?.length && !sel.order.some((n) => nodes.includes(n))) {
            problems.push("fallback.order 中没有节点存在于 baseConfig");
          }
        }
      }
    }
  }
  return problems;
}