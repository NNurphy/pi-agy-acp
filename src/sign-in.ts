/**
 * Decide whether agy counts as signed in.
 *
 * An empty catalogue is not proof of a signed-out user: `agy models` also comes back empty when the
 * request to Google fails (timeout, EOF). Reporting "not signed in" in that case hid a network
 * problem behind a misleading message, so only an explicit sign-out refuses the credential.
 */
export function decideSignIn(options: {
  models: number;
  stderr: string;
  cached: number;
}): "signed-in" | "signed-out" | "unknown" {
  if (options.models > 0) return "signed-in";
  if (/not logged into antigravity|please sign in|authentication required/iu.test(options.stderr)) return "signed-out";
  if (options.cached > 0) return "signed-in";
  return "unknown";
}
