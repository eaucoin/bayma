/**
 * How a host that saves the whole sandbox bayma runs in, and restores it, perhaps elsewhere and much
 * later, as gVisor's runsc does, tells the server so. It runs `bayma sandbox-hook` in the sandbox
 * before the save and after the restore (`runsc checkpoint --save-restore-exec-argv`), which passes
 * that on to the server over a Unix socket in the server's state directory. It needs no network,
 * which the restored sandbox may not have yet, and no token, which the restore may be about to
 * replace; the state directory's mode keeps it to the server's own user.
 */
export * from "./asking.ts";
export * from "./command.ts";
export * from "./held-stop.ts";
export * from "./protocol.ts";
export * from "./serving.ts";
