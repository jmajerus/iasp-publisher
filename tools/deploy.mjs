#!/usr/bin/env node
// Sets up and deploys one instance of this app, each in its own container. It needs key-based SSH to the container and
// passwordless sudo there.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const HOSTS = { essay: "iasp-essay.localdomain", blog: "iasp-blog.localdomain" };
const USER = "authoring";
const USAGE = `Usage: npm run deploy -- <${Object.keys(HOSTS).join(" | ")}> [--provision | --settings]

  (no flag)     test and build this checkout, and install it as a new release. If it doesn't answer, the previous
                release and its database come back
  --provision   set up a new container: Node, the app's user and its folders
  --settings    send .env.<instance> as the instance's settings, and restart it if it is running`;

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const run = (command, args) => execFileSync(command, args, { cwd: root, stdio: "inherit" });
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const SSH = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];

/**
 * Runs a bash script as root on `host`, with `input` as its standard input. It runs as a systemd unit: systemd refuses a
 * second one of that name, and the script goes on if the connection drops.
 */
function asRoot(host, script, args = [], input) {
  const unit = ["systemd-run", "--quiet", "--wait", "--pipe", "--collect", "--expand-environment=no", "--setenv=HOME=/root", "--unit=iasp-publisher-deploy"];
  const command = ["sudo", "-n", ...unit, "bash", "-c", script, "iasp-publisher", ...args].map(quote).join(" ");
  const { status, error } = spawnSync("ssh", [...SSH, `${USER}@${host}`, command], { input, stdio: [input === undefined ? "ignore" : "pipe", "inherit", "inherit"] });
  if (error) throw error;
  if (status !== 0) throw new Error(`${host}: the script ended with ${status}.`);
}

const script = (name) => readFileSync(join(root, "deploy", name), "utf8");

async function sendSettings(instance, host) {
  const file = join(root, `.env.${instance}`);
  if (!existsSync(file)) throw new Error(`There is no .env.${instance}. Copy .env.example to it and fill it in.`);
  const text = readFileSync(file, "utf8");
  run("npm", ["run", "build"]);
  const { readSettings } = await import(join(root, "dist", "settings.js"));
  readSettings({ ...parseEnv(text), PUBLISHER_DB: "set by the service" }); // throws on anything the server would refuse
  asRoot(
    host,
    `set -euo pipefail
umask 027
cat > /etc/iasp-publisher/env.new
chown root:publisher /etc/iasp-publisher/env.new
mv /etc/iasp-publisher/env.new /etc/iasp-publisher/env
echo "Settings sent."
if systemctl is-active --quiet iasp-publisher.service; then systemctl restart iasp-publisher.service; echo "Restarted."; fi`,
    [],
    text,
  );
}

function deploy(host) {
  run("npm", ["test"]);
  rmSync(join(root, "dist"), { recursive: true, force: true });
  run("npm", ["run", "build"]);
  // The random part keeps apart two deploys that start in the same second.
  const id = `${new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${randomBytes(3).toString("hex")}`;
  const work = mkdtempSync(join(tmpdir(), "iasp-publisher-deploy-"));
  try {
    const release = { id, branch: git("rev-parse", "--abbrev-ref", "HEAD"), commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain") !== "" };
    writeFileSync(join(work, "release.json"), JSON.stringify(release));
    const archive = join(work, `${id}.tgz`);
    run("tar", ["czf", archive, "-C", root, "dist", "assets", "deploy", "package.json", "package-lock.json", "-C", work, "release.json"]);
    const sent = `/tmp/iasp-publisher-${id}.tgz`;
    run("scp", ["-q", ...SSH, archive, `${USER}@${host}:${sent}`]);
    asRoot(host, script("install.sh"), [id, sent]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const [instance, flag, ...rest] = process.argv.slice(2);
const host = Object.hasOwn(HOSTS, instance ?? "") ? HOSTS[instance] : undefined;
if (!host || rest.length || (flag && !["--provision", "--settings"].includes(flag))) {
  console.error(USAGE);
  process.exitCode = 2;
} else {
  try {
    if (flag === "--provision") asRoot(host, script("provision.sh"));
    else if (flag === "--settings") await sendSettings(instance, host);
    else deploy(host);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
