/** What to tell the user when the server loaded no project roots, or null when there is nothing
 *  to say, including before settings have loaded. The roots are also empty when the config file
 *  is invalid, so the wording has to hold for a user who has already set them. */
export function noRootsNotice(
  roots: readonly string[] | undefined,
  configPath: string | undefined,
): string | null {
  if (roots === undefined || roots.length > 0 || configPath === undefined) return null
  return `No project roots are configured. Set "roots" in ${configPath}, then restart garden. If it is already set, the file is invalid; the server log says why.`
}
