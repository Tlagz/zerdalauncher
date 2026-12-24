import { spawn, type ChildProcess } from 'child_process';
import { app } from 'electron';
import { paths, instanceGameDir } from '../utils/paths';
import { evaluateRules, VersionData, ArgumentItem } from './manifest';
import type { Account, Instance } from '../../shared/types';
import { PreparedVersion } from './downloader';

export interface LaunchOptions {
  instance: Instance;
  account: Account;
  prepared: PreparedVersion;
  javaExe: string;
  onExit: (code: number | null) => void;
  onLog?: (line: string) => void;
  /** Launch straight into this saved world (Quick Play), bypassing the main menu. */
  quickPlayWorld?: string;
  /** Join this server right away (overrides the instance's auto-join address). */
  quickPlayServer?: string;
}

export function launchGame(opts: LaunchOptions): ChildProcess {
  const { instance, account, prepared, javaExe } = opts;
  if (!javaExe) throw new Error('Nie znaleziono instalacji Java.');

  const gameDir = instanceGameDir(instance.id);
  const cpSeparator = process.platform === 'win32' ? ';' : ':';
  const classpath = prepared.classpath.join(cpSeparator);

  const jvmArgs: string[] = [
    `-Xmx${instance.ramMb}M`,
    `-Xms${Math.min(512, instance.ramMb)}M`,
    `-Djava.library.path=${prepared.nativesDir}`,
    `-Dminecraft.launcher.brand=ZerdaLauncher`,
    `-Dminecraft.launcher.version=${app.getVersion()}`
  ];
  if (prepared.loggingArg) jvmArgs.push(prepared.loggingArg);

  if (instance.jvmArgs?.trim()) {
    jvmArgs.push(...splitArgs(instance.jvmArgs));
  }

  // Manifest jvm args (post-1.13)
  if (prepared.data.arguments?.jvm) {
    jvmArgs.push(...resolveArgs(prepared.data.arguments.jvm, prepared.data, account, instance, prepared, classpath));
  } else {
    // Legacy versions: classpath via -cp manually
    jvmArgs.push('-cp', classpath);
  }

  const mainClass = prepared.data.mainClass;

  let gameArgs: string[] = [];
  if (prepared.data.arguments?.game) {
    gameArgs = resolveArgs(prepared.data.arguments.game, prepared.data, account, instance, prepared, classpath);
  } else if (prepared.data.minecraftArguments) {
    gameArgs = prepared.data.minecraftArguments
      .split(/\s+/)
      .map((a) => substituteVars(a, prepared.data, account, instance, prepared, classpath));
  }

  // Quick Play: jump straight into a saved world, or auto-join a server (MC 1.20+).
  // A chosen world takes priority over the instance's default auto-join server.
  const server = opts.quickPlayServer?.trim() || instance.serverAddress?.trim();
  if (opts.quickPlayWorld?.trim()) {
    gameArgs.push('--quickPlaySingleplayer', opts.quickPlayWorld.trim());
  } else if (server) {
    if (supportsQuickPlay(instance.mcVersion)) {
      gameArgs.push('--quickPlayMultiplayer', server);
    } else {
      // Before 1.20 the game only knows the older --server/--port pair.
      const m = server.match(/^(.+?)(?::(\d+))?$/);
      gameArgs.push('--server', m?.[1] ?? server, '--port', m?.[2] ?? '25565');
    }
  }

  const args = [...jvmArgs, mainClass, ...gameArgs];
  // The log is shown in the console and copied into bug reports — never leak the session token.
  const shown = args.map((a, i) => (args[i - 1] === '--accessToken' ? '<ukryty>' : a));
  opts.onLog?.(`[launch] ${javaExe} ${shown.join(' ')}\n`);

  const child = spawn(javaExe, args, {
    cwd: gameDir,
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  // Decoded as a stream: a character split between two chunks must not break.
  child.stdout?.setEncoding('utf8').on('data', (text: string) => opts.onLog?.(text));
  child.stderr?.setEncoding('utf8').on('data', (text: string) => opts.onLog?.(text));
  let exited = false;
  const finish = (code: number | null) => {
    if (exited) return;
    exited = true;
    opts.onExit(code);
  };
  child.on('exit', finish);
  child.on('error', (err) => {
    opts.onLog?.(`[launch] Nie udało się uruchomić Javy: ${err.message}
`);
    finish(-1);
  });
  return child;
}

/** Split a line of JVM arguments on spaces, keeping "quoted parts" together. */
export function splitArgs(line: string): string[] {
  return [...line.matchAll(/(?:[^\s"]|"[^"]*")+/g)].map((m) => m[0].replace(/"/g, ''));
}

/** Quick Play arrived in 1.20 (and every year-numbered version like 26.x). */
function supportsQuickPlay(mc: string): boolean {
  const [major, minor] = mc.split('.').map((n) => parseInt(n, 10));
  if (isNaN(major) || isNaN(minor)) return true; // snapshots like 24w14a are recent
  return major > 1 || minor >= 20;
}

function resolveArgs(
  items: ArgumentItem[],
  data: VersionData,
  account: Account,
  instance: Instance,
  prepared: PreparedVersion,
  classpath: string
): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      out.push(substituteVars(item, data, account, instance, prepared, classpath));
    } else if (evaluateRules(item.rules)) {
      const vals = Array.isArray(item.value) ? item.value : [item.value];
      for (const v of vals) out.push(substituteVars(v, data, account, instance, prepared, classpath));
    }
  }
  return out;
}

function substituteVars(
  template: string,
  data: VersionData,
  account: Account,
  instance: Instance,
  prepared: PreparedVersion,
  classpath: string
): string {
  const vars: Record<string, string> = {
    auth_player_name: account.username,
    version_name: data.id,
    game_directory: instanceGameDir(instance.id),
    assets_root: paths.assets,
    assets_index_name: prepared.assetIndexId,
    auth_uuid: account.uuid.replace(/-/g, ''),
    auth_access_token: account.accessToken ?? '0',
    clientid: 'ZerdaLauncher',
    auth_xuid: account.xuid ?? '0',
    user_type: account.type === 'microsoft' ? 'msa' : 'legacy',
    version_type: data.type,
    natives_directory: prepared.nativesDir,
    launcher_name: 'ZerdaLauncher',
    launcher_version: app.getVersion(),
    classpath,
    // Required by modern Forge / NeoForge for the BootstrapLauncher module path.
    library_directory: paths.libraries,
    classpath_separator: process.platform === 'win32' ? ';' : ':',
    user_properties: '{}',
    auth_session: account.accessToken ?? '0',
    game_assets: prepared.gameAssetsDir
  };
  return template.replace(/\$\{([^}]+)\}/g, (_, key) => vars[key] ?? `\${${key}}`);
}
