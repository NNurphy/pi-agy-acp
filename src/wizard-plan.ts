/**
 * Pure helpers behind the setup wizard: the parts that were getting wrong (defaults, ports, and
 * turning a subscription's node list into something a person can actually choose from).
 *
 * Kept free of UI calls so they can be tested.
 */

/** A short account name is the obvious default mailbox; Antigravity accounts are Gmail. */
export function defaultEmail(accountId: string): string {
  const name = accountId.trim().toLowerCase().replace(/[^a-z0-9._-]/gu, "");
  return name ? `${name}@gmail.com` : "";
}

export type PortChoice = "reuse" | "managed" | "custom";

export interface PortPlan {
  /** What the wizard should show as the first option. */
  ambient?: number;
  /** Port a plugin-started exit should take. */
  free: number;
  /** Finished port; undefined means "still needs input". */
  port?: number;
  /** True when the wizard must ask for a port (nothing usable was detected). */
  needsInput: boolean;
}

/**
 * Work out which port to use from the machine's current state, so no option asks the user to type
 * a number that was already shown to them.
 */
export function planPorts(choice: PortChoice, ambient: number | undefined, freeNow: number, typed?: number): PortPlan {
  if (choice === "reuse") {
    return ambient ? { ambient, free: freeNow, port: ambient, needsInput: false } : { ambient, free: freeNow, needsInput: true };
  }
  if (choice === "managed") return { ambient, free: freeNow, port: freeNow, needsInput: false };
  const port = typed && Number.isFinite(typed) ? Math.trunc(typed) : undefined;
  return { ambient, free: freeNow, port, needsInput: port === undefined };
}

/** Regions people look for, longest first so `新加坡` wins over `新加坡高速`. */
const REGIONS = [
  "新加坡", "香港", "台湾", "日本", "韩国", "美国", "英国", "德国", "法国", "荷兰",
  "马来西亚", "泰国", "越南", "菲律宾", "印度尼西亚", "印度", "澳大利亚", "加拿大",
  "土耳其", "阿根廷", "俄罗斯", "阿联酋", "迪拜", "瑞士", "瑞典", "意大利", "西班牙",
  "波兰", "巴西", "南非", "乌克兰", "以色列", "埃及", "墨西哥", "智利", "中国",
] as const;

const ABBREVIATIONS: Record<string, string> = {
  sg: "新加坡", hk: "香港", tw: "台湾", jp: "日本", kr: "韩国", us: "美国", uk: "英国",
  gb: "英国", de: "德国", fr: "法国", nl: "荷兰", my: "马来西亚", th: "泰国", vn: "越南",
  ph: "菲律宾", id: "印度尼西亚", in: "印度", au: "澳大利亚", ca: "加拿大", tr: "土耳其",
  ar: "阿根廷", ru: "俄罗斯", ae: "阿联酋", ch: "瑞士", se: "瑞典", it: "意大利", es: "西班牙",
  pl: "波兰", br: "巴西", za: "南非", ua: "乌克兰", il: "以色列", eg: "埃及", mx: "墨西哥",
};

export interface Keyword {
  /** What to show, e.g. `新加坡 (6)`. */
  label: string;
  /** What goes into the profile (a regex fragment or the plain region name). */
  value: string;
  count: number;
}

/**
 * Turn a subscription's node names into a handful of choices. A raw list of 30 nodes cannot be
 * navigated in a terminal picker; `新加坡 (6)` can.
 */
export function groupNodeKeywords(nodes: string[], limit = 12): Keyword[] {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    const haystack = node.toLowerCase();
    let matched = false;
    for (const region of REGIONS) {
      if (node.includes(region)) {
        counts.set(region, (counts.get(region) ?? 0) + 1);
        matched = true;
        break;
      }
    }
    if (matched) continue;
    for (const [abbr, region] of Object.entries(ABBREVIATIONS)) {
      if (new RegExp(`(^|[^a-z])${abbr}([^a-z]|$)`, "iu").test(haystack)) {
        counts.set(region, (counts.get(region) ?? 0) + 1);
        break;
      }
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([value, count]) => ({ label: `${value} (${count})`, value, count }));
}

/** Nodes whose names contain the chosen keyword (or all of them when no keyword is chosen). */
export function nodesMatching(nodes: string[], keyword: string | undefined): string[] {
  if (!keyword) return nodes;
  return nodes.filter((node) => node.includes(keyword));
}

/** A picker list that a terminal UI can scroll: short, deduplicated, and never the whole catalog. */
export function shortlist(nodes: string[], max = 24): string[] {
  return [...new Set(nodes)].slice(0, max);
}