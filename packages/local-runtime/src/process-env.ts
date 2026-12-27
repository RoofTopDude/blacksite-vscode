import path from "path";

/**
 * Minimal environment inherited by agent-launched processes.
 *
 * Provider tokens, cloud credentials, CI secrets, and extension-internal values must not become
 * ambient authority for workspace code. Keep this list deliberately small and shared by shell,
 * long-running process, git, and test execution paths so a convenience runner cannot silently
 * regain the full extension-host environment.
 */
export function buildSanitizedProcessEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keys = process.platform === "win32"
    ? ["APPDATA", "ComSpec", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PATH", "PATHEXT",
       "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "PYTHONIOENCODING",
       "SystemRoot", "TEMP", "TMP", "USERPROFILE"]
    : ["HOME", "LANG", "LC_ALL", "PATH", "PYTHONIOENCODING", "SHELL", "TEMP", "TMP", "TMPDIR", "USER"];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    if (typeof source[key] === "string") env[key] = source[key];
  }
  env.PYTHONIOENCODING = "utf-8";
  if (process.platform === "win32") {
    // cmd.exe probes the current directory before PATH. resolveCommandForSpawn already resolves
    // bare names from trusted PATH entries, but when that lookup misses the shell would fall back
    // to a workspace-local `<name>.cmd` and silently run it under the identity the user approved.
    // Opt the fallback out entirely; an intentional workspace script is still reachable as `./x`.
    env.NoDefaultCurrentDirectoryInExePath = "1";
  }
  return env;
}

/** Programs that talk to a git remote as the user. */
const REMOTE_GIT = new Set(["git", "gh", "glab"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const WRAPPERS = new Set(["env", "time", "timeout"]);
/** One of those programs as a word of a command line: `git push`, `/usr/bin/git push`, not `.git`. */
const REMOTE_GIT_IN_LINE = /(?:^|[\s;&|(`'"/])(?:git|gh|glab)(?=\s|$)/;

function runsRemoteGit(command: string, args: readonly string[]): boolean {
  // `./git` is a file of the project's, whatever it is called.
  if (command.includes("/") && !path.posix.isAbsolute(command)) return false;
  const name = path.posix.basename(command);
  if (REMOTE_GIT.has(name)) return true;
  const reads = WRAPPERS.has(name) || (SHELLS.has(name) && args.some((arg) => /^-[a-z]*c$/.test(arg)));
  return reads && REMOTE_GIT_IN_LINE.test(args.join(" "));
}

/**
 * The environment for one command: the minimal one, plus the user's SSH agent when the command runs
 * git. On macOS and Linux ssh finds the agent only through SSH_AUTH_SOCK, so without it a push over
 * SSH fails for anyone whose key is unlocked there. Windows needs nothing: its agent has a fixed name.
 *
 * Other commands do not get it. Whatever holds the socket can sign in as the user anywhere their
 * keys are accepted, which a package's install script has no business doing.
 */
export function buildCommandEnv(
  command: string,
  args: readonly string[] = [],
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env = buildSanitizedProcessEnv(source);
  if (platform !== "win32" && source.SSH_AUTH_SOCK && runsRemoteGit(command, args)) env.SSH_AUTH_SOCK = source.SSH_AUTH_SOCK;
  return env;
}
