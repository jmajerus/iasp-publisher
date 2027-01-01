// The containers that the instances run in, and how the commands here reach them.
import { spawnSync } from "node:child_process";

export const HOSTS = { essay: "iasp-essay.localdomain", blog: "iasp-blog.localdomain" };
export const hostOf = (instance) => (Object.hasOwn(HOSTS, instance ?? "") ? HOSTS[instance] : undefined);
export const USER = "authoring";
export const SSH = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * Runs a bash script as root on `host`, with `input` as its standard input. It runs as a systemd unit: systemd refuses a
 * second one of that name, and the script goes on if the connection drops.
 */
export function asRoot(host, script, args = [], input) {
  const unit = ["systemd-run", "--quiet", "--wait", "--pipe", "--collect", "--expand-environment=no", "--setenv=HOME=/root", "--unit=iasp-publisher-deploy"];
  const command = ["sudo", "-n", ...unit, "bash", "-c", script, "iasp-publisher", ...args].map(quote).join(" ");
  const { status, error } = spawnSync("ssh", [...SSH, `${USER}@${host}`, command], { input, stdio: [input === undefined ? "ignore" : "pipe", "inherit", "inherit"] });
  if (error) throw error;
  if (status !== 0) throw new Error(`${host}: the script ended with ${status}.`);
}
