/** One instance's settings, from its environment. See .env.example. */
export interface Settings {
  /** The instance's name, such as `essays`. */
  site: string;
  database: string;
  host: string;
  port: number;
  /** The Cloudflare Access team's address, whose keys sign every sign-in. */
  accessTeam: string;
  /** Who may use this instance: the name to record on what they save, by the address they sign in with. */
  people: Map<string, string>;
  /** The key iasp-mcp shows when it passes on an agent's call; null when agents can't reach this instance. */
  agentKey: string | null;
  /** The kinds of thing that a piece can be for, such as `catalogue`. Empty when pieces are for nothing, as on a blog. */
  targets: string[];
  /** iasp-mcp's address, for previews, checks and comparisons; null leaves those out. */
  iaspMcp: string | null;
  /** provenance-mcp's address, for crediting the agents that write; null credits none of them. */
  provenanceMcp: string | null;
  /** Whether sending a piece for review makes a draft on the Ghost site that iasp-mcp is set up for. */
  ghostDrafts: boolean;
}

export class SettingsError extends Error {}

/** Every problem is reported at once, so that a new instance isn't set up one failed start at a time. */
export function readSettings(env: NodeJS.ProcessEnv): Settings {
  const problems: string[] = [];
  const value = (name: string) => env[name]?.trim() ?? "";

  const site = value("PUBLISHER_SITE");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(site)) problems.push("PUBLISHER_SITE: name this instance in lowercase letters, digits and hyphens, such as 'essays'.");

  const database = value("PUBLISHER_DB");
  if (!database) problems.push("PUBLISHER_DB: give the database file's path.");

  const port = Number(value("PUBLISHER_PORT") || 8000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) problems.push("PUBLISHER_PORT: not a port number.");

  let accessTeam = "";
  try {
    const url = new URL(value("ACCESS_TEAM_DOMAIN"));
    if (url.protocol !== "https:" || url.href !== `${url.origin}/`) throw new Error();
    accessTeam = url.origin;
  } catch {
    problems.push("ACCESS_TEAM_DOMAIN: give the Cloudflare Access team's address, such as 'https://your-team.cloudflareaccess.com'.");
  }

  const people = new Map<string, string>();
  for (const entry of value("PUBLISHER_PEOPLE").split(",").map((e) => e.trim()).filter(Boolean)) {
    const [, name, email] = /^([^<>]*[^<>\s])\s*<([^<>\s@]+@[^<>\s@]+)>$/.exec(entry) ?? [];
    if (!email) problems.push(`PUBLISHER_PEOPLE: '${entry}' is not in the form 'Name <address>'.`);
    else if (people.has(email.toLowerCase())) problems.push(`PUBLISHER_PEOPLE: '${email}' is listed twice.`);
    else people.set(email.toLowerCase(), name);
  }
  if (!people.size && !problems.some((p) => p.startsWith("PUBLISHER_PEOPLE"))) {
    problems.push("PUBLISHER_PEOPLE: list who may sign in, as 'Name <address>', with commas between them.");
  }

  const agentKey = value("PUBLISHER_AGENT_KEY") || null;
  if (agentKey && !/^[\w-]{32,}$/.test(agentKey)) problems.push("PUBLISHER_AGENT_KEY: use 32 letters and digits or more, such as from 'openssl rand -hex 32'.");

  const targets = [...new Set(value("PUBLISHER_TARGETS").split(",").map((t) => t.trim()).filter(Boolean))];
  if (targets.some((t) => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(t))) problems.push("PUBLISHER_TARGETS: list what pieces can be for in lowercase letters, digits and hyphens, such as 'catalogue,puzzle'.");

  /** The address of one of the other services, or null. */
  const service = (name: string, title: string, example: string): string | null => {
    if (!value(name)) return null;
    try {
      const url = new URL(value(name));
      if (!/^https?:$/.test(url.protocol) || url.href !== `${url.origin}/`) throw new Error();
      return url.origin;
    } catch {
      problems.push(`${name}: give ${title}'s address, such as '${example}'.`);
      return null;
    }
  };
  const iaspMcp = service("IASP_MCP_URL", "iasp-mcp", "http://iasp-mcp.localdomain:8000");
  const provenanceMcp = service("PROVENANCE_MCP_URL", "provenance-mcp", "http://provenance-mcp.localdomain:8000");

  const drafts = value("GHOST_DRAFTS") || "off";
  if (drafts !== "on" && drafts !== "off") problems.push("GHOST_DRAFTS: 'on' or 'off'.");
  if (drafts === "on" && !value("IASP_MCP_URL")) problems.push("GHOST_DRAFTS: iasp-mcp makes the drafts, so this needs IASP_MCP_URL.");

  if (problems.length) throw new SettingsError(problems.join("\n"));
  return { site, database, host: value("PUBLISHER_HOST") || "127.0.0.1", port, accessTeam, people, agentKey, targets, iaspMcp, provenanceMcp, ghostDrafts: drafts === "on" };
}
