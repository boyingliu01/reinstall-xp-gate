/**
 * The shape `spawnSync` returns when it could not start the child.
 *
 * Kept in its own module rather than exported from `spawn.mjs`: that file was
 * already at the project's export ceiling, and this is a value constructor with
 * no knowledge of PATH, npm or xp-gate -- exactly the kind of thing that should
 * not push a busy module over the line.
 *
 * `status: null` is deliberate: every caller in this repository branches on
 * `status`, and a failure that reported `status: 0` would read as success.
 */
export function spawnFailed(cmd, error) {
  return {
    status: null,
    stdout: '',
    stderr: `${cmd}: ${error.message}`,
    error,
    pid: 0,
    signal: null,
  };
}
