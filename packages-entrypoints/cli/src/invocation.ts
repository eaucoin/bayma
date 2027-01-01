/** Who runs the command, from where, and with what. */
// eslint-disable-next-line no-restricted-imports -- what HOME is where nothing says it
import { homedir } from "node:os";

import { Context, Layer } from "effect";

export type Environment = Readonly<Record<string, string | undefined>>;

export class Invocation extends Context.Service<
  Invocation,
  {
    readonly uid: number;
    readonly gid: number;
    readonly home: string;
    readonly cwd: string;
    readonly env: Environment;
    /** This command's own program, which is installed for MCP clients to launch. */
    readonly program: string;
  }
>()("@bayma/cli/Invocation") {
  /** This process's. */
  static readonly layer = Layer.sync(Invocation, () => {
    // eslint-disable-next-line no-restricted-globals -- this is where the process is asked who runs it
    const here = process;
    return {
      uid: here.getuid?.() ?? 0,
      gid: here.getgid?.() ?? 0,
      home: here.env["HOME"] || homedir(),
      cwd: here.cwd(),
      env: here.env,
      program: here.execPath,
    };
  });
}
