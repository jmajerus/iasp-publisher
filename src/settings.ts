import { GHOST } from "./publications.js";

/** One instance's settings, from its environment. See .env.example. */
export interface Settings {
  /** The instance's name, such as `essays`. */
  site: string;
  /** What the public page is called. */
  title: string;
  database: string;
  host: string;
  port: number;
  /** The public page's port; null for no such page. */
  publicPort: number | null;
  /** What a person signs in with. */
  adminKey: string;
  /** The person's name, for what they save and for crediting them. */
  authorName: string;
  /** The key iasp-mcp shows when it passes on an agent's call; null when agents can't reach this instance. */
  agentKey: string | null;
  /** Other applications that pass on what agents do, such as Concept Clusters, each with a key of its own. */
  appKeys: { name: string; key: string }[];
  /** The kinds of thing that a piece can be for, such as `catalogue`. Empty when pieces are for nothing, as on a blog. */
  targets: string[];
  /** iasp-mcp's address, for previews, checks and comparisons; null leaves those out. */
  iaspMcp: string | null;
  /** provenance-mcp's address, for crediting the agents that write; null credits none of them. */
  provenanceMcp: string | null;
  /** Whether sending a piece for review makes a draft on the Ghost site that iasp-mcp is set up for. */
  ghostDrafts: boolean;
  /** The key with which iasp-mcp publishes to that site for a person here; null leaves the publishing to them, in Ghost. */
  ghostPublishKey: string | null;
  /** The places where a person publishes by hand, such as `Substack`, by the names that the pages show. */
  byHand: string[];
}

/** Where this site's pieces go. */
export const destinationsOf = ({ ghostDrafts, byHand }: Pick<Settings, "ghostDrafts" | "byHand">): string[] => [...(ghostDrafts ? [GHOST] : []), ...byHand];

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

  const publicPort = value("PUBLISHER_PUBLIC_PORT") ? Number(value("PUBLISHER_PUBLIC_PORT")) : null;
  if (publicPort !== null && (!Number.isInteger(publicPort) || publicPort < 0 || publicPort > 65535)) problems.push("PUBLISHER_PUBLIC_PORT: not a port number.");
  else if (publicPort && publicPort === port) problems.push("PUBLISHER_PUBLIC_PORT: use another port than PUBLISHER_PORT, which is for you alone.");

  const isKey = (text: string) => /^[\w-]{32,}$/.test(text);
  const adminKey = value("PUBLISHER_ADMIN_KEY");
  if (!isKey(adminKey)) problems.push("PUBLISHER_ADMIN_KEY: use 32 letters and digits or more, such as from 'openssl rand -hex 32'.");
  const authorName = value("PUBLISHER_AUTHOR_NAME");
  if (!authorName) problems.push("PUBLISHER_AUTHOR_NAME: give your name, for what you save and for crediting you.");

  const agentKey = value("PUBLISHER_AGENT_KEY") || null;
  if (agentKey && !isKey(agentKey)) problems.push("PUBLISHER_AGENT_KEY: use 32 letters and digits or more, such as from 'openssl rand -hex 32'.");
  if (agentKey && agentKey === adminKey) problems.push("PUBLISHER_AGENT_KEY: use another key than PUBLISHER_ADMIN_KEY, or agents could act as you.");

  const appKeys: Settings["appKeys"] = [];
  for (const part of value("PUBLISHER_APP_KEYS").split(",").map((p) => p.trim()).filter(Boolean)) {
    const [, name = "", key = ""] = /^([^=]*)=(.*)$/.exec(part) ?? [];
    // The part itself isn't shown, because it has a key in it.
    if (!name.trim() || name.trim().length > 50 || /\p{Cc}/u.test(name) || !isKey(key.trim())) problems.push("PUBLISHER_APP_KEYS: write each application as <name>=<key>, with commas between them. A key has 32 letters and digits or more, such as from 'openssl rand -hex 32'.");
    else appKeys.push({ name: name.trim(), key: key.trim() });
  }
  if (new Set(appKeys.map(({ name }) => name.toLowerCase())).size < appKeys.length) problems.push("PUBLISHER_APP_KEYS: it names an application twice.");
  const given = appKeys.map(({ key }) => key);
  if (given.includes(adminKey) || (agentKey && given.includes(agentKey)) || new Set(given).size < given.length) problems.push("PUBLISHER_APP_KEYS: give each application a key that nothing else here has.");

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

  const ghostPublishKey = value("GHOST_PUBLISH_KEY") || null;
  if (ghostPublishKey && !isKey(ghostPublishKey)) problems.push("GHOST_PUBLISH_KEY: use 32 letters and digits or more, the same as iasp-mcp has.");
  if (ghostPublishKey && [adminKey, agentKey, ...given].includes(ghostPublishKey)) problems.push("GHOST_PUBLISH_KEY: use another key than the others here.");
  if (ghostPublishKey && drafts !== "on") problems.push("GHOST_PUBLISH_KEY: what is published is a Ghost draft, so this needs GHOST_DRAFTS=on.");

  const byHand = value("PUBLISHER_BY_HAND").split(",").map((t) => t.trim()).filter(Boolean);
  const folded = byHand.map((t) => t.toLowerCase());
  if (byHand.some((t) => t.length > 50 || /\p{Cc}/u.test(t))) problems.push("PUBLISHER_BY_HAND: a place's name has 50 characters at most, all on one line.");
  else if (new Set(folded).size < folded.length) problems.push("PUBLISHER_BY_HAND: it names a place twice.");
  else if (folded.includes(GHOST.toLowerCase())) problems.push("PUBLISHER_BY_HAND: 'Ghost' is for the site that GHOST_DRAFTS uses. Name another one otherwise, such as 'Ghost newsletter'.");

  if (problems.length) throw new SettingsError(problems.join("\n"));
  return { site, title: value("PUBLISHER_TITLE") || site, database, host: value("PUBLISHER_HOST") || "127.0.0.1", port, publicPort, adminKey, authorName, agentKey, appKeys, targets, iaspMcp, provenanceMcp, ghostDrafts: drafts === "on", ghostPublishKey, byHand };
}
