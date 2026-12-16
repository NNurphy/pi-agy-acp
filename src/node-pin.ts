/**
 * Picking a proxy node for one managed account.
 *
 * The UI lives in the `/agy-node` command; this module keeps the decision and persistence
 * testable: match what the user typed against real node names, pin it in the profile, rewrite
 * the generated engine config and save the profiles file.
 */
import {
  loadAccounts,
  saveAccounts,
  validateProfile,
  type AccountProfile,
  type AccountsFile,
} from "./accounts.ts";
import { prepareManagedConfig } from "./egress-config.ts";

export interface NodeMatch {
  /** Set when the query is exactly a node name. */
  exact?: string;
  /** Case-insensitive substring matches, in subscription order. */
  matches: string[];
}

/** Match a typed query against real node names (never a fuzzy guess: exact wins, then substring). */
export function matchNodeQuery(nodes: string[], query: string): NodeMatch {
  const wanted = query.trim();
  if (!wanted) return { matches: [] };
  const exact = nodes.find((node) => node === wanted);
  if (exact) return { exact, matches: [exact] };
  const needle = wanted.toLowerCase();
  const matches = [...new Set(nodes.filter((node) => node.toLowerCase().includes(needle)))];
  return { matches };
}

export interface SwitchNodeResult {
  /** The profiles file that was written, when the switch succeeded. */
  file?: string;
  /** The updated profile (for restarting its egress). */
  account?: AccountProfile;
  /** Blocks the switch; nothing is saved when this is non-empty. */
  errors: string[];
  warnings: string[];
}

/** Validate, regenerate the engine config and persist a pinned node for one managed account. */
export function switchNode(accountId: string, node: string): SwitchNodeResult {
  const config: AccountsFile = loadAccounts();
  const existing = config.accounts.find((account) => account.id === accountId);
  if (!existing) return { errors: [`未知账号：${accountId}`], warnings: [] };
  if (!existing.proxy) return { errors: [`${accountId} 没有出网配置`], warnings: [] };
  if (existing.proxy.mode !== "managed") {
    return { errors: [`${accountId} 使用外部代理，没有插件可选的节点`], warnings: [] };
  }
  if (!node.trim()) return { errors: ["节点不能为空"], warnings: [] };

  const updated: AccountProfile = {
    ...existing,
    proxy: { ...existing.proxy, selector: { type: "select", node } },
  };
  const problems = validateProfile(updated);
  if (problems.length) return { errors: problems, warnings: [] };

  const plan = prepareManagedConfig(accountId, updated.proxy!.port, updated.proxy!);
  if (plan.errors.length) return { errors: plan.errors, warnings: plan.warnings };

  const next: AccountsFile = {
    ...config,
    accounts: config.accounts.map((account) => (account.id === accountId ? updated : account)),
  };
  const file = saveAccounts(next);
  return { file, account: updated, errors: [], warnings: plan.warnings };
}
